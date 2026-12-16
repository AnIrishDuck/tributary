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
 *
 * Nodes from different builds can meet after a deploy. The Web Lock remains
 * the only thing that makes leadership safe; versions only decide who is
 * allowed to ask for it. A node that learns it is behind a peer (from a
 * `hello` or `leader` message) or behind the database (from its version mark)
 * retires: it gives up leadership if it has it, never takes it again, and
 * tells its tab that an upgrade is required. See protocol.ts.
 */
import type { TributaryHost } from './host.js';
import {
  busChannelName, leaderLockName, nodeLockName, toWireError, isBehind, maxVersions, sameVersions,
  DatabaseAheadError, LeaderChangedError, PROTOCOL_VERSION, UpgradeRequiredError,
  type BusMessage, type ChannelLike, type LockManagerLike, type PortLike, type PortMessage, type PortRequest,
  type Versions,
} from './protocol.js';

export interface NodeOptions {
  /** Identifies the database; nodes with the same name coordinate. */
  name: string;
  /** Endpoint connected to this worker's own tab. */
  port: PortLike;
  locks: LockManagerLike;
  createChannel: (name: string) => ChannelLike;
  /** Open the database and build the host. Called only if this node becomes leader. */
  createHost: (
    emit: (name: string, payload: unknown, sticky: boolean, seq: number) => void,
    versions: Versions,
  ) => Promise<TributaryHost>;
  /** Unique id for this node. Defaults to a random one. */
  id?: string;
  /** This build's versions. Defaults to the current protocol and app version 0. */
  versions?: Versions;
}

function randomId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** A bus message with its version fields stripped: what a node writes before stamping. */
type Unstamped =
  | { k: 'hello'; from: string }
  | { k: 'leader'; id: string }
  | { k: 'req'; from: string; to: string; id: number; method: string; args: unknown[] }
  | { k: 'res'; to: string; id: number; ok: true; value: unknown }
  | { k: 'res'; to: string; id: number; ok: false; error: ReturnType<typeof toWireError> }
  | { k: 'event'; from: string; name: string; payload: unknown; sticky: boolean; seq: number };

export class TributaryWorkerNode {
  readonly id: string;
  readonly versions: Versions;
  private opts: NodeOptions;
  private bus: ChannelLike;
  private isLeader = false;
  /** The leader this node relays to. Only ever one whose versions equal ours. */
  private leaderId: string | null = null;
  private host: Promise<TributaryHost> | null = null;
  /** Requests received from our tab while there was no leader we could use. */
  private waiting: Array<Extract<PortRequest, { k: 'req' }>> = [];
  /** Requests relayed to the leader and not yet answered. */
  private inFlight = new Set<number>();
  /** Our own tab's requests being executed by our host (leader only). */
  private executing = new Set<number>();
  private watched = new Set<string>();
  private releaseLiveness: (() => void) | null = null;
  private releaseLeader: (() => void) | null = null;
  /** Set once this node has retired: the versions its tab needs to reach. */
  private retiredFor: Versions | null = null;
  private closed = false;

  constructor(options: NodeOptions) {
    this.opts = options;
    this.id = options.id ?? randomId();
    this.versions = options.versions ?? { protocol: PROTOCOL_VERSION, app: 0 };
    this.bus = options.createChannel(busChannelName(options.name));
  }

  async start(): Promise<void> {
    this.opts.port.addEventListener('message', (ev) => this.onPort(ev.data as PortRequest));
    this.bus.addEventListener('message', (ev) => this.onBus(ev.data));

    // Liveness lock first: the leader watches it to learn when we disappear,
    // so it must be held before the leader can hear about us. It is kept
    // until this node closes, retired or not.
    await new Promise<void>((acquired) => {
      void this.opts.locks.request(nodeLockName(this.opts.name, this.id), () => {
        if (this.closed) return Promise.resolve();
        acquired();
        return new Promise<void>((release) => (this.releaseLiveness = release));
      });
    });
    this.post({ k: 'hello', from: this.id });
    // Resolves only if and when the lock is granted, which may be never.
    void this.opts.locks.request(leaderLockName(this.opts.name), () => {
      // A closed or retired node must not lead: hand the lock straight on
      // without opening the database.
      if (this.closed || this.retiredFor) return Promise.resolve();
      return new Promise<void>((release) => {
        this.releaseLeader = release;
        this.becomeLeader();
      });
    });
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
    this.releaseLeader?.();
    this.releaseLiveness?.();
    this.opts.port.postMessage({ k: 'closed' } satisfies PortMessage);
  }

