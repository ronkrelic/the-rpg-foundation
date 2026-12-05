/**
 * Executing wire proofs: real ephemeral IPv4 HTTP, fetch and authenticated RFC6455.
 * A minimal game composes existing entities/SaveGame/ServerHost, not a new authority.
 * @module server/tests/http
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { rmSync, readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { openServer } from '../index.js';
import { openHttpServer } from '../http.js';
import { initializeAdmin } from '../admin.js';
import { EventBus } from '../../src/core/events.js';
import { ManualClock } from '../../src/core/clock.js';
import { EntityRegistry } from '../../src/systems/entities.js';
import { SaveGame } from '../../src/systems/savegame.js';
import { WebSocketConnection, jsonTransport, websocketAccept } from '../../src/hosts/transport/websocket.js';

const secret = () => randomBytes(24).toString('base64url');
/** Game-authored entity mapping lives INSIDE the existing population snapshot. */
function composition() {
  let entities;
  const events = new EventBus(), clock = new ManualClock();
  const manifest = () => ({ saveOrder: ['entities'], restoreOrder: ['entities'],
    entries: [{ key: 'entities', snapshot: () => entities.snapshot(),
      restore: (state, context) => EntityRegistry.restore(state, { events: context.events }) }] });
  const savegame = new SaveGame({ events, manifest: manifest() });
  const options = () => ({ events, clock, entities, savegame: new SaveGame({ events, manifest: manifest() }),
    validateWish: (wish, binding) => wish.operation === 'birth' && (!binding || wish.character === binding.character),
    applyWish: () => entities.spawn('visited'),
    snapshotRecords: () => entities.snapshot().records, view: () => true });
  return { savegame, services: {},
    fresh() { entities = new EntityRegistry({ events }); return options(); },
    compose(restored) { entities = restored.entities; return options(); },
    entityForCharacter(character) {
      const found = entities.snapshot().records.find(row => row.kind?.characterId === character.id);
      return found?.identity ?? entities.spawn({ characterId: character.id });
    }
  };
}
/** Bounded observation wait, not production scheduling. */
async function until(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'wire observation timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
/** Real Bearer upgrade, reusing the framework parser without changing its client. */
function connect(url, token, origin) {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString('base64');
    const req = request(url.replace('ws:', 'http:'), { headers: { Upgrade: 'websocket', Connection: 'Upgrade',
      ...(origin ? { Origin: origin } : {}), 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key, Authorization: 'Bearer ' + token } });
    req.on('error', reject);
    req.on('response', res => { res.resume(); reject(new Error('Upgrade refused ' + res.statusCode)); });
    req.on('upgrade', (res, socket, head) => {
      assert.equal(res.headers['sec-websocket-accept'], websocketAccept(key));
      socket.pause();
      const connection = new WebSocketConnection(socket, { client: true, closeTimeout: 30 });
      const messages = [], transport = jsonTransport(connection);
      transport.onReceive(message => messages.push(message));
      resolve({ connection, messages, send: transport.send });
      setImmediate(() => { if (head.length) connection.feed(head); socket.resume(); });
    });
    req.setTimeout(3000, () => req.destroy(new Error('Upgrade timeout'))); req.end();
  });
}
/** Every fixture owns its database, listener and cleanup, including test failures. */
async function fixture(t, config = {}) {
  const filename = 'wire-' + randomUUID() + '.sqlite';
  let server, wire, currentTime = 10000;
  const terminal = config.terminal ?? { interactive: false };
  const start = async () => {
    server = openServer(filename);
    wire = await openHttpServer(server, { world: composition(), terminal,
      now: () => currentTime, sessionLifetimeMs: 1000, ...config });
  };
  await start();
  t.after(async () => {
    await wire.close();
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(fileURLToPath(new URL('../data/' + filename, import.meta.url)) + suffix, { force: true });
  });
  const api = async (path, method = 'GET', data, token) => {
    const response = await fetch('http://127.0.0.1:' + wire.address.port + path, { method,
      headers: { ...(data === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: data === undefined ? undefined : JSON.stringify(data) });
    return { status: response.status, data: await response.json() };
  };
  const player = async (username = 'player') => {
    const password = secret();
    assert.equal((await api('/register', 'POST', { username, password })).status, 201);
    const login = await api('/login', 'POST', { username, password });
    assert.equal(login.status, 200); return { ...login.data, password, username };
  };
  return { api, player, get s() { return server; }, get wire() { return wire; },
    advance(ms) { currentTime += ms; },
    async restart() { await wire.close(); await start(); },
    ws(token) { return connect('ws://127.0.0.1:' + wire.address.port + '/play', token); }
  };
}

test('wire auth: register login whoami logout and generic credential errors', async t => {
  const f = await fixture(t), p = await f.player();
  assert.equal(p.token.length, 43);
  const identity = await f.api('/session', 'GET', undefined, p.token);
  assert.equal(identity.status, 200); assert.equal(identity.data.kind, 'player');
  assert.equal(identity.data.account.username, 'player');
  assert.equal(JSON.stringify(identity).includes(p.password), false);
  const wrong = await f.api('/login', 'POST', { username: p.username, password: secret() });
  const absent = await f.api('/login', 'POST', { username: 'missing', password: secret() });
  assert.deepEqual(wrong, absent); assert.equal(wrong.status, 401);
  const duplicate = await f.api('/register', 'POST', { username: p.username, password: secret() });
  const invalid = await f.api('/register', 'POST', { username: '!', password: 'short' });
  assert.deepEqual(duplicate, invalid);
  assert.equal((await f.api('/logout', 'POST', undefined, p.token)).status, 200);
  assert.equal((await f.api('/session', 'GET', undefined, p.token)).status, 401);
});

test('wire auth: unknown malformed expired tokens and absolute lifetime', async t => {
  const f = await fixture(t), p = await f.player();
  for (const token of [undefined, 'bad', secret(), randomBytes(32).toString('base64url')])
    assert.equal((await f.api('/session', 'GET', undefined, token)).status, 401);
  f.advance(999); assert.equal((await f.api('/session', 'GET', undefined, p.token)).status, 200);
  f.advance(1); assert.equal((await f.api('/session', 'GET', undefined, p.token)).status, 401);
});

test('wire characters: scoped CRUD cap and canonical uniqueness', async t => {
  const f = await fixture(t), p = await f.player();
  assert.deepEqual((await f.api('/characters', 'GET', undefined, p.token)).data.characters, []);
  const row = await f.api('/characters', 'POST', { name: 'Ash Ember' }, p.token);
  assert.equal(row.status, 201); const id = row.data.character.id;
  assert.equal((await f.api('/characters/' + id, 'GET', undefined, p.token)).data.character.canonicalName, 'ash ember');
  assert.equal((await f.api('/characters', 'POST', { name: 'ash ember' }, p.token)).status, 409);
  for (const name of ['Bee Ember', 'Cee Ember']) assert.equal((await f.api('/characters', 'POST', { name }, p.token)).status, 201);
  assert.equal((await f.api('/characters', 'POST', { name: 'Dee Ember' }, p.token)).status, 409);
  assert.equal((await f.api('/characters', 'GET', undefined, p.token)).data.characters.length, 3);
  assert.equal((await f.api('/characters/' + id, 'DELETE', undefined, p.token)).status, 200);
  assert.equal((await f.api('/characters/' + id, 'GET', undefined, p.token)).status, 404);
});

test('wire isolation: foreign metadata delete bind and forged ownership all refused', async t => {
  const f = await fixture(t), a = await f.player('alpha'), b = await f.player('bravo');
  const row = (await f.api('/characters', 'POST', { name: 'Alpha Hero', accountId: b.account.id }, a.token)).data.character;
  assert.equal(row.accountId, a.account.id);
  assert.deepEqual((await f.api('/characters', 'GET', undefined, b.token)).data.characters, []);
  for (const method of ['GET', 'DELETE']) assert.equal((await f.api('/characters/' + row.id, method, undefined, b.token)).status, 404);
  assert.equal((await f.api('/play/bind', 'POST', { characterId: row.id, accountId: a.account.id }, b.token)).status, 404);
  assert.equal((await f.api('/characters', 'POST', { name: 'alpha hero' }, b.token)).status, 409);
});

test('wire world: real host session shared snapshot mutation save unbind rebind restart', async t => {
  const f = await fixture(t), a = await f.player('alpha'), b = await f.player('bravo');
  const ca = (await f.api('/characters', 'POST', { name: 'Alpha Hero' }, a.token)).data.character;
  const cb = (await f.api('/characters', 'POST', { name: 'Bravo Hero' }, b.token)).data.character;
  const bind = async (id, token) => {
    const r = await f.api('/play/bind', 'POST', { characterId: id }, token); assert.equal(r.status, 200); return r.data.entity;
  };
  const ea = await bind(ca.id, a.token), eb = await bind(cb.id, b.token);
  const wa = await f.ws(a.token), wb = await f.ws(b.token);
  await until(() => wa.messages.length && wb.messages.length);
  assert.equal(f.wire.host.session('online:' + ea).character, ea);
  assert.equal(f.wire.host.session('online:' + eb).character, eb);
  assert.deepEqual(wa.messages[0], wb.messages[0]);
  assert.equal(JSON.stringify(wa.messages[0]).includes(ea), true);
  assert.equal(JSON.stringify(wa.messages[0]).includes(eb), true);
  wa.send({ operation: 'birth', character: ea });
  await until(() => f.wire.host.tick(0) === 1);
  const expected = f.wire.host.snapshot();
  assert.equal(expected.authorities.entities.records.length, 3);
  assert.equal((await f.api('/play/save', 'POST', undefined, a.token)).status, 200);
  assert.deepEqual(f.s.ledger.readWorldSave(), expected);
  assert.equal(f.s.characters.load(a.account.id, ca.id), null);
  assert.equal((await f.api('/play/unbind', 'POST', undefined, a.token)).status, 200);
  assert.equal(await bind(ca.id, a.token), ea);
  const again = await f.ws(a.token); await until(() => again.messages.length);
  assert.deepEqual(f.wire.host.snapshot(), expected);
  await f.restart();
  assert.deepEqual(f.wire.host.snapshot(), expected);
  assert.equal((await f.api('/session', 'GET', undefined, a.token)).status, 401);
  const login = await f.api('/login', 'POST', { username: a.username, password: a.password });
  assert.equal(await bind(ca.id, login.data.token), ea);
  const resumed = await f.ws(login.data.token); await until(() => resumed.messages.length);
  assert.equal(JSON.stringify(resumed.messages[0]).includes('visited'), true);
  assert.deepEqual(f.wire.host.snapshot(), expected);
});

test('wire binding: duplicate refusal unauthorized upgrade and new login after logout', async t => {
  const f = await fixture(t), p = await f.player();
  const id = (await f.api('/characters', 'POST', { name: 'One Hero' }, p.token)).data.character.id;
  assert.equal((await f.api('/play/save', 'POST', undefined, p.token)).status, 409);
  await assert.rejects(f.ws(p.token), /403/);
  const second = (await f.api('/login', 'POST', { username: p.username, password: p.password })).data;
  const data = { characterId: id };
  assert.equal((await f.api('/play/bind', 'POST', data, p.token)).status, 200);
  const ws = await f.ws(p.token); await until(() => ws.messages.length);
  assert.equal((await f.api('/play/bind', 'POST', data, second.token)).status, 409);
  assert.equal((await f.api('/characters/' + id, 'DELETE', undefined, p.token)).status, 409);
  await assert.rejects(f.ws(p.token), /403/);
  assert.equal((await f.api('/logout', 'POST', undefined, p.token)).status, 200);
  assert.equal((await f.api('/play/bind', 'POST', data, second.token)).status, 200);
  const next = await f.ws(second.token); await until(() => next.messages.length);
});

test('wire shutdown: accepted work drains and world persists without explicit save', async t => {
  const f = await fixture(t);
  f.wire.host.submit({ operation: 'birth' });
  await f.restart();
  assert.equal(f.wire.host.snapshot().authorities.entities.records[0].kind, 'visited');
});

test('wire admin: interactive first bootstrap separate credentials sessions no characters', async t => {
  const adminPassword = secret(); let prompts = 0;
  const f = await fixture(t, { terminal: { interactive: true, async credentials() {
    prompts++; return { username: 'operator', password: adminPassword };
  } } });
  assert.equal(prompts, 1); assert.equal(f.wire.adminAvailable, true);
  const player = await f.player('operator');
  assert.equal((await f.api('/admin/login', 'POST', { username: 'operator', password: player.password })).status, 401);
  const login = await f.api('/admin/login', 'POST', { username: 'operator', password: adminPassword });
  assert.equal(login.status, 200); assert.equal(login.data.kind, 'admin');
  assert.notEqual(login.data.account.id, player.account.id);
  const token = login.data.token;
  assert.equal((await f.api('/admin/session', 'GET', undefined, token)).data.kind, 'admin');
  for (const path of ['/session', '/characters', '/play/save']) assert.equal((await f.api(path, path === '/play/save' ? 'POST' : 'GET', undefined, token)).status, 403);
  assert.equal((await f.api('/admin/session', 'GET', undefined, player.token)).status, 403);
  assert.equal((await f.api('/admin/register', 'POST', { username: 'another', password: secret() }, token)).status, 404);
  const { singleton, ...row } = f.s.ledger.findAdmin('operator');
  assert.equal(singleton, 1);
  assert.throws(() => f.s.ledger.createFirstAdmin({ ...row, id: randomUUID(), username: 'second' }), /UNIQUE/);
  assert.deepEqual(f.s.characters.list(row.id), []);
  assert.throws(() => f.s.characters.create(row.id, 'Admin Hero'), /Account not found/);
  assert.equal((await f.api('/admin/logout', 'POST', undefined, token)).status, 200);
  assert.equal((await f.api('/admin/session', 'GET', undefined, token)).status, 401);
  await f.restart(); assert.equal(prompts, 1);
  assert.equal((await f.api('/admin/login', 'POST', { username: 'operator', password: adminPassword })).status, 200);
});

test('wire admin: noninteractive first launch closes admin face but not player registration', async t => {
  const f = await fixture(t);
  assert.equal(f.wire.adminAvailable, false);
  assert.match(f.wire.adminUnavailableReason, /interactive/);
  assert.equal(f.s.ledger.hasAdmin(), false);
  assert.equal((await f.api('/admin/login', 'POST', { username: 'operator', password: secret() })).status, 503);
  await f.player();
});

test('wire input: JSON bounds and error hygiene over real loopback', async t => {
  const f = await fixture(t);
  for (const [body, content, status] of [['{', 'application/json', 400], ['[]', 'application/json', 400], ['{}', 'text/plain', 415], [JSON.stringify({ x: 'x'.repeat(17000) }), 'application/json', 413]]) {
    const response = await fetch('http://127.0.0.1:' + f.wire.address.port + '/login', { method: 'POST', headers: { 'Content-Type': content }, body });
    assert.equal(response.status, status);
    assert.equal((await response.text()).includes('credential_hash'), false);
  }
});

/** Hold a real request after its headers/partial body reached the listener. */
async function streaming(f, path, token) {
  let req;
  const received = new Promise(resolve => f.wire.listener.once('request', resolve));
  const result = new Promise((resolve, reject) => {
    req = request('http://127.0.0.1:' + f.wire.address.port + path, { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: 'Bearer ' + token
    } }, res => {
      const parts = []; res.on('data', part => parts.push(part));
      res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(parts)) }));
    });
    req.on('error', reject); req.write('{');
  });
  await received;
  return { finish(data) { req.end(JSON.stringify(data).slice(1)); return result; } };
}

