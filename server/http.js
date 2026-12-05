/**
 * Node-only HTTP composition and ephemeral credentials/bindings. The framework
 * remains the sole world authority; the private ledger sees opaque whole saves.
 * @module server/http
 */
import { createServer } from 'node:http';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { ServerHost } from '../src/hosts/server-host.js';
import { initializeAdmin, operatorTerminal } from './admin.js';
import { workshopEnabled, workshopSnapshot, workshopPeer } from './canon-workshop.js';

/** Only this private error type may choose public status/text. */
class HttpFailure extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => new HttpFailure(status, message);
const digest = token => createHash('sha256').update(token).digest();
const sync = value => {
  if (value && typeof value.then === 'function') throw new TypeError('Synchronous world composition required');
  return value;
};
/** Bound JSON input; no raw parser/service errors or credentials reach responses. */
async function body(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) throw fail(415, 'JSON required');
  let bytes = 0, parts = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 16384) throw fail(413, 'Body too large');
    parts.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (!value || Array.isArray(value) || typeof value !== 'object') throw Error();
    return value;
  } catch { throw fail(400, 'Invalid JSON object'); }
}
/**
 * Open a wire around openServer's services. Default bind: IPv4 loopback, port 0.
 * world: {fresh():ServerHostOptions, savegame, services?, compose(restored),
 * entityForCharacter(metadata,host):existingEntityId}. Only game composition
 * creates/maps entities; it MUST persist that mapping inside existing authorities.
 * Restore uses ServerHost.restore verbatim, once at startup, never per login.
 * The returned close() owns host, listener AND supplied database lifecycle.
 */
