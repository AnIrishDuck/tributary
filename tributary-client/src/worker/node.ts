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
 *
 * A session can also be ended for every tab at once (shutdownAll(), destroy()
 * on the tab side). That raises the database's generation in its control
 * record; every node of an earlier generation shuts down, and checks the
 * record whenever it is granted the leader lock, so it cannot open the
 * database again even if it never hears about it. See "Generations" in
 * protocol.ts.
 */
import type { TributaryHost } from './host.js';
import {
  busChannelName, leaderLockName, nodeLockName, toWireError, isBehind, maxVersions, sameVersions,
  DatabaseAheadError, LeaderChangedError, PROTOCOL_VERSION, ShutdownError, ShutdownIncompleteError, UpgradeRequiredError,
  type BusMessage, type ChannelLike, type CloseReason, type ControlRecord, type ControlStoreLike, type LockManagerLike,
  type PortLike, type PortMessage, type PortRequest, type Versions,
} from './protocol.js';

/** How long shutdownAll() and destroy() wait for the leader lock unless told otherwise. */
const DEFAULT_END_TIMEOUT_MS = 10_000;

/** What a node found when it looked at the control record under the leader lock. */
type Settled = { record: ControlRecord; error?: undefined } | { record: null; error: unknown };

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
  /** Where the database's control record is kept. */
  control: ControlStoreLike;
  /**
   * Delete the local data. Called only under the leader lock, with the
   * database closed. Without it destroy() is refused.
   */
  destroy?: () => Promise<void>;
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
  /** The generation this node belongs to: what the control record said when it started. */
  private gen = 0;
  /** Set while our own tab's shutdownAll() or destroy() is being carried out. */
  private ending: { id: number; destroy: boolean; timer: ReturnType<typeof setTimeout> } | null = null;
  /** A look at the control record that is under way. */
  private checking: Promise<void> | null = null;
  /** Our database being closed outside shutDown(); the leader lock is kept until it settles. */
  private hostClosing: Promise<void> | null = null;
  /** Why this node stopped, once it has. */
  private closedFor: CloseReason | null = null;
  /** Why this node could not start; every request is answered with it. */
  private startError: unknown = null;
  private closed = false;

  constructor(options: NodeOptions) {
    this.opts = options;
    this.id = options.id ?? randomId();
    this.versions = options.versions ?? { protocol: PROTOCOL_VERSION, app: 0 };
    this.bus = options.createChannel(busChannelName(options.name));
  }

  async start(): Promise<void> {
    this.opts.port.addEventListener('message', (ev) => this.onPort(ev.data as PortRequest));
    try {
      this.gen = (await this.opts.control.read(this.opts.name)).generation;
    } catch (e) {
      // Without the control record we cannot know whether the database may be
      // opened at all.
      console.error('Tributary worker: could not read the control record:', e);
      this.startError = e;
      this.flushWaiting();
      return;
    }
    if (this.closed || this.ending) return;
    // Only now: a message is compared with our generation. Anything said
    // before this point is caught by the check under the leader lock.
    this.bus.addEventListener('message', (ev) => this.onBus(ev.data));

    // Liveness lock first: the leader watches it to learn when we disappear,
    // so it must be held before the leader can hear about us. It is kept
    // until this node closes, retired or not.
    await new Promise<void>((acquired) => {
      void this.opts.locks.request(nodeLockName(this.opts.name, this.id), () => {
        acquired();
        if (this.closed) return Promise.resolve();
        return new Promise<void>((release) => (this.releaseLiveness = release));
      });
    });
    if (this.closed) return;
    this.post({ k: 'hello', from: this.id });
    this.requestLeaderLock();
  }

  /** Queue for the leader lock. Resolves only if and when it is granted, which may be never. */
  private requestLeaderLock(): void {
    void this.opts.locks.request(leaderLockName(this.opts.name), () => {
      // A closed or retired node must not lead: hand the lock straight on
      // without opening the database. (A retired node that is ending a
      // session still needs the lock, to know the database is closed.)
      if (this.closed || (this.retiredFor && !this.ending)) return Promise.resolve();
      return new Promise<void>((release) => void this.onLeaderLock(release));
    });
  }

  /**
   * We hold the leader lock, so no node has the database open. Before using
   * it, bring it in line with the control record.
   */
  private async onLeaderLock(release: () => void): Promise<void> {
    // Recorded at once, so that shutting down meanwhile lets go of the lock.
    this.releaseLeader = release;
    const settled = await this.settle();
    if (this.closed) {
      release();
    } else if (this.ending) {
      await this.finishEnd(settled);
    } else if (this.retiredFor) {
      this.releaseLeader = null;
      release();
    } else if (!settled.record) {
      // The data is meant to be gone and is not. Opening it would undo the
      // request; leave it for the next node to try.
      console.error('Tributary worker: a pending deletion of the local data failed:', settled.error);
      await this.shutDown('destroy-failed');
    } else if (settled.record.generation !== this.gen) {
      await this.shutDown('shutdown');
    } else {
      this.becomeLeader();
    }
  }

  /**
   * Under the leader lock: carry out a deletion that is pending, whoever asked
   * for it and whatever our generation, and report the control record.
   */
  private async settle(): Promise<Settled> {
    const { control, name, destroy } = this.opts;
    try {
      const record = await control.read(name);
      if (!record.destroyPending) return { record };
      if (!destroy) throw new Error('this worker was not given a destroy option');
      await destroy();
      return { record: await control.update(name, (current) => ({ ...current, destroyPending: false })) };
    } catch (e) {
      // Not knowing is treated like not deleted: the database stays closed.
      return { record: null, error: e };
    }
  }

  close(): Promise<void> {
    return this.shutDown('closed');
  }

  /**
   * Stop for good: close the database if we have it, let go of both locks and
   * tell our tab why. For any reason but our own tab's request, whatever the
   * tab is waiting for is failed first.
   */
  private async shutDown(reason: CloseReason): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.closedFor = reason;
    if (this.ending) clearTimeout(this.ending.timer);
    this.ending = null;
    if (reason !== 'closed') {
      const error = toWireError(new ShutdownError(reason));
      const ids = [...this.inFlight, ...this.executing, ...this.waiting.map((req) => req.id)];
      for (const id of ids) this.toTab({ k: 'res', id, ok: false, error });
    }
    this.inFlight.clear();
    this.executing.clear();
    this.waiting = [];
    this.isLeader = false;
    this.leaderId = null;
    const host = this.host;
    this.host = null;
    if (host) {
      try {
        await (await host).close();
      } catch {
        // Host never came up; nothing to close.
      }
    }
    // Never let go of the lock with the database still closing.
    await this.hostClosing;
    this.bus.close();
    this.releaseLeader?.();
    this.releaseLiveness?.();
    this.toTab({ k: 'closed', reason });
  }

  /**
   * Our own tab asked to end the session for every tab on this database:
   * raise the generation, tell the others, and answer once we have held the
   * leader lock — the proof that nobody has the database open — and, for a
   * destroy, deleted the data while holding it.
   */
  private async end(msg: Extract<PortRequest, { k: 'end' }>): Promise<void> {
    const answer = (e: unknown) => this.toTab({ k: 'res', id: msg.id, ok: false, error: toWireError(e) });
    if (this.closed || this.ending) {
      // Most likely another tab ended the session a moment before ours asked.
      const peer = this.closedFor && this.closedFor !== 'closed' ? this.closedFor : null;
      return answer(peer ? new ShutdownError(peer) : new Error('Tributary worker is closed'));
    }
    // The tab side closes its connection as it asks, so a refusal closes ours.
    const refuse = (e: unknown) => {
      answer(e);
      return this.shutDown('closed');
    };
    if (this.startError) return refuse(this.startError);
    if (msg.destroy && !this.opts.destroy) {
      return refuse(new Error('destroy() needs the worker to be served with a destroy option'));
    }
    // An older build may not know where a newer one keeps its data.
    if (msg.destroy && this.retiredFor) return refuse(new UpgradeRequiredError());

    const timer = setTimeout(() => void this.finishEnd('timeout'), msg.timeoutMs ?? DEFAULT_END_TIMEOUT_MS);
    this.ending = { id: msg.id, destroy: msg.destroy, timer };
    // The tab side has already failed whatever it was waiting for.
    this.inFlight.clear();
    this.executing.clear();
    this.waiting = [];

    let record: ControlRecord;
    try {
      record = await this.opts.control.update(this.opts.name, (current) => ({
        generation: current.generation + 1,
        destroyPending: current.destroyPending || msg.destroy,
      }));
    } catch (e) {
      // Nothing was changed for anyone else, but this connection is over.
      return refuse(e);
    }
    if (this.closed) return;
    this.bus.postMessage({ k: 'shutdown', v: this.versions.protocol, gen: record.generation } satisfies BusMessage);

    if (this.isLeader) {
      // We already hold the lock: close the database, then settle as any
      // node does on being granted it.
      this.isLeader = false;
      this.leaderId = null;
      const host = this.host;
      this.host = null;
      this.hostClosing = (async () => {
        try {
          if (host) await (await host).close();
        } catch {
          // It never opened.
        }
      })();
      await this.hostClosing;
      await this.finishEnd(await this.settle());
    } else {
      // A request of our own, behind every node already waiting. Each of
      // those is stale by now and passes the lock on without opening.
      this.requestLeaderLock();
    }
  }

  private async finishEnd(outcome: Settled | 'timeout'): Promise<void> {
    const ending = this.ending;
    if (!ending || this.closed) return;
    let error: Error | null = null;
    if (outcome === 'timeout') {
      error = new ShutdownIncompleteError('timeout');
    } else if (ending.destroy && !outcome.record) {
      const cause = outcome.error;
      error = new ShutdownIncompleteError('destroy-failed', cause instanceof Error ? cause.message : String(cause));
    }
    this.toTab(error
      ? { k: 'res', id: ending.id, ok: false, error: toWireError(error) }
      : { k: 'res', id: ending.id, ok: true, value: null });
    await this.shutDown('closed');
  }

  /**
   * Something suggests our generation may be over. The control record
   * decides: if it has moved on, stop; if not, whoever disagreed is the stale
   * one, so make sure it hears from us.
   */
  private recheck(): void {
    if (this.checking || this.closed || this.ending) return;
    this.checking = (async () => {
      try {
        const record = await this.opts.control.read(this.opts.name);
        if (record.generation !== this.gen) await this.shutDown('shutdown');
        else this.announce();
      } catch (e) {
        console.error('Tributary worker: could not read the control record:', e);
      } finally {
        this.checking = null;
      }
    })();
  }

  private toTab(message: PortMessage): void {
    this.opts.port.postMessage(message);
  }

  /** Every bus message leaves through here, stamped with our versions. */
  private post(message: Unstamped): void {
    if (this.closed) return;
    const v = this.versions.protocol;
    const gen = this.gen;
    const stamped = message.k === 'hello' || message.k === 'leader'
      ? { ...message, v, gen, app: this.versions.app }
      : { ...message, v, gen };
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
    if (this.startError || this.ending) {
      const error = toWireError(this.startError ?? new Error('Tributary worker is closed'));
      this.toTab({ k: 'res', id: req.id, ok: false, error });
    } else if (this.retiredFor) {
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
    else if (msg.k === 'end') void this.end(msg);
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
    // A node ending a session has said its last word and waits only for the lock.
    if (this.closed || this.ending) return;
    if (!raw || typeof raw !== 'object') {
      console.warn('Tributary worker: ignoring a malformed bus message');
      return;
    }
    const envelope = raw as { k?: unknown; v?: unknown; app?: unknown; gen?: unknown };
    if (envelope.k === 'shutdown') {
      // Frozen: obeyed whatever the sender's version, and by retired nodes.
      this.recheck();
      return;
    }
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

    if (v === this.versions.protocol && typeof envelope.gen === 'number' && envelope.gen !== this.gen) {
      // One of us is stale. Nothing from another generation is acted on.
      this.recheck();
      return;
    }

    const msg = raw as Exclude<BusMessage, { k: 'shutdown' }>;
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