test('wire revocation: streaming bodies cannot extend revoked or expired credentials', async t => {
  const f = await fixture(t), p = await f.player();
  const id = (await f.api('/characters', 'POST', { name: 'Existing Hero' }, p.token)).data.character.id;
  for (const reason of ['logout', 'expiry']) {
    const login = (await f.api('/login', 'POST', { username: p.username, password: p.password })).data;
    const create = await streaming(f, '/characters', login.token);
    const bind = await streaming(f, '/play/bind', login.token);
    if (reason === 'logout') assert.equal((await f.api('/logout', 'POST', undefined, login.token)).status, 200);
    else f.advance(1000);
    assert.equal((await create.finish({ name: 'Stale Hero' })).status, 401);
    assert.equal((await bind.finish({ characterId: id })).status, 401);
    assert.equal(f.s.characters.list(p.account.id).length, 1);
  }
});

test('wire expiry: open socket closes and a fresh credential can bind the same entity', async t => {
  const f = await fixture(t), p = await f.player();
  const id = (await f.api('/characters', 'POST', { name: 'Returning Hero' }, p.token)).data.character.id;
  const first = await f.api('/play/bind', 'POST', { characterId: id }, p.token);
  const old = await f.ws(p.token); await until(() => old.messages.length);
  f.advance(1000);
  assert.equal((await f.api('/session', 'GET', undefined, p.token)).status, 401);
  await until(() => !f.wire.host.session('online:' + first.data.entity).connected);
  const login = (await f.api('/login', 'POST', { username: p.username, password: p.password })).data;
  const next = await f.api('/play/bind', 'POST', { characterId: id }, login.token);
  assert.equal(next.status, 200); assert.equal(next.data.entity, first.data.entity);
  const socket = await f.ws(login.token); await until(() => socket.messages.length);
});