  private toTab(message: PortMessage): void {
    this.opts.port.postMessage(message);
  }

  /** Every bus message leaves through here, stamped with our versions. */
  private post(message: Unstamped): void {
    if (this.closed) return;
    const v = this.versions.protocol;
    const stamped = message.k === 'hello' || message.k === 'leader'
      ? { ...message, v, app: this.versions.app }
      : { ...message, v };
    this.bus.postMessage(stamped satisfies BusMessage);
  }

  /** Say who we are, so that a peer that is behind us finds out. */
  private announce(): void {
    if (this.isLeader) this.post({ k: 'leader', id: this.id });
    else this.post({ k: 'hello', from: this.id });
  }

  private becomeLeader(): void {
    this.isLeader = true;
    this.leaderId = this.id;
    this.failInFlight();
    const host = this.opts.createHost((name, payload, sticky, seq) => {
      if (this.closed || !this.isLeader) return;
      this.toTab({ k: 'event', name, payload, sticky, seq });
      this.post({ k: 'event', from: this.id, name, payload, sticky, seq });
    }, this.versions);
    this.host = host;
    host.catch((e) => {
      // Newer code has opened this database: we are behind it, even though no
      // newer node was around to say so. The host already closed it untouched.
      // Any other failure to open is reported on every request instead, and
      // must not become an unhandled rejection in the meantime.
      if (e instanceof DatabaseAheadError && this.host === host) {
        this.retire(maxVersions(this.versions, e.mark), { executed: false });
      }
    });
    this.post({ k: 'leader', id: this.id });
    this.toTab({ k: 'leader', id: this.id, self: true });
    this.flushWaiting();
  }

  /**
   * Stop taking part: newer code is using, or has used, the database.
   *
   * @param required the versions this tab must reach.
   * @param executed false when our own tab's pending requests are known not
   *   to have run (the database was never opened).
   */
  private retire(required: Versions, { executed }: { executed: boolean } = { executed: true }): void {
    if (this.retiredFor || this.closed) return;
    this.retiredFor = required;

    // What was already with a leader may or may not have happened.
    this.failInFlight();
    const pending = toWireError(executed ? new LeaderChangedError() : new UpgradeRequiredError());
    for (const id of this.executing) this.toTab({ k: 'res', id, ok: false, error: pending });
    this.executing.clear();
    // What never left this node certainly did not.
    const never = toWireError(new UpgradeRequiredError());
    for (const req of this.waiting) this.toTab({ k: 'res', id: req.id, ok: false, error: never });
    this.waiting = [];

    this.toTab({ k: 'upgrade', protocol: required.protocol, app: required.app });

    const wasLeader = this.isLeader;
    this.isLeader = false;
    this.leaderId = null;
    if (wasLeader) {
      // Step down: close the host the usual way — waiting for it first if the
      // database is still opening — and only then let go of the lock, so the
      // next leader never opens a database we still have open.
      const host = this.host;
      this.host = null;
      const release = this.releaseLeader;
      this.releaseLeader = null;
      void (async () => {
        try {
          if (host) await (await host).close();
        } catch {
          // It never opened, or was already closed by the version check.
        }
        release?.();
      })();
    }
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
    const pending = this.host;
    if (!pending) throw this.retiredFor ? new UpgradeRequiredError() : new Error('Tributary worker is closed');
    let host: TributaryHost;
    try {
      host = await pending;
    } catch (e) {
      throw e instanceof DatabaseAheadError ? new UpgradeRequiredError() : e;
    }
    return host.handle(clientId, method, args);
  }

