/**
 * TributaryWorkerNode — runs inside every tab's worker and decides who owns
 * the database.
 *
 * Exactly one node at a time holds the leader lock. The leader creates the
 * TributaryHost (opening the database) and serves every tab; the others relay
 * their tab's requests to it. When the leader's tab closes the lock is
 * released by the browser, another node acquires it, opens the database and
 * takes over. Calls that were in flight across a hand-over are rejected with
 * LeaderChangedError; calls made afterwards go to the new leader.
 */
import type { TributaryHost } from './host.js';
import {
  busChannelName, leaderLockName, nodeLockName, toWireError, LeaderChangedError,
  type BusMessage, type ChannelLike, type LockManagerLike, type PortLike, type PortMessage, type PortRequest,
} from './protocol.js';

export interface NodeOptions {
  /** Identifies the database; nodes with the same name coordinate. */
  name: string;
  /** Endpoint connected to this worker's own tab. */
  port: PortLike;
  locks: LockManagerLike;
  createChannel: (name: string) => ChannelLike;
  /** Open the database and build the host. Called only if this node becomes leader. */
  createHost: (emit: (name: string, payload: unknown, sticky: boolean, seq: number) => void) => Promise<TributaryHost>;
  /** Unique id for this node. Defaults to a random one. */
  id?: string;
}

function randomId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export class TributaryWorkerNode {
  readonly id: string;
  private opts: NodeOptions;
  private bus: ChannelLike;
  private isLeader = false;
  private leaderId: string | null = null;
  private host: Promise<TributaryHost> | null = null;
  /** Requests received from our tab before any leader was known. */
  private waiting: Array<Extract<PortRequest, { k: 'req' }>> = [];
  /** Requests relayed to the leader and not yet answered. */
  private inFlight = new Set<number>();
  private watched = new Set<string>();
  private release: Array<() => void> = [];
  private closed = false;

  constructor(options: NodeOptions) {
    this.opts = options;
    this.id = options.id ?? randomId();
    this.bus = options.createChannel(busChannelName(options.name));
  }

  /** Hold a lock until this node closes (or its worker is killed). Resolves once held. */
  private hold(lockName: string, onAcquired?: () => void): Promise<void> {
    return new Promise<void>((acquired) => {
      void this.opts.locks.request(lockName, () => {
        if (this.closed) return Promise.resolve();
        onAcquired?.();
        acquired();
        return new Promise<void>((release) => this.release.push(release));
      });
    });
  }

  async start(): Promise<void> {
    this.opts.port.addEventListener('message', (ev) => this.onPort(ev.data as PortRequest));
    this.bus.addEventListener('message', (ev) => this.onBus(ev.data as BusMessage));

    // Liveness lock first: the leader watches it to learn when we disappear,
    // so it must be held before the leader can hear about us.
    await this.hold(nodeLockName(this.opts.name, this.id));
    this.bus.postMessage({ k: 'hello', from: this.id } satisfies BusMessage);
    // Not awaited: this resolves only if and when we become leader.
    void this.hold(leaderLockName(this.opts.name), () => this.becomeLeader());
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const host = this.host;
    this.host = null;
    if (host) {
      try {
        await (await host).close();
      } catch {
        // Host never came up; nothing to close.
      }
    }
    this.bus.close();
    for (const release of this.release) release();
    this.opts.port.postMessage({ k: 'closed' } satisfies PortMessage);
  }

  private toTab(message: PortMessage): void {
    this.opts.port.postMessage(message);
  }

  private becomeLeader(): void {
    this.isLeader = true;
    this.leaderId = this.id;
    this.failInFlight();
    this.host = this.opts.createHost((name, payload, sticky, seq) => {
      if (this.closed) return;
      this.toTab({ k: 'event', name, payload, sticky, seq });
      this.bus.postMessage({ k: 'event', name, payload, sticky, seq } satisfies BusMessage);
    });
    // If the database cannot be opened every request reports why; avoid an
    // unhandled rejection in the meantime.
    this.host.catch(() => {});
    this.bus.postMessage({ k: 'leader', id: this.id } satisfies BusMessage);
    this.toTab({ k: 'leader', id: this.id, self: true });
    this.flushWaiting();
  }

  private failInFlight(): void {
    const error = toWireError(new LeaderChangedError());
    for (const id of this.inFlight) this.toTab({ k: 'res', id, ok: false, error });
    this.inFlight.clear();
  }

  private flushWaiting(): void {
    const waiting = this.waiting;
    this.waiting = [];
    for (const req of waiting) this.dispatch(req);
  }

  private async execute(clientId: string, method: string, args: unknown[]): Promise<unknown> {
    if (!this.host) throw new Error('Tributary worker is closed');
    return (await this.host).handle(clientId, method, args);
  }

  private dispatch(req: Extract<PortRequest, { k: 'req' }>): void {
    if (this.isLeader) {
      this.execute(this.id, req.method, req.args).then(
        (value) => this.toTab({ k: 'res', id: req.id, ok: true, value }),
        (e) => this.toTab({ k: 'res', id: req.id, ok: false, error: toWireError(e) }),
      );
    } else if (this.leaderId) {
      this.inFlight.add(req.id);
      this.bus.postMessage({
        k: 'req', from: this.id, to: this.leaderId, id: req.id, method: req.method, args: req.args,
      } satisfies BusMessage);
    } else {
      this.waiting.push(req);
    }
  }

  private onPort(msg: PortRequest): void {
    if (this.closed || !msg || typeof msg !== 'object') return;
    if (msg.k === 'req') this.dispatch(msg);
    else if (msg.k === 'close') void this.close();
  }

  /** Leader only: learn when a follower's tab goes away so its transactions can be rolled back. */
  private watch(nodeId: string): void {
    if (nodeId === this.id || this.watched.has(nodeId)) return;
    this.watched.add(nodeId);
    void this.opts.locks.request(nodeLockName(this.opts.name, nodeId), async () => {
      this.watched.delete(nodeId);
      if (this.closed || !this.host) return;
      try {
        (await this.host).dropClient(nodeId);
      } catch {
        // Host failed to start; there is nothing to clean up.
      }
    });
  }

  private onBus(msg: BusMessage): void {
    if (this.closed) return;
    switch (msg.k) {
      case 'hello':
        if (this.isLeader) {
          this.watch(msg.from);
          this.bus.postMessage({ k: 'leader', id: this.id } satisfies BusMessage);
        }
        break;
      case 'leader':
        if (this.isLeader || msg.id === this.leaderId) break;
        this.leaderId = msg.id;
        this.failInFlight();
        this.toTab({ k: 'leader', id: msg.id, self: false });
        this.flushWaiting();
        break;
      case 'req':
        if (!this.isLeader || msg.to !== this.id) break;
        this.watch(msg.from);
        this.execute(msg.from, msg.method, msg.args).then(
          (value) => this.bus.postMessage({ k: 'res', to: msg.from, id: msg.id, ok: true, value } satisfies BusMessage),
          (e) => this.bus.postMessage({ k: 'res', to: msg.from, id: msg.id, ok: false, error: toWireError(e) } satisfies BusMessage),
        );
        break;
      case 'res':
        if (msg.to !== this.id || !this.inFlight.delete(msg.id)) break;
        this.toTab(msg.ok
          ? { k: 'res', id: msg.id, ok: true, value: msg.value }
          : { k: 'res', id: msg.id, ok: false, error: msg.error });
        break;
      case 'event':
        if (!this.isLeader) this.toTab({ k: 'event', name: msg.name, payload: msg.payload, sticky: msg.sticky, seq: msg.seq });
        break;
    }
  }
}