test('wire capacity: bounded credentials reclaim capacity on logout', async t => {
  const f = await fixture(t, { maxSessions: 1 }), p = await f.player();
  const credentials = { username: p.username, password: p.password };
  assert.equal((await f.api('/login', 'POST', credentials)).status, 503);
  await f.api('/logout', 'POST', undefined, p.token);
  assert.equal((await f.api('/login', 'POST', credentials)).status, 200);
});

test('wire startup: failed listener startup stops composition and closes its database', async t => {
  const f = await fixture(t), filename = 'wire-failure-' + randomUUID() + '.sqlite';
  const server = openServer(filename);
  t.after(() => {
    server.close();
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(fileURLToPath(new URL('../data/' + filename, import.meta.url)) + suffix, { force: true });
  });
  await assert.rejects(openHttpServer(server, { world: composition(), port: f.wire.address.port,
    terminal: { interactive: false } }), { code: 'EADDRINUSE' });
  assert.throws(() => server.ledger.hasAdmin(), /closed/);
});

test('wire hygiene: untrusted error status and text never become a public response', async t => {
  const world = composition(), privateDetail = secret();
  world.entityForCharacter = () => { throw Object.assign(new Error(privateDetail), { status: 400 }); };
  const f = await fixture(t, { world }), p = await f.player();
  const id = (await f.api('/characters', 'POST', { name: 'Private Hero' }, p.token)).data.character.id;
  assert.deepEqual(await f.api('/play/bind', 'POST', { characterId: id }, p.token), { status: 500, data: { error: 'Request failed' } });
});

