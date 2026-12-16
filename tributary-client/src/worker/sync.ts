/**
 * SyncScheduler — the host's background sync.
 *
 * Keeps every stream the client tracks up to date by fetching and replaying a
 * small batch at a time, and reports positions as events. It knows nothing
 * about what the application does with the data: anything derived from a
 * stream (indexes, caches) is the application's job, driven by the
 * `sync.progress` event.
 */
import type { TributaryClient } from '../tributaryClient.js';
import {
  SYNC_PROGRESS_EVENT, SYNC_STATUS_EVENT,
  type StreamSyncState, type SyncAttachState, type SyncProgress, type SyncState,
} from './protocol.js';

/** Pacing of background sync. All delays are milliseconds. */
export interface SyncTuning {
  /** Blobs replayed per stream per pass. Default 10. */
  batchSize?: number;
  /** Delay between passes while any stream is behind. Default 10. */
  activeDelay?: number;
  /** Delay between passes once every stream is complete. Default 15 000. */
  idleDelay?: number;
  /** Delay between passes while every attached client is hidden. Default 30 000. */
  hiddenDelay?: number;
  /** Delay after a pass that failed outright. Default 5 000. */
  errorDelay?: number;
}

export interface SyncSchedulerOptions extends SyncTuning {
  client: TributaryClient;
  emit: (name: string, payload: unknown, options?: { sticky?: boolean }) => void;
}

interface Attached extends SyncAttachState {
  /** Orders clients by when they last described themselves. */
  touched: number;
}

export class SyncScheduler {
  private client: TributaryClient;
  private emit: SyncSchedulerOptions['emit'];
  private tuning: Required<SyncTuning>;
  private clients = new Map<string, Attached>();
  private clock = 0;
  private streams: Record<string, StreamSyncState> = {};
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private running = false;
  private pendingWake = false;
  private hasRunOnce = false;
  private roundRobin = 0;
  private closed = false;

  constructor(options: SyncSchedulerOptions) {
    this.client = options.client;
    this.emit = options.emit;
    this.tuning = {
      batchSize: options.batchSize ?? 10,
      activeDelay: options.activeDelay ?? 10,
      idleDelay: options.idleDelay ?? 15_000,
      hiddenDelay: options.hiddenDelay ?? 30_000,
      errorDelay: options.errorDelay ?? 5_000,
    };
  }

  attach(clientId: string, state: SyncAttachState): void {
    if (this.closed) return;
    const wasHidden = this.allHidden();
    const previousFocus = this.focus();
    this.clients.set(clientId, {
      appId: state.appId,
      hidden: !!state.hidden,
      focus: state.focus ?? null,
      touched: ++this.clock,
    });
    if (!this.started) {
      this.started = true;
      this.schedule(0);
    } else if ((wasHidden && !this.allHidden()) || previousFocus !== this.focus()) {
      // Someone is looking again, or looking at something else: do not make
      // them wait out a long delay.
      this.wake();
    }
  }

  detach(clientId: string): void {
    if (!this.clients.delete(clientId)) return;
    if (this.clients.size === 0) this.pause();
  }

  wake(): void {
    if (this.closed || !this.started) return;
    if (this.running) this.pendingWake = true;
    else this.schedule(0);
  }

  close(): void {
    this.closed = true;
    this.pause();
  }

  private pause(): void {
    this.started = false;
    this.pendingWake = false;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(delay: number): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.pass();
    }, delay);
  }

  private allHidden(): boolean {
    return this.clients.size > 0 && [...this.clients.values()].every((c) => c.hidden);
  }

  /** The visible client that described itself most recently decides. */
  private latestVisible(): Attached | null {
    let best: Attached | null = null;
    for (const c of this.clients.values()) {
      if (c.hidden) continue;
      if (!best || c.touched > best.touched) best = c;
    }
    return best;
  }

  private focus(): string | null {
    return this.latestVisible()?.focus ?? null;
  }

  private appId(): string | null {
    const visible = this.latestVisible();
    if (visible) return visible.appId;
    let best: Attached | null = null;
    for (const c of this.clients.values()) if (!best || c.touched > best.touched) best = c;
    return best?.appId ?? null;
  }

  private publishStatus(): void {
    const state: SyncState = { streams: { ...this.streams } };
    this.emit(SYNC_STATUS_EVENT, state, { sticky: true });
  }

  private async pass(): Promise<void> {
    if (this.closed || !this.started || this.running) return;
    // The first pass always runs, so a client that starts hidden still gets data.
    if (this.hasRunOnce && this.allHidden()) {
      this.schedule(this.tuning.hiddenDelay);
      return;
    }
    this.running = true;
    this.pendingWake = false;
    let delay: number;
    try {
      const ids = await this.client.list();
      for (const id of Object.keys(this.streams)) {
        if (!ids.includes(id)) delete this.streams[id];
      }
      const appId = this.appId();
      if (appId && ids.length > 0) {
        // The focused stream goes first and is checked on every pass. The rest
        // take turns, one per pass, once the focused stream has caught up —
        // focus is a priority, not an exclusion, or the others would never be
        // visited and the scheduler could never go idle.
        const focus = this.focus();
        const focused = focus && ids.includes(focus) ? focus : null;
        if (focused) await this.syncStream(appId, focused);
        if (!focused || this.streams[focused]?.complete) {
          const others = ids.filter((id) => id !== focused);
          if (others.length > 0) {
            const index = this.roundRobin % others.length;
            this.roundRobin = (index + 1) % others.length;
            if (!this.closed && this.started) await this.syncStream(appId, others[index]);
          }
        }
      }
      this.hasRunOnce = true;

      // Streams not visited yet count as behind, so start-up covers them quickly.
      const allComplete = ids.every((id) => this.streams[id]?.complete);
      delay = this.allHidden()
        ? this.tuning.hiddenDelay
        : allComplete ? this.tuning.idleDelay : this.tuning.activeDelay;
    } catch {
      delay = this.allHidden() ? this.tuning.hiddenDelay : this.tuning.errorDelay;
    }
    this.running = false;
    if (this.closed || !this.started) return;
    if (this.pendingWake) {
      this.pendingWake = false;
      this.schedule(0);
    } else {
      this.schedule(delay);
    }
  }

  private async syncStream(appId: string, streamId: string): Promise<void> {
    const previous = this.streams[streamId];
    let next: StreamSyncState;
    try {
      const stream = await this.client.get(appId, streamId);
      if (!stream) return;
      const status = await stream.sync(this.tuning.batchSize);
      const complete = status.complete();
      next = {
        currentIndex: status.currentIndex,
        finalIndex: status.finalIndex,
        complete,
        hasError: !!status.error,
        lastSyncedAt: complete ? Date.now() : previous?.lastSyncedAt ?? null,
      };
    } catch {
      next = {
        currentIndex: previous?.currentIndex ?? 0,
        finalIndex: previous?.finalIndex ?? 0,
        complete: false,
        hasError: true,
        lastSyncedAt: previous?.lastSyncedAt ?? null,
      };
    }
    if (this.closed) return;
    this.streams[streamId] = next;
    const moved = !previous
      || previous.currentIndex !== next.currentIndex
      || previous.finalIndex !== next.finalIndex;
    const changed = moved || previous.complete !== next.complete || previous.hasError !== next.hasError;
    if (changed) this.publishStatus();
    // First sight counts as progress: whoever derives data from the stream
    // gets one chance to catch up each time a host starts.
    if (moved) {
      const progress: SyncProgress = { appId, streamId, ...next };
      this.emit(SYNC_PROGRESS_EVENT, progress);
    }
  }
}
