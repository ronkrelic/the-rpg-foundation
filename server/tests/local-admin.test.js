/** Executing one-door proofs; every SQLite file lives in a disposable temp tree. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { localOptions, composition, installShutdown } from '../local-admin.js';
import { ServerHost } from '../../src/hosts/server-host.js';
const optIn = { NODE_ENV: 'test', RPG_DEV_ADMIN: '1' };
const source = new URL('../../', import.meta.url);
const closers = new Map();
function tree(t) {
  const root = mkdtempSync(join(tmpdir(), 'rpg-one-door-'));
  for (const path of ['src', 'canon', 'server', 'vendor/sqlite', 'docs', 'package.json']) cpSync(new URL(path, source), join(root, path), {
    recursive: true, filter: path => !/[\\/]server[\\/](data|tests)(?:[\\/]|$)/.test(path) });
  t.after(async () => { try { await closers.get(root)?.(); } finally { closers.delete(root); rmSync(root, { recursive: true, force: true }); } });
  return root;
}
async function fixture(t, args = []) {
  const root = tree(t), prior = { NODE_ENV: process.env.NODE_ENV, RPG_DEV_ADMIN: process.env.RPG_DEV_ADMIN };
  Object.assign(process.env, optIn);
  t.after(() => { for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const module = await import(pathToFileURL(join(root, 'server/local-admin.js')));
  let live;
  async function start() { live = await module.startLocalAdmin({ args, port: 0, terminal: { interactive: false } }); }
  await start();
  closers.set(root, () => live.wire.close());
  return { root, get live() { return live; },
    async restart() { await live.wire.close(); await start(); },
    async api(path, method = 'GET', data, token, origin = 'https://ronkrelic.github.io') {
      const response = await fetch('http://127.0.0.1:' + live.wire.address.port + path, { method,
        headers: { Origin: origin, ...(data ? { 'Content-Type': 'application/json' } : {}),
          ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: data ? JSON.stringify(data) : undefined });
      return { status: response.status, data: await response.json() };
    }
  };
}
test('one door: default real data, explicit disposable data, strict port and origins', () => {
  const config = localOptions(optIn);
  assert.equal(config.filename, 'local-world.sqlite'); assert.equal(config.disposable, false);
  assert.equal(config.port, 8787); assert.equal(config.host, '127.0.0.1');
  assert.deepEqual(config.allowedOrigins, ['https://ronkrelic.github.io', 'http://127.0.0.1:8787', 'https://thefoundationsofgaming.github.io']);
  const scratch = localOptions(optIn, ['--disposable']);
  assert.equal(scratch.filename, 'workshop-dev.sqlite'); assert.equal(scratch.disposable, true);
  assert.equal(localOptions({ ...optIn, RPG_DEV_PORT: '3743' }).port, 3743);
  assert.equal(localOptions({ ...optIn, RPG_DEV_PORT: '3743' }).allowedOrigins[1], 'http://127.0.0.1:3743');
  for (const RPG_DEV_PORT of ['', '0', '-1', '65536', '8787junk', '1.5', ' 8787', 'Infinity']) {
    assert.throws(() => localOptions({ ...optIn, RPG_DEV_PORT }), /RPG_DEV_PORT/);
  }
  assert.throws(() => localOptions(optIn, ['--unknown']), /Usage/);
});
test('one door: CLI refuses outside double opt-in before any database initialization', t => {
  const root = tree(t), entry = join(root, 'server/local-admin.js');
  for (const env of [{ NODE_ENV: 'production', RPG_DEV_ADMIN: '1' }, { NODE_ENV: 'development', RPG_DEV_ADMIN: '' }, { NODE_ENV: '', RPG_DEV_ADMIN: '1' }]) {
    const result = spawnSync(process.execPath, [entry], { env: { ...process.env, ...env }, encoding: 'utf8' });
    assert.equal(result.status, 1); assert.match(result.stderr, /requires NODE_ENV/);
    assert.equal(existsSync(join(root, 'server/data')), false);
  }
  for (const NODE_ENV of ['development', 'test']) assert.equal(localOptions({ ...optIn, NODE_ENV }).host, '127.0.0.1');
});
test('one door: real composition binds identity, births, exposes population and restores', async () => {
  const world = await composition(), options = world.fresh(), host = new ServerHost(options);
  const id = world.entityForCharacter({ id: 'hero' });
  assert.equal(world.entityForCharacter({ id: 'hero' }), id);
  assert.equal(options.validateWish({ operation: 'birth', character: id }, { character: id }), true);
  assert.equal(options.validateWish({ operation: 'birth', character: 'foreign' }, { character: id }), false);
  assert.equal(host.submit({ operation: 'birth' }).accepted, true); assert.equal(host.tick(0), 1);
  assert.equal(options.snapshotRecords().length, 2); assert.equal(options.view(), true);
  const saved = host.snapshot(); host.stop();
  const next = await composition(), restored = ServerHost.restore(saved, next);
  assert.deepEqual(restored.snapshot(), saved); assert.equal(next.entityForCharacter({ id: 'hero' }), id);
  restored.stop();
});
test('one door: workshop policy denies wishes, binding and population independent of data', async () => {
  const world = await composition({ workshop: true }), options = world.fresh(), host = new ServerHost(options);
  assert.equal(host.submit({ operation: 'birth' }).accepted, false); assert.equal(host.tick(0), 0);
  assert.deepEqual(options.snapshotRecords(), []); assert.equal(options.view(), false);
  assert.throws(() => world.entityForCharacter({ id: 'hero' }), /does not bind/);
  assert.throws(() => options.applyWish({ operation: 'birth' }), /no playable world/);
  host.stop();
});
test('one door: default fresh persistent DB, canon, bearer auth, binding and shutdown restore', async t => {
  const f = await fixture(t);
  assert.equal(f.live.wire.address.address, '127.0.0.1');
  assert.equal(existsSync(join(f.root, 'server/data/local-world.sqlite')), true);
  assert.equal(existsSync(join(f.root, 'server/data/workshop-dev.sqlite')), false);
  assert.equal(f.live.server.ledger.readWorldSave(), null);
  assert.equal((await f.api('/admin/canon')).status, 401);
  const admin = await f.api('/admin/login', 'POST', { username: 'tAdmin', password: 'admin' });
  assert.equal(admin.status, 200); assert.equal(admin.data.account.isFounder, true);
  assert.equal((await f.api('/admin/canon', 'GET', null, admin.data.token)).status, 200);
  assert.equal((await f.api('/admin/canon', 'GET', null, admin.data.token, 'https://evil.invalid')).status, 403);
  assert.equal((await f.api('/register', 'POST', { username: 'player', password: 'a-long-test-password' })).status, 201);
  let login = await f.api('/login', 'POST', { username: 'player', password: 'a-long-test-password' });
  const character = await f.api('/characters', 'POST', { name: 'Hero' }, login.data.token);
  assert.equal(character.status, 201);
  const binding = await f.api('/play/bind', 'POST', { characterId: character.data.character.id }, login.data.token);
  assert.equal(binding.status, 200);
  f.live.wire.host.submit({ operation: 'birth' });
  await f.restart(); // close must drain the pending birth before saving.
  assert.equal(f.live.wire.host.snapshot().authorities.entities.records.length, 2);
  assert.equal((await f.api('/session', 'GET', null, login.data.token)).status, 401);
  login = await f.api('/login', 'POST', { username: 'player', password: 'a-long-test-password' });
  const rebound = await f.api('/play/bind', 'POST', { characterId: character.data.character.id }, login.data.token);
  assert.equal(rebound.status, 200); assert.equal(rebound.data.entity, binding.data.entity);
  const adminAgain = await f.api('/admin/login', 'POST', { username: 'tAdmin', password: 'admin' });
  assert.equal(adminAgain.data.account.id, admin.data.account.id);
  t.diagnostic('Fresh persistent local-world.sqlite; birth drained on close; identity reused after reopen.');
});
test('one door: disposable flag retains non-interactive workshop and separate scratch DB', async t => {
  const f = await fixture(t, ['--disposable']);
  assert.equal(existsSync(join(f.root, 'server/data/workshop-dev.sqlite')), true);
  assert.equal(existsSync(join(f.root, 'server/data/local-world.sqlite')), false);
  assert.equal(f.live.wire.host.submit({ operation: 'birth' }).accepted, false);
  assert.equal(f.live.wire.host.tick(0), 0); assert.deepEqual(f.live.wire.host.snapshot().authorities.entities.records, []);
  const login = await f.api('/admin/login', 'POST', { username: 'tAdmin', password: 'admin' });
  assert.equal(login.status, 200); await f.restart();
  assert.deepEqual(f.live.wire.host.snapshot().authorities.entities.records, []);
});
test('one door: production HTTP canon stays 404 and non-loopback workshop stays disabled', async t => {
  const root = tree(t), previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; });
  const { openServer } = await import(pathToFileURL(join(root, 'server/index.js')));
  const { openHttpServer } = await import(pathToFileURL(join(root, 'server/http.js')));
  const { workshopEnabled } = await import(pathToFileURL(join(root, 'server/canon-workshop.js')));
  assert.equal(workshopEnabled(optIn, '0.0.0.0'), false);
  const wire = await openHttpServer(openServer('production-test.sqlite'), { world: await composition(), terminal: { interactive: false } });
  closers.set(root, () => wire.close());
  const response = await fetch('http://127.0.0.1:' + wire.address.port + '/admin/canon');
  assert.equal(response.status, 404);
});
test('one door: repeated shutdown signals save and close only once', async () => {
  const signals = new EventEmitter(); let calls = 0, messages = 0;
  const stop = installShutdown({ async close() { calls++; } }, signals, { log() { messages++; }, error() { assert.fail('unexpected failure'); } });
  signals.emit('SIGINT'); signals.emit('SIGTERM');
  const first = stop(); assert.equal(stop(), first); await first;
  assert.equal(calls, 1); assert.equal(messages, 1);
});
test('one door: SIGTERM CLI shutdown persists a fresh real world and exits cleanly', async t => {
  const root = tree(t);
  // A free port is allocated only for this test; CLI port validation stays 1–65535.
  const { createServer } = await import('node:net');
  const reservation = createServer(); await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  const child = spawn(process.execPath, [join(root, 'server/local-admin.js')], {
    env: { ...process.env, ...optIn, RPG_DEV_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  let output = '', errors = '';
  child.stderr.on('data', data => { errors += data; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('CLI startup timeout: ' + errors)), 15000);
    child.once('error', reject); child.once('exit', code => { clearTimeout(timer); reject(Error('Early exit ' + code + ': ' + errors)); });
    child.stdout.on('data', data => { output += data; if (output.includes('Local admin API:')) { clearTimeout(timer); resolve(); } });
  });
  // The actual CLI uses its default console sink; no injected logger in this proof.
  const response = await fetch('http://127.0.0.1:' + port + '/admin/session', { headers: { Origin: 'https://thefoundationsofgaming.github.io' } });
  assert.equal(response.status, 401); await response.text();
  const deadline = Date.now() + 5000;
  while (!output.includes('[local-api] GET /admin/session -> 401 origin=https://thefoundationsofgaming.github.io')) {
    assert.ok(Date.now() < deadline, 'default CLI request log missing');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const exited = once(child, 'exit'); child.kill('SIGTERM');
  const [code, signal] = await exited;
  assert.equal(code, 0); assert.equal(signal, null); assert.match(output, /Local admin stopped/);
  assert.deepEqual(readdirSync(join(root, 'server/data')).filter(name => name.endsWith('.sqlite')), ['local-world.sqlite']);
  const { openServer } = await import(pathToFileURL(join(root, 'server/index.js')));
  const server = openServer('local-world.sqlite');
  try { assert.deepEqual(server.ledger.readWorldSave().authorities.entities.records, []); } finally { server.close(); }
  t.diagnostic(output.trim());
});