/** An interactive founder fixture, never a public admin-registration shortcut. */
async function panelFixture(t, config = {}) {
  const password = secret();
  const f = await fixture(t, { ...config, terminal: { interactive: true,
    async credentials() { return { username: 'founder', password }; } } });
  const login = await f.api('/admin/login', 'POST', { username: 'founder', password });
  assert.equal(login.status, 200);
  return { f, token: login.data.token, account: login.data.account };
}
for (const [method, path] of [['GET', '/admin/accounts'], ['POST', '/admin/accounts'], ['POST', '/admin/admins']]) {
  test('panel authorization: ' + method + ' ' + path + ' requires admin, refuses player tokens', async t => {
    const { f } = await panelFixture(t), player = await f.player();
    const data = method === 'POST' ? { username: 'new_user', password: secret() } : undefined;
    assert.equal((await f.api(path, method, data)).status, 401);
    assert.equal((await f.api(path, method, data, 'unrecognized')).status, 401);
    assert.equal((await f.api(path, method, data, player.token)).status, 403);
  });
}
test('panel accounts: supplied passwords, exact list projections and character counts', async t => {
  const { f, token } = await panelFixture(t), player = await f.player('existing');
  await f.api('/characters', 'POST', { name: 'Existing Hero' }, player.token);
  const password = secret();
  const created = await f.api('/admin/accounts', 'POST', { username: 'Supplied', password }, token);
  assert.equal(created.status, 201); assert.equal(created.data.kind, 'player');
  assert.deepEqual(Object.keys(created.data.account).sort(), ['createdAt', 'id', 'username']);
  assert.equal((await f.api('/login', 'POST', { username: 'supplied', password })).status, 200);
  assert.equal((await f.api('/admin/login', 'POST', { username: 'supplied', password })).status, 401);
  const list = await f.api('/admin/accounts', 'GET', undefined, token);
  assert.equal(list.status, 200);
  assert.deepEqual(Object.keys(list.data).sort(), ['admins', 'players']);
  assert.deepEqual(list.data.players.map(row => [row.username, row.characterCount]), [['existing', 1], ['supplied', 0]]);
  for (const row of list.data.players) {
    assert.deepEqual(Object.keys(row).sort(), ['characterCount', 'createdAt', 'username']);
    assert.ok(Number.isFinite(Date.parse(row.createdAt)));
  }
  assert.deepEqual(Object.keys(list.data.admins[0]).sort(), ['createdAt', 'username']);
  assert.equal(list.data.admins[0].username, 'founder');
  assert.equal(JSON.stringify(list).includes('credential'), false);
  assert.equal(JSON.stringify(list).includes(password), false);
  assert.equal(JSON.stringify(list).includes('Existing Hero'), false);
});
test('panel founder: only founder creates admins; later admins list and create players', async t => {
  const { f, token, account } = await panelFixture(t);
  assert.equal(account.isFounder, true);
  const password = secret();
  const created = await f.api('/admin/admins', 'POST', { username: 'johnny', password, isFounder: true, singleton: 1 }, token);
  assert.equal(created.status, 201); assert.equal(created.data.kind, 'admin');
  const johnny = (await f.api('/admin/login', 'POST', { username: 'johnny', password })).data;
  assert.equal(johnny.account.isFounder, false);
  assert.equal((await f.api('/admin/session', 'GET', undefined, johnny.token)).data.account.isFounder, false);
  assert.deepEqual(await f.api('/admin/admins', 'POST', { username: 'third', password: secret() }, johnny.token),
    { status: 403, data: { error: 'Founder required' } });
  assert.equal((await f.api('/admin/accounts', 'GET', undefined, johnny.token)).status, 200);
  assert.equal((await f.api('/admin/accounts', 'POST', { username: 'new_player', password: secret() }, johnny.token)).status, 201);
  assert.equal((await f.api('/login', 'POST', { username: 'johnny', password })).status, 401);
  for (const path of ['/session', '/characters', '/play/save']) {
    assert.equal((await f.api(path, path === '/play/save' ? 'POST' : 'GET', undefined, johnny.token)).status, 403);
  }
  assert.deepEqual(f.s.characters.list(created.data.account.id), []);
  assert.throws(() => f.s.characters.create(created.data.account.id, 'Admin Hero'), /Account not found/);
  await f.restart();
  const again = (await f.api('/admin/login', 'POST', { username: 'johnny', password })).data;
  assert.equal(again.account.isFounder, false);
  assert.equal((await f.api('/admin/admins', 'POST', { username: 'third', password: secret() }, again.token)).status, 403);
});
test('panel founder: flags cannot be granted by player registration or admin endpoints', async t => {
  const { f, token } = await panelFixture(t), password = secret();
  assert.equal((await f.api('/register', 'POST', { username: 'pretender', password, isFounder: true, singleton: 1 })).status, 201);
  const player = (await f.api('/login', 'POST', { username: 'pretender', password })).data;
  assert.equal(player.kind, 'player'); assert.equal(player.account.isFounder, undefined);
  assert.equal((await f.api('/admin/admins', 'POST', { username: 'attempt', password }, player.token)).status, 403);
  assert.equal((await f.api('/admin/accounts', 'POST', { username: 'panel_player', password, isFounder: true, kind: 'admin' }, token)).status, 201);
  assert.equal((await f.api('/admin/login', 'POST', { username: 'panel_player', password })).status, 401);
  assert.equal((await f.api('/admin/register', 'POST', { username: 'attempt', password }, token)).status, 404);
  assert.equal((await f.api('/admin/admins', 'PATCH', { singleton: 1 }, token)).status, 404);
});
test('panel errors: duplicate and invalid creation share generic responses without secrets', async t => {
  const { f, token } = await panelFixture(t);
  for (const path of ['/admin/accounts', '/admin/admins']) {
    const password = secret();
    assert.equal((await f.api(path, 'POST', { username: 'duplicate', password }, token)).status, 201);
    const duplicate = await f.api(path, 'POST', { username: 'DUPLICATE', password }, token);
    const invalid = await f.api(path, 'POST', { username: '!', password: 'short' }, token);
    assert.deepEqual(duplicate, { status: 400, data: { error: 'Account creation failed' } });
    assert.deepEqual(invalid, duplicate);
    assert.equal(JSON.stringify(duplicate).includes(password), false);
    assert.equal((await f.api(path, 'POST', { username: 'missing_password' }, token)).status, 400);
  }
});
test('panel input: both creation paths retain 16 KiB JSON limit and parser hygiene', async t => {
  const { f, token } = await panelFixture(t);
  for (const path of ['/admin/accounts', '/admin/admins']) {
    for (const [body, content, status] of [['{', 'application/json', 400], ['[]', 'application/json', 400], ['{}', 'text/plain', 415], [JSON.stringify({ x: 'x'.repeat(17000) }), 'application/json', 413]]) {
      const response = await fetch('http://127.0.0.1:' + f.wire.address.port + path, { method: 'POST', headers: {
        'Content-Type': content, Authorization: 'Bearer ' + token }, body });
      assert.equal(response.status, status);
      assert.equal((await response.text()).includes('credential'), false);
    }
  }
});
test('panel revocation: streaming creation cannot extend logout or expiry', async t => {
  for (const reason of ['logout', 'expiry']) {
    const { f, token } = await panelFixture(t);
    const player = await streaming(f, '/admin/accounts', token), admin = await streaming(f, '/admin/admins', token);
    if (reason === 'logout') await f.api('/admin/logout', 'POST', undefined, token); else f.advance(1001);
    for (const pending of [player, admin]) assert.equal((await pending.finish({ username: 'too_late', password: secret() })).status, 401);
    assert.equal(f.s.accounts.getByUsername('too_late'), null);
    assert.equal(f.s.ledger.findAdmin('too_late'), null);
  }
});
/** Real CORS requests, not merely header-object unit tests. */
async function corsRequest(f, path, { method = 'GET', origin, token, data, preflightMethod, preflightHeaders } = {}) {
  return fetch('http://127.0.0.1:' + f.wire.address.port + path, { method, headers: {
    ...(origin === undefined ? {} : { Origin: origin }), ...(token ? { Authorization: 'Bearer ' + token } : {}),
    ...(data ? { 'Content-Type': 'application/json' } : {}),
    ...(preflightMethod ? { 'Access-Control-Request-Method': preflightMethod } : {}),
    ...(preflightHeaders ? { 'Access-Control-Request-Headers': preflightHeaders } : {})
  }, body: data ? JSON.stringify(data) : undefined });
}
test('panel CORS: allowlisted preflight and authenticated request work without cookie credentials', async t => {
  const origin = 'https://ronkrelic.github.io', { f, token } = await panelFixture(t, { allowedOrigins: [origin] });
  const preflight = await corsRequest(f, '/admin/accounts', { method: 'OPTIONS', origin, preflightMethod: 'POST', preflightHeaders: 'authorization, Content-Type' });
  assert.equal(preflight.status, 204); assert.equal(await preflight.text(), '');
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  assert.equal(preflight.headers.get('access-control-allow-credentials'), null);
  assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/);
  const list = await corsRequest(f, '/admin/accounts', { origin, token });
  assert.equal(list.status, 200); assert.equal(list.headers.get('access-control-allow-origin'), origin);
  assert.match(list.headers.get('vary'), /Origin/);
  const created = await corsRequest(f, '/admin/accounts', { method: 'POST', origin, token, data: { username: 'cors_player', password: secret() } });
  assert.equal(created.status, 201);
  const noAuth = await corsRequest(f, '/admin/accounts', { origin });
  assert.equal(noAuth.status, 401); assert.equal(noAuth.headers.get('access-control-allow-origin'), origin);
});
test('panel CORS: unlisted origin refused before reads, credentials, mutations or preflight', async t => {
  const { f, token } = await panelFixture(t, { allowedOrigins: ['https://ronkrelic.github.io'] });
  for (const origin of ['https://evil.example', 'https://ronkrelic.github.io.evil.example', 'null']) {
    for (const method of ['GET', 'POST', 'OPTIONS']) {
      const response = await corsRequest(f, '/admin/accounts', { origin, method, token,
        ...(method === 'POST' ? { data: { username: 'forbidden', password: secret() } } : {}), preflightMethod: 'POST' });
      assert.equal(response.status, 403); assert.equal(response.headers.get('access-control-allow-origin'), null);
    }
  }
  assert.equal(f.s.accounts.getByUsername('forbidden'), null);
});
test('panel CORS: default closed while no-Origin loopback and open registration still work', async t => {
  const { f, token } = await panelFixture(t);
  for (const method of ['GET', 'OPTIONS']) {
    const response = await corsRequest(f, '/admin/accounts', { origin: 'https://ronkrelic.github.io', token, method, preflightMethod: 'GET' });
    assert.equal(response.status, 403); assert.equal(response.headers.get('access-control-allow-origin'), null);
  }
  assert.equal((await corsRequest(f, '/admin/accounts', { token })).status, 200);
  await f.player('public_registration_still_open');
});
test('panel CORS: disallowed preflight methods and headers never open the wire', async t => {
  const origin = 'https://ronkrelic.github.io', { f } = await panelFixture(t, { allowedOrigins: [origin] });
  for (const options of [{ preflightMethod: 'PUT' }, { preflightMethod: 'POST', preflightHeaders: 'X-Secret' }, {}]) {
    assert.equal((await corsRequest(f, '/admin/accounts', { method: 'OPTIONS', origin, ...options })).status, 403);
  }
});

