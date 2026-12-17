/**
 * Worker-side entry point.
 *
 *   // my-worker.ts
 *   serveTributaryWorker(async ({ name, config }) => ({
 *     db: new PGlite({ fs: new EncryptedIdbFs(name, config.key), relaxedDurability: true }),
 *     server: new TributaryServer(config.apiUrl, config.apiKey),
 *   }))
 */
import type { PGliteInterface } from '@electric-sql/pglite';
import type { Server } from '../server.js';
import type { TributaryConnection } from './connection.js';
import { TributaryHost } from './host.js';
import { TributaryWorkerNode } from './node.js';
import { idbControlStore } from './control.js';
import {
  PROTOCOL_VERSION, type ChannelLike, type ControlStoreLike, type LockManagerLike, type PortLike, type PortRequest,
} from './protocol.js';
import type { SyncTuning } from './sync.js';

export interface WorkerInit<Config = unknown> {
  name: string;
  config: Config;
}

/** What the leader needs to open the database. Data only: no application code goes into the host. */
export interface WorkerResources {
  db: PGliteInterface;
  server: Server;
  /** Pacing of background sync. */
  sync?: SyncTuning;
}

type Teardown = void | (() => void | Promise<void>);

export interface ServeOptions<Config = unknown> {
  /**
   * The application's compatibility version: a whole number, default 0.
   *
   * Bump it only in a build whose application code can no longer safely share
   * the database or the event bus with older builds still open in other tabs
   * — for example after a change to local tables that old code would corrupt,
   * or to the meaning of an event. Most deploys do not bump it. Tabs on a
   * lower number are retired as soon as one on a higher number opens.
   *
   * Never lower it: a device that has opened the database with a higher
   * number refuses any build with a lower one.
   */
  appVersion?: number;
  /**
   * Application code to run beside the host, in the worker that is currently
   * leader — the place for work that must happen once for all tabs and off
   * the UI thread, such as deriving indexes from synced data.
   *
   * It receives a TributaryConnection, exactly what a tab has, and nothing
   * else: no database handle, no access to the host. That restriction is what
   * lets the same code run on the far side of a bridge from a host that
   * cannot load it. May return a teardown function.
   */
  companion?: (connection: TributaryConnection, init: WorkerInit<Config>) => Teardown | Promise<Teardown>;
  /**
   * Delete everything `create(init)` would open, and anything else the
   * application keeps for this database name. Needed for a tab's destroy().
   *
   * It is called in whichever worker holds the leader lock, with the database
   * closed in every tab, and without `create` having run: it must not need
   * the database to be openable. It may run in a different tab from the one
   * that asked, and again after an attempt that failed. Reject if the data
   * could not be deleted — for IndexedDB, deleteIndexedDatabase() does —
   * and the deletion stays pending.
   */
  destroy?: (init: WorkerInit<Config>) => void | Promise<void>;
}

/** The pieces of the worker global scope this module uses; injectable for tests. */
export interface WorkerEnvironment {
  port: PortLike;
  locks: LockManagerLike;
  createChannel: (name: string) => ChannelLike;
  control: ControlStoreLike;
  /** Fixed node id; random when omitted. */
  nodeId?: string;
  /** Stand in for PROTOCOL_VERSION, to simulate another build in tests. */
  protocolVersion?: number;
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
    control: idbControlStore(),
  };
}

/**
 * Wait for the tab's init message, join the election for that database, and
 * serve requests. `create` runs only in the worker that becomes leader — it is
 * where the database is opened.
 */
export function serveTributaryWorker<Config = unknown>(
  create: (init: WorkerInit<Config>) => Promise<WorkerResources> | WorkerResources,
  options: ServeOptions<Config> = {},
  environment: WorkerEnvironment = globalEnvironment(),
): void {
  const appVersion = options.appVersion ?? 0;
  if (!Number.isInteger(appVersion) || appVersion < 0) {
    throw new Error('serveTributaryWorker: appVersion must be a whole number, 0 or greater');
  }
  let started = false;
  environment.port.addEventListener('message', (ev) => {
    const msg = ev.data as PortRequest;
    if (started || !msg || msg.k !== 'init') return;
    started = true;
    const init: WorkerInit<Config> = { name: msg.name, config: msg.config as Config };
    const node = new TributaryWorkerNode({
      name: init.name,
      id: environment.nodeId,
      versions: { protocol: environment.protocolVersion ?? PROTOCOL_VERSION, app: appVersion },
      port: environment.port,
      locks: environment.locks,
      createChannel: environment.createChannel,
      control: environment.control,
      destroy: options.destroy ? async () => { await options.destroy!(init); } : undefined,
      createHost: async (emit, versions) => {
        const resources = await create(init);
        const host = await TributaryHost.create({ ...resources, emit, versions });
        if (options.companion) {
          // The companion is a client like any other: if it fails, storage
          // keeps serving the tabs.
          try {
            const teardown = await options.companion(host.connect(), init);
            if (typeof teardown === 'function') host.onClose(teardown);
          } catch (e) {
            console.error('Tributary worker companion failed to start:', e);
          }
        }
        return host;
      },
    });
    void node.start();
  });
}
