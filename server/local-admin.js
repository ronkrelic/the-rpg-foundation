/**
 * The RPG Foundation local operator door (Node 24.x).
 * Default: fresh-on-first-run persistent local-world.sqlite and a playable world.
 * --disposable: workshop-dev.sqlite, deny-all wishes, no records or interaction.
 * Both remain development-only; data selection is separate from world policy.
 * @module server/local-admin
 */
import { pathToFileURL } from 'node:url';

/** Validate before importing writable services. Never widen the loopback bind. */
export function localOptions(env = process.env, args = []) {
  if (!['development', 'test'].includes(env.NODE_ENV) || env.RPG_DEV_ADMIN !== '1') {
    throw Error('Local admin requires NODE_ENV=development or test and RPG_DEV_ADMIN=1');
  }
  if (args.some(arg => arg !== '--disposable')) throw Error('Usage: node server/local-admin.js [--disposable]');
  const text = env.RPG_DEV_PORT ?? '8787', port = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw Error('RPG_DEV_PORT must be an integer from 1 to 65535.');
  }
  const disposable = args.includes('--disposable');
  return { filename: disposable ? 'workshop-dev.sqlite' : 'local-world.sqlite', disposable,
    host: '127.0.0.1', port,
    allowedOrigins: ['https://ronkrelic.github.io', 'http://127.0.0.1:' + port, 'https://thefoundationsofgaming.github.io'] };
}

/** World policy has no knowledge of database names or data lifecycle. */
export async function composition({ workshop = false } = {}) {
  const { EventBus } = await import('../src/core/events.js');
  const { ManualClock } = await import('../src/core/clock.js');
  const { EntityRegistry } = await import('../src/systems/entities.js');
  const { SaveGame } = await import('../src/systems/savegame.js');
  let entities;
  const events = new EventBus(), clock = new ManualClock();
  const manifest = () => ({ saveOrder: ['entities'], restoreOrder: ['entities'],
    entries: [{ key: 'entities', snapshot: () => entities.snapshot(),
      restore: (state, context) => EntityRegistry.restore(state, { events: context.events }) }] });
  const options = () => ({ events, clock, entities,
    savegame: new SaveGame({ events, manifest: manifest() }),
    validateWish: workshop ? () => false :
      (wish, binding) => wish.operation === 'birth' && (!binding || wish.character === binding.character),
    applyWish: workshop ? () => { throw Error('Workshop has no playable world'); } : () => entities.spawn('visited'),
    snapshotRecords: () => workshop ? [] : entities.snapshot().records,
    view: () => !workshop });
  return { savegame: new SaveGame({ events, manifest: manifest() }), services: {},
    fresh() { entities = new EntityRegistry({ events }); return options(); },
    compose(restored) { entities = restored.entities; return options(); },
    entityForCharacter(character) {
      if (workshop) throw Error('Workshop does not bind characters');
      const found = entities.snapshot().records.find(row => row.kind?.characterId === character.id);
      return found?.identity ?? entities.spawn({ characterId: character.id });
    }
  };
}

/** Library seam permits an ephemeral test port, never a configurable host. */
export async function startLocalAdmin({ env = process.env, args = [], port, terminal, requestLog = line => console.log(line) } = {}) {
  const config = localOptions(env, args);
  const { openServer } = await import('./index.js');
  const { openHttpServer } = await import('./http.js');
  const world = await composition({ workshop: config.disposable });
  const server = openServer(config.filename);
  const wire = await openHttpServer(server, { world, host: config.host, port: port ?? config.port,
    allowedOrigins: config.allowedOrigins, requestLog,
    ...(config.disposable ? { terminal: { interactive: false } } : terminal ? { terminal } : {}) });
  return { server, wire, config };
}

/** Keep both handlers installed: repeated signals share a single save/close. */
export function installShutdown(wire, signals = process, log = console) {
  let stopping;
  const shutdown = () => stopping ??= Promise.resolve().then(() => wire.close()).then(
    () => log.log('Local admin stopped.'),
    error => { log.error('Local admin shutdown failed:', error.message); process.exitCode = 1; });
  signals.on('SIGINT', shutdown); signals.on('SIGTERM', shutdown);
  return shutdown;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { wire, config } = await startLocalAdmin({ args: process.argv.slice(2) });
    installShutdown(wire);
    console.log('Local admin API: http://127.0.0.1:' + wire.address.port);
    console.log(config.disposable ? 'Disposable workshop: non-interactive, no playable world.' :
      'Real local world: server/data/local-world.sqlite (persistent, fresh on first run).');
    console.log('Development only. Open the Pages /admin/ page. Ctrl+C saves and closes.');
  } catch (error) { console.error('Local admin startup failed:', error.message); process.exitCode = 1; }
}