test('panel CORS: WebSocket upgrade also refuses an unlisted browser origin', async t => {
  const { f } = await panelFixture(t, { allowedOrigins: ['https://ronkrelic.github.io'] }), player = await f.player();
  const id = (await f.api('/characters', 'POST', { name: 'Origin Hero' }, player.token)).data.character.id;
  await f.api('/play/bind', 'POST', { characterId: id }, player.token);
  const url = 'ws://127.0.0.1:' + f.wire.address.port + '/play';
  await assert.rejects(connect(url, player.token, 'https://evil.example'), /Upgrade refused/);
  const allowed = await connect(url, player.token, 'https://ronkrelic.github.io');
  allowed.connection.close();
});
test('panel CORS: configuration rejects wildcard opaque and non-origin entries', async () => {
  for (const allowedOrigins of ['*', ['*'], ['null'], ['https://example.org/'], ['https://example.org/path'], ['ftp://example.org'], ['https://user@example.org']]) {
    await assert.rejects(openHttpServer({}, { world: composition(), allowedOrigins }), /Invalid allowed origins/);
  }
});

/** Execute the actual inline UI script against a minimal DOM/transport double.
 * Loopback tests above prove the real API; these prove UI state and request wiring.
 */
function panelUI(handler, workshop, detachAccounts = false) {
  const html = readFileSync(new URL('../../docs/admin/index.html', import.meta.url), 'utf8');
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const nodes = {}, requests = [], timers = new Map(); let nextTimer=0, mounted=false;
  const element = () => ({ hidden: false, disabled: false, value: '', textContent: '', children: [], handlers: {},
    addEventListener(type, fn) { this.handlers[type] = fn; },
    replaceChildren(...children) { this.children = children; }, append(child) { this.children.push(child); },
    querySelector() { return this.button; }, reset() { for (const input of Object.values(this.elements)) input.value = ''; }
  });
  for (const id of ['notice', 'panel', 'login', 'create-player', 'create-admin', 'players', 'admins', 'identity', 'origin', 'founder-note', 'refresh', 'logout']) nodes[id] = element();
  for (const id of ['login', 'create-player', 'create-admin']) {
    nodes[id].elements = { username: element(), password: element() }; nodes[id].button = element();
  }
  nodes.panel.hidden = true; nodes['create-admin'].hidden = true; nodes['founder-note'].hidden = true;
  runInNewContext(script, { URL, Date, AbortSignal, canonWorkshop: workshop,
    // Model browser timers deterministically: no real expired fixture timestamp fires.
    setTimeout(fn,delay){const id=++nextTimer;timers.set(id,{fn,delay});return id;},
    clearTimeout(id){timers.delete(id);}, document: { getElementById: id => mounted && detachAccounts && ['players', 'admins', 'create-player', 'create-admin'].includes(id) ? null : nodes[id], createElement: element },
    async fetch(url, options) {
      requests.push({ url, options });
      const result = await handler(url, options);
      return { status: result.status ?? 200, ok: (result.status ?? 200) < 400, async json() { if (result.jsonError) throw result.jsonError; return result.data; } };
    }
  });
  mounted = true;
  return { nodes, requests, timers,
    async fire(id, type = 'submit') {
      await nodes[id].handlers[type]({ preventDefault() {} });
      await until(() => !nodes[id].button?.disabled);
    },
    async login() {
      nodes.origin.value = 'https://example.test'; nodes.login.elements.username.value = 'operator';
      nodes.login.elements.password.value = secret(); await this.fire('login');
    }
  };
}
/** Deterministic fake API: no test credentials or tokens leave the VM. */
function panelReplies(founder = true) {
  return async url => {
    const path = new URL(url).pathname;
    if (path === '/admin/login') return { data: { token: 'test-only-ephemeral-token' } };
    if (path === '/admin/session') return { data: { kind: 'admin', account: { username: 'operator', isFounder: founder }, expiresAt: 43200000 } };
    if (path === '/admin/accounts') return { data: { players: [{ username: '<not-html>', createdAt: '2026-12-03T00:00:00Z', characterCount: 2 }], admins: [{ username: 'operator', createdAt: '2026-12-03T00:00:00Z' }] } };
    return { data: { ok: true } };
  };
}
test('panel UI: initial page is inert; founder login wires Bearer omit and safe text rendering', async () => {
  const ui = panelUI(panelReplies());
  assert.equal(ui.requests.length, 0); assert.equal(ui.nodes.panel.hidden, true);
  await ui.login();
  assert.equal(ui.nodes.panel.hidden, false); assert.equal(ui.nodes.login.hidden, true);
  assert.equal(ui.nodes['create-admin'].hidden, false);
  assert.equal(ui.nodes.login.elements.password.value, '');
  assert.equal(ui.requests.length, 3);
  assert.equal(JSON.parse(ui.requests[0].options.body).password.length > 0, true);
  for (const req of ui.requests) { assert.equal(req.options.credentials, 'omit'); assert.equal(req.options.redirect, 'error'); }
  assert.equal(ui.requests[0].options.headers.Authorization, undefined);
  assert.match(ui.requests[1].options.headers.Authorization, /^Bearer /);
  assert.equal(ui.nodes.players.children[0].children[0].textContent, '<not-html>');
  await ui.fire('logout', 'click');
  assert.equal(ui.nodes.panel.hidden, true); assert.equal(ui.nodes.login.hidden, false);
  assert.equal(ui.nodes.players.children.length, 0);
});
test('panel UI: ordinary admin has no create-admin form but can create a player', async () => {
  const replies = panelReplies(false);
  const ui = panelUI(async (url, options) => options.method === 'POST' && url.endsWith('/admin/accounts') ? { status: 201, data: { kind: 'player' } } : replies(url, options));
  await ui.login();
  assert.equal(ui.nodes['create-admin'].hidden, true); assert.equal(ui.nodes['founder-note'].hidden, false);
  ui.nodes['create-player'].elements.username.value = 'new_player';
  ui.nodes['create-player'].elements.password.value = secret();
  await ui.fire('create-player');
  assert.match(ui.nodes.notice.textContent, /Account created/);
  assert.equal(ui.nodes['create-player'].elements.password.value, '');
  assert.equal(ui.requests.some(req => req.url.endsWith('/admin/accounts') && req.options.method === 'POST'), true);
});
test('panel UI: invalid destinations never receive credentials; HTTP errors are explicit', async () => {
  for (const origin of ['https://example.test/path', 'https://user@example.test', 'ftp://example.test', 'https://example.test?query']) {
    const ui = panelUI(() => { throw Error('must not request'); });
    ui.nodes.origin.value = origin; ui.nodes.login.elements.password.value = secret();
    await ui.fire('login');
    assert.equal(ui.requests.length, 0); assert.equal(ui.nodes.panel.hidden, true);
    assert.match(ui.nodes.notice.textContent, /^Invalid API origin/);
  }
  const ui = panelUI(async () => ({ status: 401, data: { error: 'private implementation detail' } }));
  await ui.login(); assert.equal(ui.nodes.panel.hidden, true);
  assert.match(ui.nodes.notice.textContent, /Server returned status 401: private implementation detail/);
});
test('panel UI: successful creation is not misreported when account refresh fails', async () => {
  const replies = panelReplies(); let created = false;
  const ui = panelUI(async (url, options) => {
    if (url.endsWith('/admin/accounts') && options.method === 'POST') { created = true; return { status: 201, data: { kind: 'player' } }; }
    if (created) throw Error('Offline');
    return replies(url, options);
  });
  await ui.login();
  ui.nodes['create-player'].elements.username.value = 'new_player'; ui.nodes['create-player'].elements.password.value = secret();
  await ui.fire('create-player');
  assert.match(ui.nodes.notice.textContent, /Account created, but list refresh failed/);
  await ui.fire('logout', 'click');
  assert.equal(ui.nodes.panel.hidden, true); assert.match(ui.nodes.notice.textContent, /could not be confirmed/);
});

