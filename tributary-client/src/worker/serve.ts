/**
 * Worker-side entry point.
 *
 *   // my-worker.ts
 *   serveTributaryWorker(async ({ name, config }) => ({
 *     db: new PGlite({ fs: new EncryptedIdbFs(name, config.key), relaxedDurability: true }),
 *     server: new TributaryServer(config.apiUrl, config.apiKey),
 *     setup(ctx) { ...start background work, register app RPCs... },
 *   }))
 */
import type { PGliteInterface } from '@electric-sql/pglite';
import type { Server } from '../server.js';
import { TributaryHost, type HostOptions } from './host.js';
import { TributaryWorkerNode } from './node.js';
import type { ChannelLike, LockManagerLike, PortLike, PortRequest } from './protocol.js';

export interface WorkerInit<Config = unknown> {
  name: string;
  config: Config;
}

export interface WorkerResources {
  db: PGliteInterface;
  server: Server;
  setup?: HostOptions['setup'];
}

/** The pieces of the worker global scope this module uses; injectable for tests. */
export interface WorkerEnvironment {
  port: PortLike;
  locks: LockManagerLike;
  createChannel: (name: string) => ChannelLike;
  /** Fixed node id; random when omitted. */
  nodeId?: string;
}

function globalEnvironment(): WorkerEnvironment {
  const scope = globalThis as unknown as PortLike & { navigator?: { locks?: LockManagerLike } };
  const locks = scope.navigator?.locks;
  if (!locks || typeof BroadcastChannel === 'undefined') {
    throw new Error('serveTributaryWorker requires Web Locks and BroadcastChannel');
  }
  return {
    port: scope,
    locks: { request: (name, callback) => locks.request(name, callback) },
    createChannel: (name) => new BroadcastChannel(name) as unknown as ChannelLike,
  };
}

/**
 * Wait for the tab's init message, join the election for that database, and
 * serve requests. `create` runs only in the worker that becomes leader — it is
 * where the database is opened.
 */
export function serveTributaryWorker<Config = unknown>(
  create: (init: WorkerInit<Config>) => Promise<WorkerResources> | WorkerResources,
  environment: WorkerEnvironment = globalEnvironment(),
): void {
  let started = false;
  environment.port.addEventListener('message', (ev) => {
    const msg = ev.data as PortRequest;
    if (started || !msg || msg.k !== 'init') return;
    started = true;
    const init: WorkerInit<Config> = { name: msg.name, config: msg.config as Config };
    const node = new TributaryWorkerNode({
      name: init.name,
      id: environment.nodeId,
      port: environment.port,
      locks: environment.locks,
      createChannel: environment.createChannel,
      createHost: async (emit) => {
        const resources = await create(init);
        return TributaryHost.create({ ...resources, emit });
      },
    });
    void node.start();
  });
}