  private dispatch(req: Extract<PortRequest, { k: 'req' }>): void {
    if (this.retiredFor) {
      this.toTab({ k: 'res', id: req.id, ok: false, error: toWireError(new UpgradeRequiredError()) });
    } else if (this.isLeader) {
      this.executing.add(req.id);
      // If we retire meanwhile the tab has already been answered.
      this.execute(this.id, req.method, req.args).then(
        (value) => { if (this.executing.delete(req.id)) this.toTab({ k: 'res', id: req.id, ok: true, value }); },
        (e) => { if (this.executing.delete(req.id)) this.toTab({ k: 'res', id: req.id, ok: false, error: toWireError(e) }); },
      );
    } else if (this.leaderId) {
      this.inFlight.add(req.id);
      this.post({ k: 'req', from: this.id, to: this.leaderId, id: req.id, method: req.method, args: req.args });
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

  private onBus(raw: unknown): void {
    if (this.closed) return;
    if (!raw || typeof raw !== 'object') {
      console.warn('Tributary worker: ignoring a malformed bus message');
      return;
    }
    const envelope = raw as { k?: unknown; v?: unknown; app?: unknown };
    // A message with no version predates versioning: older than everything.
    const v = typeof envelope.v === 'number' ? envelope.v : 0;
    const versioned = envelope.k === 'hello' || envelope.k === 'leader';
    const peer: Versions = {
      protocol: v,
      // Only `hello` and `leader` say anything about the application.
      app: versioned && typeof envelope.app === 'number' ? envelope.app : versioned ? 0 : this.versions.app,
    };

    if (v > this.versions.protocol) {
      // From the future. Its version fields are all we may read, and they are
      // enough: someone newer is here.
      this.retire(maxVersions(this.versions, peer));
      return;
    }
    if (versioned && isBehind(this.versions, peer)) {
      this.retire(maxVersions(this.versions, peer));
      return;
    }
    if (this.retiredFor) {
      // Retired nodes take no further part, except to turn away a request
      // from a follower that still believes we lead (it is as old as we are).
      if (envelope.k === 'req' && (raw as { to?: unknown }).to === this.id) {
        const req = raw as Extract<BusMessage, { k: 'req' }>;
        this.post({ k: 'res', to: req.from, id: req.id, ok: false, error: toWireError(new UpgradeRequiredError()) });
      }
      return;
    }
    if (v < this.versions.protocol && !versioned) {
      // An older node is still talking. We cannot rely on reading its
      // messages; make sure it knows about us so that it retires.
      this.announce();
      return;
    }

    const msg = raw as BusMessage;
    switch (msg.k) {
      case 'hello':
        // If the newcomer is behind us, this reply is how it finds out.
        if (this.isLeader) {
          this.watch(msg.from);
          this.post({ k: 'leader', id: this.id });
        }
        break;
      case 'leader':
        if (this.isLeader) break;
        if (!sameVersions(this.versions, peer)) {
          // An older leader. Do not use it: hold our tab's requests until a
          // leader of our own version appears, and make sure it has heard of
          // us so that it steps down.
          if (this.leaderId === msg.id) {
            this.leaderId = null;
            this.failInFlight();
          }
          this.post({ k: 'hello', from: this.id });
          break;
        }
        if (msg.id === this.leaderId) break;
        this.leaderId = msg.id;
        this.failInFlight();
        this.toTab({ k: 'leader', id: msg.id, self: false });
        this.flushWaiting();
        break;
      case 'req':
        if (msg.to !== this.id) break;
        if (!this.isLeader) {
          // Sent to a leader that has since stepped down. Say so rather than
          // leave the caller waiting.
          this.post({ k: 'res', to: msg.from, id: msg.id, ok: false, error: toWireError(new LeaderChangedError()) });
          break;
        }
        this.watch(msg.from);
        this.execute(msg.from, msg.method, msg.args).then(
          (value) => this.post({ k: 'res', to: msg.from, id: msg.id, ok: true, value }),
          (e) => this.post({ k: 'res', to: msg.from, id: msg.id, ok: false, error: toWireError(e) }),
        );
        break;
      case 'res':
        // Addressed to someone else, or to a request we already gave up on.
        if (msg.to !== this.id || !this.inFlight.delete(msg.id)) break;
        this.toTab(msg.ok
          ? { k: 'res', id: msg.id, ok: true, value: msg.value }
          : { k: 'res', id: msg.id, ok: false, error: msg.error });
        break;
      case 'event':
        // Only from the leader we follow. Sequence numbers restart with each
        // leader, so a straggler from the previous one would otherwise make
        // the tab discard the new leader's events as stale.
        if (this.isLeader || msg.from !== this.leaderId) break;
        this.toTab({ k: 'event', name: msg.name, payload: msg.payload, sticky: msg.sticky, seq: msg.seq });
        break;
      default:
        console.warn(`Tributary worker: unknown bus message kind "${String((msg as { k?: unknown }).k)}" at our own protocol version`);
    }
  }
}