export async function openHttpServer(server, { world, host = '127.0.0.1', port = 0,
  terminal = operatorTerminal, now = Date.now, sessionLifetimeMs = 12 * 60 * 60 * 1000,
  maxSessions = 4096, allowedOrigins = [], requestLog = null, workshopRoot = new URL('../', import.meta.url), scenePath, canonPath } = {}) {
  if (!world || typeof world.fresh !== 'function' || typeof world.entityForCharacter !== 'function') throw new TypeError('World composition required');
  if (!Number.isSafeInteger(sessionLifetimeMs) || sessionLifetimeMs < 1 || !Number.isSafeInteger(maxSessions) || maxSessions < 1) throw new TypeError('Invalid session bounds');
  // Exact serialized origins only: no wildcards, paths, opaque null or reflection.
  if (!Array.isArray(allowedOrigins) || allowedOrigins.some(value => {
    try { const url = new URL(value); return !['http:', 'https:'].includes(url.protocol) || url.origin !== value; }
    catch { return true; }
  })) throw new TypeError('Invalid allowed origins');
  // Capture the same explicit dev opt-in as the seed; public APIs are unchanged.
  const workshop = workshopEnabled(process.env, host);
  const origins = new Set(allowedOrigins);
  /** No Origin is a non-browser client; browser origins must be explicitly listed. */
  const permittedOrigin = req => req.headers.origin === undefined || origins.has(req.headers.origin);
  let game, sceneReady, definitionReady;
  const definitions = () => definitionReady ??= import('../src/storage/living-canon.js').then(async ({openLivingCanon}) => {const {genesisSources}=await import('../src/storage/default-canon.js');return openLivingCanon({path:canonPath,sources:genesisSources});});
  // Lazy public-canon extension: existing runtime-only compositions need no editor.
  const sceneStore = () => sceneReady ??= import('./scene-store.js').then(m => m.openSceneStore(scenePath));
  try {
  const admins = await initializeAdmin(server.ledger, terminal);
  const saved = server.ledger.readWorldSave();
  game = saved === null ? new ServerHost(sync(world.fresh())) : ServerHost.restore(saved, world);
  const sessions = new Map(), characters = new Map(), entities = new Map();
  let closing = false, closed, timer;
  const saveWorld = () => server.ledger.writeWorldSave(game.snapshot());
  /** Releasing credentials never removes entities or rolls the shared world back. */
  function release(entry) {
    const binding = entry.binding;
    if (!binding) return entry.releasing ?? Promise.resolve();
    entry.binding = null;
    const finish = () => {
      // Keep both locks until the old socket's generation has really gone away.
      if (characters.get(binding.characterId) === entry) characters.delete(binding.characterId);
      if (entities.get(binding.entity) === entry) entities.delete(binding.entity);
      entry.releasing = null;
    };
    const socket = binding.socket;
    if (socket && !socket.closed) {
      entry.releasing = new Promise(resolve => socket.once('close', () => { finish(); resolve(); }));
      socket.destroy(); return entry.releasing;
    }
    finish(); return Promise.resolve();
  }
  function revoke(entry) { sessions.delete(entry.key); return release(entry); }
  function sweep() {
    for (const entry of sessions.values()) if (now() >= entry.expiresAt) revoke(entry);
  }
  /** Hash-indexed lookup, then fixed-length timing-safe digest equality. */
  function authenticate(req, kind) {
    if (closing) throw fail(503, 'Server closing');
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '');
    const hash = digest(match ? match[1] : 'invalid');
    const entry = sessions.get(hash.toString('hex'));
    if (!entry || !timingSafeEqual(hash, entry.hash)) throw fail(401, 'Authentication required');
    if (now() >= entry.expiresAt) { revoke(entry); throw fail(401, 'Authentication required'); }
    if (entry.releasing) throw fail(409, 'Session transition in progress');
    const account = entry.kind === 'admin' ? admins?.getById(entry.accountId) : server.accounts.getById(entry.accountId);
    if (!account) { revoke(entry); throw fail(401, 'Authentication required'); }
    if (entry.kind !== kind) throw fail(403, 'Wrong account population');
    return { entry, account };
  }
  function mint(account, kind) {
    if (closing) throw fail(503, 'Server closing');
    sweep();
    if (sessions.size >= maxSessions) throw fail(503, 'Session capacity reached');
    const token = randomBytes(32).toString('base64url'), hash = digest(token), createdAt = now();
    const entry = { hash, key: hash.toString('hex'), accountId: account.id, kind,
      createdAt, expiresAt: createdAt + sessionLifetimeMs, binding: null };
    sessions.set(entry.key, entry);
    return { token, expiresAt: entry.expiresAt, account, kind };
  }
  /** Explicit unbind waits for the old socket to close before permitting rejoin. */
  async function unbind(entry) { await release(entry); }
  const listener = createServer(async (req, res) => {
    // Completion, not arrival, supplies the real status. Never inspect bodies,
    // authorization, query strings or arbitrary path segments in diagnostics.
    if (typeof requestLog === 'function') res.once('finish', () => {
      let path = '/[invalid path]';
      try {
        const pathname = new URL(req.url, 'http://loopback').pathname;
        path = pathname.split('/').map(part => /^(admin|login|logout|session|accounts|admins|configuration|register|characters|play|bind|canon|scenes|appearances|draft|approve)?$/.test(part) ? part : '[id]').join('/');
      } catch {}
      const origin = req.headers.origin;
      // Only serialized origins are printable; malformed input cannot forge logs.
      let label = '';
      if (origin !== undefined) {
        let safe = '[invalid origin]';
        try { const url = new URL(origin); if (['http:', 'https:'].includes(url.protocol) && url.origin === origin) safe = url.origin; } catch {}
        label = ' origin=' + safe;
      }
      try { requestLog('[local-api] ' + req.method + ' ' + path + ' -> ' + res.statusCode + label); } catch { /* Logging must never alter authorization or replies. */ }
    });
    const cors = req.headers.origin && permittedOrigin(req) ? { 'Access-Control-Allow-Origin': req.headers.origin } : {};
    const reply = (status, value) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Origin', ...cors });
      res.end(JSON.stringify(value));
    };
    try {
      const canonRoute = new URL(req.url, 'http://loopback').pathname;
      if ((canonRoute === '/admin/canon' || ['/admin/canon/draft','/admin/canon/approve'].includes(canonRoute)) &&
          (!workshop || !workshopEnabled(process.env, host) || !workshopPeer(req.socket.remoteAddress))) throw fail(404, 'Not found');
      if (!permittedOrigin(req)) throw fail(403, 'Origin refused');
      if (req.method === 'OPTIONS') {
        const method = req.headers['access-control-request-method'];
        const headers = (req.headers['access-control-request-headers'] || '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
        if ((req.headers['access-control-request-private-network'] !== undefined && req.headers['access-control-request-private-network'] !== 'true') || !req.headers.origin || !['GET', 'POST', 'DELETE'].includes(method) || headers.some(h => !['authorization', 'content-type'].includes(h))) throw fail(403, 'Origin refused');
        // Bearer headers use credentials:omit; never enable cookie credentials.
        res.writeHead(204, { Vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network', ...cors,
          // Legacy PNA compatibility only. Current Chrome LNA still needs user
          // permission; no response header can grant it. CORS remains exact-match.
          ...(req.headers['access-control-request-private-network'] === 'true' ? { 'Access-Control-Allow-Private-Network': 'true' } : {}),
          'Access-Control-Allow-Methods': 'GET, POST, DELETE', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Cache-Control': 'no-store' });
        return res.end();
      }
      if (closing) throw fail(503, 'Server closing');
      const path = new URL(req.url, 'http://loopback').pathname, method = req.method;
      if (method === 'POST' && path === '/register') {
        const data = await body(req);
        try { return reply(201, { account: await server.accounts.register(data.username, data.password), kind: 'player' }); }
        catch { throw fail(400, 'Registration failed'); }
      }
      if (method === 'POST' && (path === '/login' || path === '/admin/login')) {
        const admin = path === '/admin/login';
        if (admin && !admins) throw fail(503, 'Admin bootstrap requires interactive first launch');
        const data = await body(req); let account;
        try { account = await (admin ? admins : server.accounts).authenticate(data.username, data.password); }
        catch { throw fail(401, 'Invalid username or password'); }
        return reply(200, mint(account, admin ? 'admin' : 'player'));
      }
      // Public world content only. No account, token or private ledger is read.
      const publicDefinitions=/^\/canon\/definitions(?:\/([^/]+)(?:\/([^/]+))?)?$/.exec(path);
      if(method==='GET'&&publicDefinitions){
        let kind,id;try{kind=publicDefinitions[1]===undefined?undefined:decodeURIComponent(publicDefinitions[1]);id=publicDefinitions[2]===undefined?undefined:decodeURIComponent(publicDefinitions[2]);}catch{throw fail(400,'Invalid canon identity');}
        const store=await definitions();
        try{
          if(id!==undefined){const record=store.get(kind,id);if(!record)throw fail(404,'Canon row not found');return reply(200,record);}
          return reply(200,{kinds:store.kinds(),rows:store.list(kind)});
        }catch(error){if(error instanceof TypeError)throw fail(400,'Invalid canon identity');throw error;}
      }
      const publicAppearance = /^\/canon\/appearances(?:\/([a-zA-Z0-9-]+))?$/.exec(path);
      if (method === 'GET' && publicAppearance) {
        const store = await sceneStore();
        if (!publicAppearance[1]) return reply(200, { appearances: store.appearances() });
        const record = store.appearance(publicAppearance[1]);
        if (!record) throw fail(404, 'Appearance not found');
        return reply(200, record);
      }
      const publicScene = /^\/canon\/scenes(?:\/([a-zA-Z0-9-]+))?$/.exec(path);
      if (method === 'GET' && publicScene) {
        const store = await sceneStore();
        if (!publicScene[1]) return reply(200, { scenes: store.list() });
        const record = store.get(publicScene[1]);
        if (!record) throw fail(404, 'Scene not found');
        return reply(200, record);
      }
      // A public Pages shell is not authority: refuse workshop data outside dev.
      if (path === '/admin/canon' && !workshop) throw fail(404, 'Not found');
      const admin = path.startsWith('/admin/');
      const { entry, account } = authenticate(req, admin ? 'admin' : 'player');
      if (method === 'GET' && (path === '/session' || path === '/admin/session')) return reply(200, {
        account, kind: entry.kind, createdAt: entry.createdAt, expiresAt: entry.expiresAt,
        characterId: entry.binding?.characterId ?? null
      });
      if (method === 'POST' && (path === '/logout' || path === '/admin/logout')) {
        if (entry.binding) saveWorld();
        sessions.delete(entry.key);
        await unbind(entry); return reply(200, { ok: true });
      }
      // An allowlisted startup-policy projection, never an environment or DB dump.
      // Listener/origin changes require a restart, avoiding self-lockout mid-session.
      if (path === '/admin/configuration') {
        if (method !== 'GET') throw fail(405, 'Configuration is read-only; restart with explicit options');
        return reply(200, { sessionLifetimeMs, maxSessions, allowedOrigins: [...origins],
          listener: { host, port: listener.address().port }, editable: false,
          canonAdoption: 'Server startup and fresh client loads; running worlds are not hot-reloaded.' });
      }
      if (method === 'GET' && path === '/admin/accounts') return reply(200, server.ledger.listAccounts());
      if (method === 'POST' && ['/admin/accounts', '/admin/admins'].includes(path)) {
        if (path === '/admin/admins' && !account.isFounder) throw fail(403, 'Founder required');
        const data = await body(req);
        authenticate(req, 'admin'); // A streaming body cannot extend a revoked session.
        try {
          const kind = path === '/admin/admins' ? 'admin' : 'player';
          const created = kind === 'admin'
            ? await admins.register(data.username, data.password, account.id, () => authenticate(req, 'admin'))
            : await server.accounts.register(data.username, data.password, () => authenticate(req, 'admin'));
          return reply(201, { account: created, kind });
        } catch { throw fail(400, 'Account creation failed'); }
      }
      const definitionRoute=/^\/admin\/canon\/definitions(?:\/([^/]+)(?:\/([^/]+))?)?$/.exec(path);
      if(definitionRoute){
        let kind,id;try{kind=definitionRoute[1]===undefined?undefined:decodeURIComponent(definitionRoute[1]);id=definitionRoute[2]===undefined?undefined:decodeURIComponent(definitionRoute[2]);}catch{throw fail(400,'Invalid canon identity');}
        const store=await definitions();authenticate(req,'admin');
        try{
          if(method==='GET'){
            if(id!==undefined){const record=store.get(kind,id);if(!record)throw fail(404,'Canon row not found');return reply(200,record);}
            return reply(200,{kinds:store.kinds(),rows:store.list(kind)});
          }
          if(method==='POST'&&!definitionRoute[1]||method==='DELETE'&&id!==undefined){
            const data=await body(req);authenticate(req,'admin');
            if(method==='DELETE'){
              if(Object.keys(data).sort().join()!=='confirm,revision')throw new TypeError('Invalid deletion');
              return reply(200,store.remove(kind,id,data.revision,data.confirm));
            }
            if(Object.keys(data).sort().join()!=='data,id,kind,revision')throw new TypeError('Invalid canon record');
            return reply(data.revision===0?201:200,store.save(data));
          }
          throw fail(405,'Canon method not allowed');
        }catch(error){
          if(error instanceof TypeError)throw fail(400,'Invalid canon record or protected genesis identity');
          if(error instanceof RangeError)throw fail(409,'Canon changed or deleted. Reopen before saving.');
          throw error;
        }
      }
      if (method === 'GET' && path === '/admin/canon') {
        const snapshot = await workshopSnapshot(workshopRoot),store=await definitions();
        authenticate(req, 'admin');
        return reply(200,{...snapshot,rows:store.list(),approval:false,mode:'Genesis is immutable. Use the Canon tab for revision-pinned living edits.',policy:{sessionLifetimeMs}});
      }
      if(method==='POST'&&['/admin/canon/draft','/admin/canon/approve'].includes(path)){
        await body(req);authenticate(req,'admin');throw fail(410,'Genesis writer retired. Use the Canon tab.');
      }
      const appearanceRoute = /^\/admin\/appearances(?:\/([a-zA-Z0-9-]+))?$/.exec(path);
      if (appearanceRoute) {
        const store = await sceneStore();
        authenticate(req, 'admin');
        if (method === 'GET') {
          if (!appearanceRoute[1]) return reply(200, { appearances: store.appearances() });
          const record = store.appearance(appearanceRoute[1]);
          if (!record) throw fail(404, 'Appearance not found');
          return reply(200, record);
        }
        if (method === 'POST' && !appearanceRoute[1] || method === 'DELETE' && appearanceRoute[1]) {
          const data = await body(req);
          authenticate(req, 'admin'); // Streamed bodies cannot prolong revoked credentials.
          try {
            if (method === 'DELETE') return reply(200, store.removeAppearance(appearanceRoute[1], data.revision));
            if (Object.keys(data).sort().join() !== 'id,name,recipe,revision') throw new TypeError('Expected id, revision and scene');
            return reply(data.id === null ? 201 : 200, store.saveAppearance(data));
          } catch (error) {
            if (error instanceof TypeError) throw fail(400, 'Invalid appearance recipe');
            if (error instanceof RangeError) throw fail(409, 'Appearance changed or deleted. Reopen before saving.');
            throw error;
          }
        }
        throw fail(405, 'Appearance method not allowed');
      }
      const sceneRoute = /^\/admin\/scenes(?:\/([a-zA-Z0-9-]+))?$/.exec(path);
      if (sceneRoute) {
        const store = await sceneStore();
        authenticate(req, 'admin');
        if (method === 'GET') {
          if (!sceneRoute[1]) return reply(200, { scenes: store.list() });
          const record = store.get(sceneRoute[1]);
          if (!record) throw fail(404, 'Scene not found');
          return reply(200, record);
        }
        if (method === 'POST' && !sceneRoute[1] || method === 'DELETE' && sceneRoute[1]) {
          const data = await body(req);
          authenticate(req, 'admin'); // Streamed bodies cannot prolong revoked credentials.
          try {
            if (method === 'DELETE') return reply(200, store.remove(sceneRoute[1], data.revision));
            if (Object.keys(data).sort().join() !== 'id,revision,scene') throw new TypeError('Expected id, revision and scene');
            return reply(data.id === null ? 201 : 200, store.save(data));
          } catch (error) {
            if (error instanceof TypeError) throw fail(400, 'Invalid scene definition');
            if (error instanceof RangeError) throw fail(409, 'Scene changed or deleted. Reopen before saving.');
            throw error;
          }
        }
        throw fail(405, 'Scene method not allowed');
      }
      if (admin) throw fail(404, 'Not found');
      if (path === '/characters') {
        if (method === 'GET') return reply(200, { characters: server.characters.list(account.id) });
        if (method === 'POST') {
          const data = await body(req);
          authenticate(req, 'player'); // Body streaming must not extend a revoked credential.
          try { return reply(201, { character: server.characters.create(account.id, data.name) }); }
          catch { throw fail(409, 'Character creation refused'); }
        }
      }
      const match = /^\/characters\/([^/]+)$/.exec(path);
      if (match && ['GET', 'DELETE'].includes(method)) {
        const character = server.characters.getById(account.id, match[1]);
        if (!character) throw fail(404, 'Character not found');
        if (method === 'GET') return reply(200, { character });
        if (characters.has(character.id)) throw fail(409, 'Character already bound');
        server.characters.delete(account.id, character.id); return reply(200, { ok: true });
      }
      if (method === 'POST' && path === '/play/bind') {
        const data = await body(req);
        authenticate(req, 'player');
        if (typeof data.characterId !== 'string') throw fail(400, 'Character id required');
        const character = server.characters.getById(account.id, data.characterId);
        if (!character) throw fail(404, 'Character not found');
        if (entry.binding || characters.has(character.id)) throw fail(409, 'Character already bound');
        const entity = sync(world.entityForCharacter(character, game));
        if (typeof entity !== 'string' || !entity) throw Error('Invalid composed entity');
        if (entities.has(entity)) throw fail(409, 'Character entity already bound');
        // Stable per-entity host identity reuses SessionManager's disconnected
        // reservation. A new credential must not invent a second host owner.
        const binding = { characterId: character.id, entity, id: 'online:' + entity, socket: null };
        entry.binding = binding; characters.set(character.id, entry); entities.set(entity, entry);
        return reply(200, { characterId: character.id, entity, path: '/play' });
      }
      if (method === 'POST' && path === '/play/save') {
        if (!entry.binding) throw fail(409, 'Bind a character first');
        saveWorld(); return reply(200, { ok: true });
      }
      if (method === 'POST' && path === '/play/unbind') {
        if (entry.binding) saveWorld();
        await unbind(entry); return reply(200, { ok: true });
      }
      throw fail(404, 'Not found');
    } catch (error) {
      const known = error instanceof HttpFailure;
      reply(known ? error.status : 500, { error: known ? error.message : 'Request failed' });
    }
  });
  listener.requestTimeout = 15000; listener.headersTimeout = 10000;
  game.attach(listener, { identify: req => {
    if (!permittedOrigin(req) || closing || new URL(req.url, 'http://loopback').pathname !== '/play') return false;
    const { entry } = authenticate(req, 'player'), b = entry.binding;
    if (!b || (b.socket && !b.socket.destroyed) || game.session(b.id)?.connected) return false;
    b.socket = req.socket;
    return { id: b.id, character: b.entity };
  }, transport: { closeTimeout: 100 } });
  try {
    await new Promise((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(port, host, () => { listener.off('error', reject); resolve(); });
    });
  } catch (error) { game.stop(); throw error; }
  timer = setInterval(sweep, 1000); timer.unref();
  return Object.freeze({ host: game, listener, address: listener.address(),
    adminAvailable: !!admins,
    adminUnavailableReason: admins ? null : 'Admin bootstrap requires interactive first launch',
    saveWorld,
    /** Idempotent orderly close; accepted wishes drain once before final save. */
    close() {
      if (closed) return closed;
      closing = true; clearInterval(timer);
      closed = (async () => {
        const stopped = new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
        await Promise.all([...sessions.values()].map(release));
        await stopped;
        try {
          try { game.tick(0); } finally { game.stop(); }
          saveWorld();
        }
        finally { sessions.clear(); try { (await sceneReady)?.close(); (await definitionReady)?.close(); } finally { server.close(); } }
      })();
      return closed;
    }
  });
  } catch (error) {
    // A failed startup never strands a writable database or host subscription.
    try { game?.stop(); (await sceneReady)?.close(); (await definitionReady)?.close(); } finally { server.close(); }
    throw error;
  }
}