/** Session expiry is a UI convenience, never a substitute for server rechecks. */
test('panel UI: expiry clears local state and returns to sign-in without another request', async()=>{
 const ui=panelUI(panelReplies());await ui.login();assert.equal(ui.timers.size,1);
 const before=ui.requests.length;const timer=[...ui.timers.values()][0];assert.ok(timer.delay>=0);timer.fn();
 assert.equal(ui.nodes.panel.hidden,true);assert.equal(ui.nodes.login.hidden,false);assert.equal(ui.timers.size,0);assert.equal(ui.requests.length,before);assert.match(ui.nodes.notice.textContent,/Session expired or revoked/);
});
test('panel UI: a revoked session clears credentials on API response and reports expiry', async()=>{
 const replies=panelReplies();let revoked=false;
 const ui=panelUI(async(url,options)=>revoked?{status:401,data:{error:'Authentication required'}}:replies(url,options));
 await ui.login();revoked=true;await ui.fire('refresh','click');assert.equal(ui.nodes.panel.hidden,true);assert.equal(ui.timers.size,0);assert.equal(ui.nodes.players.children.length,0);
});

/** The projection is deliberately closed: no environment, paths, credentials or saves. */
test('admin configuration: exact startup projection with actual listener and no private records',async t=>{
 const {f,token}=await panelFixture(t,{maxSessions:23,allowedOrigins:['https://maker.example']});
 const result=await f.api('/admin/configuration','GET',undefined,token);assert.equal(result.status,200);
 assert.deepEqual(Object.keys(result.data).sort(),['allowedOrigins','canonAdoption','editable','listener','maxSessions','sessionLifetimeMs']);
 assert.deepEqual(result.data.listener,{host:'127.0.0.1',port:f.wire.address.port});assert.equal(result.data.maxSessions,23);assert.equal(result.data.sessionLifetimeMs,1000);assert.equal(result.data.editable,false);assert.deepEqual(result.data.allowedOrigins,['https://maker.example']);
 assert.match(result.data.canonAdoption,/not hot-reloaded/);
});
test('admin configuration: anonymous player expired and disallowed-origin reads are refused',async t=>{
 const {f,token}=await panelFixture(t),player=await f.player();
 assert.equal((await f.api('/admin/configuration')).status,401);assert.equal((await f.api('/admin/configuration','GET',undefined,player.token)).status,403);
 const response=await fetch('http://127.0.0.1:'+f.wire.address.port+'/admin/configuration',{headers:{Authorization:'Bearer '+token,Origin:'https://untrusted.example'}});assert.equal(response.status,403);
 f.advance(1000);assert.equal((await f.api('/admin/configuration','GET',undefined,token)).status,401);
});
test('admin configuration: mutation methods cannot alter live origins or session policy',async t=>{
 const {f,token}=await panelFixture(t);
 for(const method of ['POST','PUT','DELETE'])assert.equal((await f.api('/admin/configuration',method,{maxSessions:1,allowedOrigins:['*']},token)).status,405);
 const result=await f.api('/admin/configuration','GET',undefined,token);assert.equal(result.data.maxSessions,4096);assert.deepEqual(result.data.allowedOrigins,[]);
});
/** Compatibility preflight never substitutes for Chrome LNA user permission. */
test('local sign-in PNA: allowed origin receives conditional true and cache variation', async t => {
  const origin = 'https://thefoundationsofgaming.github.io';
  const f = await fixture(t, { allowedOrigins: [origin] });
  const url = 'http://127.0.0.1:' + f.wire.address.port + '/admin/login';
  const headers = { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' };
  const response = await fetch(url, { method: 'OPTIONS', headers: { ...headers, 'Access-Control-Request-Private-Network': 'true' } });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get('access-control-allow-private-network'), 'true');
  assert.equal(response.headers.get('access-control-allow-origin'), origin);
  assert.equal(response.headers.get('access-control-allow-credentials'), null);
  assert.match(response.headers.get('vary'), /Access-Control-Request-Private-Network/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const ordinary = await fetch(url, { method: 'OPTIONS', headers });
  assert.equal(ordinary.status, 204); assert.equal(ordinary.headers.get('access-control-allow-private-network'), null);
});
test('local sign-in PNA: forbidden and lookalike origins never receive private-network approval', async t => {
  const origin = 'https://thefoundationsofgaming.github.io', f = await fixture(t, { allowedOrigins: [origin] });
  for (const value of ['https://unlisted.example', origin + '.evil.example', 'null', origin + '/path']) {
    const response = await fetch('http://127.0.0.1:' + f.wire.address.port + '/admin/login', { method: 'OPTIONS', headers: {
      Origin: value, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Private-Network': 'true' } });
    assert.equal(response.status, 403); assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.equal(response.headers.get('access-control-allow-private-network'), null);
  }
});
test('local sign-in PNA: invalid values methods headers and missing origin stay closed', async t => {
  const origin = 'https://maker.example', f = await fixture(t, { allowedOrigins: [origin] });
  const base = { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Private-Network': 'true' };
  for (const headers of [{ ...base, 'Access-Control-Request-Private-Network': 'false' }, { ...base, 'Access-Control-Request-Method': 'PUT' },
    { ...base, 'Access-Control-Request-Headers': 'X-Unknown' }, { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Private-Network': 'true' }]) {
    const response = await fetch('http://127.0.0.1:' + f.wire.address.port + '/admin/login', { method: 'OPTIONS', headers });
    assert.equal(response.status, 403); assert.equal(response.headers.get('access-control-allow-private-network'), null);
  }
});
test('local sign-in logs: completion status origin and route only, never body bearer query or ids', async t => {
  const lines = [], origin = 'https://maker.example', f = await fixture(t, { allowedOrigins: [origin], requestLog: line => lines.push(line) });
  const p = await f.player(), initial = lines.length;
  const response = await fetch('http://127.0.0.1:' + f.wire.address.port + '/session?token=' + p.token, { headers: { Origin: origin, Authorization: 'Bearer ' + p.token } });
  assert.equal(response.status, 200); await response.text();
  assert.equal(lines[initial], '[local-api] GET /session -> 200 origin=' + origin);
  const bad = await fetch('http://127.0.0.1:' + f.wire.address.port + '/admin/login', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ username: p.username, password: p.password }) });
  assert.equal(bad.status, 503); await bad.text();
  const denied = await fetch('http://127.0.0.1:' + f.wire.address.port + '/session', { headers: { Origin: 'https://unlisted.example' } });
  assert.equal(denied.status, 403); await denied.text();
  assert.equal((await f.api('/private-' + p.token)).status, 401);
  assert.ok(lines.includes('[local-api] GET /[id] -> 401'));
  assert.ok(lines.some(line => line.includes('POST /admin/login -> 503')));
  assert.ok(lines.some(line => line.endsWith('403 origin=https://unlisted.example')));
  assert.equal(lines.length, initial + 4);
  for (const value of [p.token, p.password, '?token=', 'Bearer', 'password']) assert.equal(lines.join('\n').includes(value), false);
});
test('local sign-in logs: malformed origin is redacted and a broken sink cannot change replies', async t => {
  const lines = [], f = await fixture(t, { requestLog: line => { lines.push(line); throw Error('sink unavailable'); } });
  const response = await fetch('http://127.0.0.1:' + f.wire.address.port + '/session', { headers: { Origin: 'not-an-origin' } });
  assert.equal(response.status, 403); await response.text();
  assert.deepEqual(lines, ['[local-api] GET /session -> 403 origin=[invalid origin]']);
  assert.equal((await f.api('/session')).status, 401);
});
test('local sign-in errors: network refusal explains server CORS and Chrome permission, never raw exception', async () => {
  const ui = panelUI(() => { throw Error('raw-private-error'); }); await ui.login();
  assert.match(ui.nodes.notice.textContent, /Could not reach the server/);
  assert.match(ui.nodes.notice.textContent, /CORS or local-network access/);
  assert.match(ui.nodes.notice.textContent, /site settings/);
  assert.equal(ui.nodes.notice.textContent.includes('raw-private-error'), false); assert.equal(ui.nodes.panel.hidden, true);
});
test('local sign-in errors: header and body timeouts are distinct from network refusal', async () => {
  for (const body of [false, true]) {
    const error = Object.assign(Error('private timeout'), { name: 'TimeoutError' });
    const ui = panelUI(() => { if (!body) throw error; return { jsonError: error }; }); await ui.login();
    assert.match(ui.nodes.notice.textContent, /Request timed out after 10 seconds/);
    assert.equal(ui.nodes.notice.textContent.includes('private timeout'), false);
  }
});
test('local sign-in errors: login 401 includes server message but redacts echoed password', async () => {
  let password;
  const ui = panelUI((url, options) => { password = JSON.parse(options.body).password; return { status: 401, data: { error: 'Invalid credentials ' + password } }; });
  await ui.login(); assert.match(ui.nodes.notice.textContent, /Server returned status 401: Invalid credentials \[redacted\]/);
  assert.equal(ui.nodes.notice.textContent.includes(password), false); assert.equal(ui.nodes.login.elements.password.value, '');
});
test('local sign-in errors: non-JSON failure preserves status and invalid successful JSON is named', async () => {
  for (const status of [502, 200]) {
    const ui = panelUI(() => ({ status, jsonError: new SyntaxError('private parser detail') })); await ui.login();
    assert.match(ui.nodes.notice.textContent, status === 502 ? /Server returned status 502/ : /invalid JSON for \/admin\/login/);
    assert.equal(ui.nodes.notice.textContent.includes('private parser detail'), false);
  }
});
test('local sign-in errors: session and account loading identify the failed later step', async () => {
  const replies = panelReplies();
  for (const [path, step] of [['/admin/session', 'session verification'], ['/admin/accounts', 'account list refresh']]) {
    const ui = panelUI((url, options) => new URL(url).pathname === path ? { status: 503, data: { error: 'Service unavailable' } } : replies(url, options));
    await ui.login(); assert.match(ui.nodes.notice.textContent, /Signed in, but the panel failed during/);
    assert.ok(ui.nodes.notice.textContent.includes(step)); assert.match(ui.nodes.notice.textContent, /status 503: Service unavailable/);
    assert.equal(ui.nodes.panel.hidden, true); assert.equal(ui.timers.size, 0);
  }
});
test('local sign-in errors: rendering and maker desk exceptions are named without leaking token', async () => {
  const replies = panelReplies();
  const rendering = panelUI((url, options) => new URL(url).pathname === '/admin/session' ? { data: { kind: 'admin', expiresAt: 43200000 } } : replies(url, options));
  await rendering.login(); assert.match(rendering.nodes.notice.textContent, /panel identity rendering/);
  const desk = panelUI(replies, { clear() {}, open() { throw Error('test-only-ephemeral-token'); } });
  await desk.login(); assert.match(desk.nodes.notice.textContent, /maker desk loading/);
  assert.equal(desk.nodes.notice.textContent.includes('test-only-ephemeral-token'), false);
  assert.equal(desk.nodes.panel.hidden, true); assert.equal(desk.timers.size, 0);
});
/** The real maker desk temporarily detaches accountContents before sign-in. */
test('local sign-in integration: detached account controls survive cleanup login logout and retry', async () => {
  const ui = panelUI(panelReplies(), undefined, true);
  await ui.login();
  assert.equal(ui.nodes.panel.hidden, false); assert.equal(ui.nodes.notice.textContent, 'Signed in.');
  await ui.fire('logout', 'click');
  assert.equal(ui.nodes.panel.hidden, true); assert.equal(ui.nodes.login.hidden, false);
  const count = ui.requests.length;
  ui.nodes.origin.value = 'https://example.test/path';
  await ui.fire('login');
  assert.match(ui.nodes.notice.textContent, /^Invalid API origin/);
  assert.equal(ui.requests.length, count);
  await ui.login(); assert.equal(ui.nodes.panel.hidden, false);
});
