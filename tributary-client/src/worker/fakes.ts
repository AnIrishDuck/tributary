/**
 * In-memory stand-ins for the browser primitives worker mode is built on
 * (Worker message ports, BroadcastChannel, Web Locks), so the full
 * tab → node → leader → host path can be exercised in Node tests. Messages
 * are structured-cloned and delivered asynchronously, as in a browser.
 */
import { RemoteTributary, connectTributaryWorker } from './remote.js';
import { serveTributaryWorker, type ServeOptions, type WorkerInit, type WorkerResources } from './serve.js';
import {
  busChannelName, type ChannelLike, type ControlRecord, type ControlStoreLike, type LockManagerLike, type PortLike,
} from './protocol.js';

type Listener = (ev: { data: any }) => void;

class Endpoint implements PortLike {
  peer: Endpoint | null = null;
  listeners: Listener[] = [];
  dead = false;
  postMessage(message: any): void {
    if (this.dead) return;
    const data = structuredClone(message);
    setTimeout(() => {
      const peer = this.peer;
      if (!peer || peer.dead) return;
      for (const fn of peer.listeners) fn({ data });
    }, 0);
  }
  addEventListener(_type: 'message', listener: Listener): void {
    this.listeners.push(listener);
  }
}

class Channel implements ChannelLike {
  listeners: Listener[] = [];
  closed = false;
  /** Set to stop hearing the other peers, as a frozen tab would. */
  deaf = false;
  constructor(private peers: Set<Channel>) {
    peers.add(this);
  }
  postMessage(message: any): void {
    if (this.closed) return;
    const data = structuredClone(message);
    setTimeout(() => {
      for (const peer of this.peers) {
        if (peer === this || peer.closed || peer.deaf) continue;
        for (const fn of peer.listeners) fn({ data });
      }
    }, 0);
  }
  addEventListener(_type: 'message', listener: Listener): void {
    this.listeners.push(listener);
  }
  close(): void {
    this.closed = true;
    this.peers.delete(this);
  }
}

interface LockRequest {
  owner: string;
  run: () => void;
  release: (() => void) | null;
}

/** A simulated tab + worker pair. */
export interface FakeTab {
  remote: RemoteTributary;
  /** Simulate the tab being closed or crashing: the worker dies without cleanup. */
  kill(): void;
  /** From now on this tab's worker receives nothing the other workers broadcast. */
  deafen(): void;
}

/**
 * A simulated browser origin: tabs spawned from the same environment share
 * locks and broadcast channels, exactly like tabs of one site.
 */
export class FakeWorkerEnvironment {
  private channels = new Map<string, Set<Channel>>();
  private locks = new Map<string, LockRequest[]>();
  private records = new Map<string, ControlRecord>();
  private nextTab = 1;

  /** The origin's control records, shared by its tabs. Tests may read and change them. */
  readonly control: ControlStoreLike = {
    read: async (name) => ({ ...(this.records.get(name) ?? { generation: 0, destroyPending: false }) }),
    update: async (name, change) => {
      const next = { ...change({ ...(this.records.get(name) ?? { generation: 0, destroyPending: false }) }) };
      this.records.set(name, next);
      return { ...next };
    },
  };

  private grantNext(name: string): void {
    const queue = this.locks.get(name);
    if (queue && queue.length > 0 && queue[0].release === null) queue[0].run();
  }

  private lockManager(owner: string): LockManagerLike {
    return {
      request: (name, callback) =>
        new Promise((resolve, reject) => {
          let queue = this.locks.get(name);
          if (!queue) this.locks.set(name, (queue = []));
          const request: LockRequest = {
            owner,
            release: null,
            run: () => {
              let released = false;
              request.release = () => {
                if (released) return;
                released = true;
                const q = this.locks.get(name)!;
                q.splice(q.indexOf(request), 1);
                setTimeout(() => this.grantNext(name), 0);
              };
              Promise.resolve()
                .then(callback)
                .then(
                  (value) => { request.release!(); resolve(value); },
                  (error) => { request.release!(); reject(error); },
                );
            },
          };
          queue.push(request);
          if (queue.length === 1) setTimeout(() => this.grantNext(name), 0);
        }),
    };
  }

  /** Release everything a dead tab held or was waiting for. */
  private dropLocks(owner: string): void {
    for (const [name, queue] of this.locks) {
      const held = queue[0]?.owner === owner && queue[0].release !== null ? queue[0] : null;
      const remaining = queue.filter((r) => r.owner !== owner);
      this.locks.set(name, remaining);
      if (held || remaining.length !== queue.length) setTimeout(() => this.grantNext(name), 0);
    }
  }

  private channel(name: string): Channel {
    let peers = this.channels.get(name);
    if (!peers) this.channels.set(name, (peers = new Set()));
    return new Channel(peers);
  }

  /**
   * Join the bus the nodes of database `dbName` talk on, as a bare peer: read
   * what they say to each other, or say something no real node would.
   */
  openBus(dbName: string): ChannelLike {
    return this.channel(busChannelName(dbName));
  }

  /** Open a new tab on the database `init.name`, running `create` in its worker. */
  spawn<Config>(
    init: WorkerInit<Config>,
    create: (init: WorkerInit<Config>) => Promise<WorkerResources> | WorkerResources,
    options: ServeOptions<Config> & {
      /** Pretend this tab runs a build with another protocol version. */
      protocolVersion?: number;
    } = {},
  ): FakeTab {
    const owner = `tab-${this.nextTab++}`;
    const tabSide = new Endpoint();
    const workerSide = new Endpoint();
    tabSide.peer = workerSide;
    workerSide.peer = tabSide;
    const opened: Channel[] = [];

    serveTributaryWorker(create, options, {
      port: workerSide,
      locks: this.lockManager(owner),
      nodeId: owner,
      control: this.control,
      protocolVersion: options.protocolVersion,
      createChannel: (name) => {
        const channel = this.channel(name);
        opened.push(channel);
        return channel;
      },
    });

    return {
      remote: connectTributaryWorker(tabSide, init),
      kill: () => {
        tabSide.dead = true;
        workerSide.dead = true;
        for (const channel of opened) channel.close();
        this.dropLocks(owner);
      },
      deafen: () => {
        for (const channel of opened) channel.deaf = true;
      },
    };
  }
}
