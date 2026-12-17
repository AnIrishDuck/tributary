// Worker mode: the full tab → node → leader → host path, using real PGlite and
// FakeServer with in-memory stand-ins for ports, BroadcastChannel and Web Locks.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import nacl from 'tweetnacl';
import * as base64url from 'urlsafe-base64';
import {
  AUTH_REFRESH_EVENT, DatabaseAheadError, FakeServer, FakeWorkerEnvironment, LeaderChangedError, PROTOCOL_VERSION,
  ShutdownError, ShutdownIncompleteError,
  SYNC_PROGRESS_EVENT, SYNC_STATUS_EVENT, SyncRequiredError, TributaryClient, TributaryHost, UpgradeRequiredError,
  migrate, readVersionMark, serveTributaryWorker,
  type BusMessage, type FakeTab, type Versions, type Migration, type ServeOptions, type SyncProgress, type SyncState, type SyncTuning,
  type TributaryConnection, type WorkerResources,
} from '../src/index';

function newKey(): { privateKey: string; id: string } {
  const pair = nacl.sign.keyPair();
  return {
    privateKey: base64url.encode(Buffer.from(pair.secretKey)),
    id: base64url.encode(Buffer.from(pair.publicKey)),
  };
}

const waitFor = async (check: () => boolean, what: string) => {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
};

/** A server whose writes can be made to hang, to catch calls mid-flight. */
class StallingServer extends FakeServer {
  stallWrites = false;
  override async storeBlob(...args: Parameters<FakeServer['storeBlob']>) {
    if (this.stallWrites) await new Promise(() => {});
    return super.storeBlob(...args);
  }
}

/** A server that counts how often it is asked what is new. */
class CountingServer extends FakeServer {
  polls = 0;
  /** While set, the server is unreachable. */
  down = false;
  override async getBlobsArrow(...args: Parameters<FakeServer['getBlobsArrow']>) {
    this.polls++;
    if (this.down) throw new Error('server unreachable');
    return super.getBlobsArrow(...args);
  }
}

/** A server with per-user write tokens, like TributaryServer. */
class TokenServer extends FakeServer {
  tokens: Array<string | undefined> = [];
  refresher: (() => Promise<string | undefined>) | null = null;
  setWriteAuthToken(token: string | undefined) {
    this.tokens.push(token);
  }
  setAuthTokenRefresher(refresher: () => Promise<string | undefined>) {
    this.refresher = refresher;
  }
}

/** Fast enough for tests; hidden clients effectively never sync again. */
const FAST: SyncTuning = { activeDelay: 1, idleDelay: 5, hiddenDelay: 3_600_000, errorDelay: 5 };

describe('worker mode', () => {
  let tabs: FakeTab[] = [];
  let opened = 0;

  /** A browser origin with one account: tabs share a server and a database name. */
  function origin(
    server = new FakeServer(),
    options: ServeOptions<null> & { sync?: SyncTuning; authRefreshTimeoutMs?: number } = {},
  ) {
    const env = new FakeWorkerEnvironment();
    const create = (): WorkerResources => {
      opened++;
      return { db: new PGlite(), server, sync: options.sync ?? FAST, authRefreshTimeoutMs: options.authRefreshTimeoutMs };
    };
    return {
      server,
      openTab(): FakeTab {
        const tab = env.spawn({ name: 'db', config: null }, create, { companion: options.companion });
        tabs.push(tab);
        return tab;
      },
    };
  }

  afterEach(() => {
    for (const tab of tabs) tab.kill();
    tabs = [];
    opened = 0;
  });

  describe('single tab', () => {
    it('runs stream writes and reads in the worker', async () => {
      const { remote } = origin().openTab();
      const key = newKey();
      const stream = await remote.client.addWriteKey('app', key.privateKey);

      expect(stream.getId()).toBe(key.id);
      expect(stream.lastBlobIndex).toBeNull();

      await stream.exec('CREATE TABLE note (id int primary key, title text)');
      await stream.exec('INSERT INTO note VALUES ($1, $2)', [1, 'hello']);
      expect(stream.lastBlobIndex).toBe(2);

      const result = await stream.query('SELECT * FROM note');
      expect(result.rows).toEqual([{ id: 1, title: 'hello' }]);

      const qualified = await stream.local().query(`SELECT title FROM ${stream.getFullTable('note')}`);
      expect(qualified.rows).toEqual([{ title: 'hello' }]);
    });

    it('exposes the client-level API', async () => {
      const { remote } = origin().openTab();
      const key = newKey();
      await remote.client.addWriteKey('app', key.privateKey);

      expect(await remote.client.list()).toEqual([key.id]);
      expect(await remote.client.getWriteKey(key.id)).toBe(key.privateKey);
      expect(await remote.client.get('app', 'missing')).toBeUndefined();
      expect(await remote.client.getLocal('app', 'missing')).toBeUndefined();

      await remote.client.setHomeStream(key.id);
      expect(await remote.client.getHomeStream()).toBe(key.id);

      const again = await remote.client.get('app', key.id);
      expect(again!.getId()).toBe(key.id);
      const local = await remote.client.getLocal('app', key.id);
      await local!.exec('CREATE TABLE cache (k text)');
      await local!.exec('INSERT INTO cache VALUES ($1)', ['v']);
      expect((await local!.query('SELECT k FROM cache')).rows).toEqual([{ k: 'v' }]);

      expect(await remote.client.getErrors()).toEqual([]);
      await remote.client.clearErrors();
      const statuses = await remote.client.sync(10);
      expect(statuses.get(key.id)!.complete()).toBe(true);
    });

    it('commits an interactive stream transaction as one blob', async () => {
      const { server, openTab } = origin();
      const { remote } = openTab();
      const key = newKey();
      const stream = await remote.client.addWriteKey('app', key.privateKey);
      await stream.exec('CREATE TABLE note (id int primary key, title text)');

      const returned = await stream.transaction(async (tx) => {
        await tx.exec('INSERT INTO note VALUES ($1, $2)', [1, 'a']);
        const seen = await tx.query('SELECT count(*)::int AS c FROM note');
        await tx.exec('INSERT INTO note VALUES ($1, $2)', [2, `saw ${seen.rows[0].c}`]);
        return 'done';
      });

      expect(returned).toBe('done');
      expect(stream.lastBlobIndex).toBe(2);
      expect((await stream.query('SELECT title FROM note ORDER BY id')).rows).toEqual([{ title: 'a' }, { title: 'saw 1' }]);
      expect((await server.getBlobsArrow(key.id, 0, 10)).totalCount).toBe(2);
    });

    it('rolls back when the transaction callback throws, and persists nothing', async () => {
      const { server, openTab } = origin();
      const { remote } = openTab();
      const key = newKey();
      const stream = await remote.client.addWriteKey('app', key.privateKey);
      await stream.exec('CREATE TABLE note (id int primary key)');

      await expect(stream.transaction(async (tx) => {
        await tx.exec('INSERT INTO note VALUES (1)');
        throw new Error('changed my mind');
      })).rejects.toThrow('changed my mind');

      expect((await stream.query('SELECT * FROM note')).rows).toEqual([]);
      expect((await server.getBlobsArrow(key.id, 0, 10)).totalCount).toBe(1);

      const local = stream.local();
      await local.exec('CREATE TABLE scratch (id int)');
      await expect(local.transaction(async (tx) => {
        await tx.query('INSERT INTO scratch VALUES ($1)', [1]);
        throw new Error('nope');
      })).rejects.toThrow('nope');
      expect((await local.query('SELECT * FROM scratch')).rows).toEqual([]);
    });

    it('reports statement errors inside a transaction and lets the caller recover', async () => {
      const { remote } = origin().openTab();
      const local = (await remote.client.addWriteKey('app', newKey().privateKey)).local();
      await local.exec('CREATE TABLE t (id int primary key)');

      await local.transaction(async (tx) => {
        await tx.query('INSERT INTO t VALUES ($1)', [1]);
        await tx.exec('SAVEPOINT s');
        const failure = await tx.query('INSERT INTO t VALUES ($1)', [1]).catch((e: Error & { code?: string }) => e);
        expect(failure).toBeInstanceOf(Error);
        expect(failure.code).toBe('23505');
        await tx.exec('ROLLBACK TO SAVEPOINT s');
        await tx.query('INSERT INTO t VALUES ($1)', [2]);
      });

      expect((await local.query('SELECT id FROM t ORDER BY id')).rows).toEqual([{ id: 1 }, { id: 2 }]);
    });

    it('runs migrations through the proxy', async () => {
      const { remote } = origin().openTab();
      const stream = await remote.client.addWriteKey('app', newKey().privateKey);
      const migrations: Migration[] = [{
        name: '001_notes',
        up: async (db) => { await db.exec('CREATE TABLE note (id int primary key)'); },
        down: async (db) => { await db.exec('DROP TABLE note'); },
      }];

      await migrate(stream, migrations);
      await migrate(stream, migrations);
      await migrate(stream.local(), [{
        name: '001_cache',
        up: async (db) => { await db.exec('CREATE TABLE cache (k text)'); },
        down: async (db) => { await db.exec('DROP TABLE cache'); },
      }]);

      expect((await stream.query('SELECT name FROM migrations')).rows).toEqual([{ name: '001_notes' }]);
      expect((await stream.local().query('SELECT name FROM local_migrations')).rows).toEqual([{ name: '001_cache' }]);
    });

    it('stores and retrieves blobs', async () => {
      const { remote } = origin().openTab();
      const stream = await remote.client.addWriteKey('app', newKey().privateKey);
      const data = nacl.randomBytes(100_000);

      const hash = await stream.blob().upload(data);
      expect(new Uint8Array(await stream.blob().download(hash))).toEqual(data);
      expect(await stream.blob().getMetadata(hash)).not.toBeNull();
    });

    it('closes cleanly', async () => {
      const { remote } = origin().openTab();
      await remote.client.list();
      await remote.close();
      await expect(remote.client.list()).rejects.toThrow('closed');
    });
  });

  describe('sync', () => {
    it('replays another device\'s writes inside the worker', async () => {
      const server = new FakeServer();
      const key = newKey();
      const other = new TributaryClient({ server, db: new PGlite() });
      const remoteStream = await other.addWriteKey('app', key.privateKey);
      await remoteStream.exec('CREATE TABLE note (id int primary key, title text)');
      for (let i = 0; i < 5; i++) await remoteStream.exec('INSERT INTO note VALUES ($1, $2)', [i, `n${i}`]);

      const { remote } = origin(server).openTab();
      const stream = await remote.client.addWriteKey('app', key.privateKey);

      const partial = await stream.sync(3);
      expect(partial.currentIndex).toBe(3);
      expect(partial.finalIndex).toBe(6);
      expect(partial.complete()).toBe(false);

      const full = await stream.sync(10);
      expect(full.complete()).toBe(true);
      expect((await stream.query('SELECT count(*)::int AS c FROM note')).rows).toEqual([{ c: 5 }]);
    });

    it('surfaces SyncRequiredError as the real error class', async () => {
      const server = new FakeServer();
      const key = newKey();
      const other = new TributaryClient({ server, db: new PGlite() });
      const { remote } = origin(server).openTab();
      const stream = await remote.client.addWriteKey('app', key.privateKey);
      await stream.exec('CREATE TABLE note (id int primary key)');

      const otherStream = await other.addWriteKey('app', key.privateKey);
      await otherStream.sync(10);
      await otherStream.exec('INSERT INTO note VALUES (1)');

      await expect(stream.exec('INSERT INTO note VALUES (2)')).rejects.toBeInstanceOf(SyncRequiredError);
    });
  });

  describe('multiple tabs', () => {
    it('share one database owned by a single leader', async () => {
      const { openTab } = origin();
      const a = openTab();
      const b = openTab();
      const key = newKey();

      const streamA = await a.remote.client.addWriteKey('app', key.privateKey);
      await streamA.exec('CREATE TABLE note (id int primary key, title text)');
      await streamA.exec('INSERT INTO note VALUES (1, $1)', ['from a']);

      const streamB = (await b.remote.client.get('app', key.id))!;
      expect((await streamB.query('SELECT title FROM note')).rows).toEqual([{ title: 'from a' }]);
      expect(streamB.lastBlobIndex).toBe(2);

      // Writes from the second tab continue the same blob sequence: no
      // SyncRequiredError, because both tabs share one stream state.
      await streamB.exec('INSERT INTO note VALUES (2, $1)', ['from b']);
      await streamA.exec('INSERT INTO note VALUES (3, $1)', ['from a again']);
      expect((await streamA.query('SELECT count(*)::int AS c FROM note')).rows).toEqual([{ c: 3 }]);

      expect(opened).toBe(1);
      expect([a.remote.leader!.self, b.remote.leader!.self]).toEqual([true, false]);
      expect(b.remote.leader!.id).toBe(a.remote.leader!.id);
    });

    it('serialise transactions across tabs', async () => {
      const { openTab } = origin();
      const a = openTab();
      const b = openTab();
      const key = newKey();
      const localA = (await a.remote.client.addWriteKey('app', key.privateKey)).local();
      const localB = (await b.remote.client.get('app', key.id))!.local();
      await localA.exec('CREATE TABLE counter (n int)');
      await localA.exec('INSERT INTO counter VALUES (0)');

      const bump = (local: typeof localA) => local.transaction(async (tx) => {
        const { rows } = await tx.query('SELECT n FROM counter');
        await new Promise((r) => setTimeout(r, 5));
        await tx.query('UPDATE counter SET n = $1', [rows[0].n + 1]);
      });
      await Promise.all([bump(localA), bump(localB), bump(localA), bump(localB)]);

      expect((await localA.query('SELECT n FROM counter')).rows).toEqual([{ n: 4 }]);
    });

    it('hand over to another tab when the leader goes away', async () => {
      const { openTab } = origin();
      const a = openTab();
      const b = openTab();
      const key = newKey();
      const streamA = await a.remote.client.addWriteKey('app', key.privateKey);
      await streamA.exec('CREATE TABLE note (id int primary key)');
      await streamA.exec('INSERT INTO note VALUES (1)');
      await b.remote.client.list();

      const changes: boolean[] = [];
      b.remote.onLeaderChange((info) => changes.push(info.self));
      a.kill();
      await waitFor(() => b.remote.leader!.self, 'tab b to become leader');

      expect(changes).toEqual([false, true]);
      expect(opened).toBe(2);
      // The new leader opened its own database (in-memory here, so empty) and
      // recovers the stream from the server.
      const streamB = await b.remote.client.addWriteKey('app', key.privateKey);
      expect((await streamB.sync(10)).complete()).toBe(true);
      expect((await streamB.query('SELECT id FROM note')).rows).toEqual([{ id: 1 }]);
    });

    it('reject calls that were in flight when the leader went away', async () => {
      const server = new StallingServer();
      const { openTab } = origin(server);
      const a = openTab();
      const b = openTab();
      const stream = await b.remote.client.addWriteKey('app', newKey().privateKey);

      server.stallWrites = true;
      const hanging = stream.exec('CREATE TABLE t (id int)');
      const outcome = hanging.catch((e) => e);
      await new Promise((r) => setTimeout(r, 20));
      a.kill();

      expect(await outcome).toBeInstanceOf(LeaderChangedError);
      // …and the connection is usable again once the new leader is up.
      expect(await b.remote.client.list()).toEqual([]);
    });

    describe('across a leader change', () => {
      /** Every leader starts with the same stream and an empty table `t`, as if reopened from disk. */
      function provisioned() {
        const key = newKey();
        const { openTab } = origin(new FakeServer(), {
          companion: async ({ client }) => {
            const stream = await client.addWriteKey('app', key.privateKey);
            await stream.local().exec('CREATE TABLE t (id int)');
          },
        });
        return { key, openTab };
      }

      it('re-send reads that were in flight', async () => {
        const { key, openTab } = provisioned();
        const a = openTab();
        const b = openTab();
        const stream = (await b.remote.client.get('app', key.id))!;

        const reads = [
          stream.query('SELECT count(*)::int AS c FROM t'),
          stream.local().query('SELECT count(*)::int AS c FROM t'),
          b.remote.client.list(),
          b.remote.client.get('app', key.id),
        ];
        a.kill(); // before any of them can be answered

        const [viaStream, viaLocal, list, again] = await Promise.all(reads) as any[];
        expect(viaStream.rows).toEqual([{ c: 0 }]);
        expect(viaLocal.rows).toEqual([{ c: 0 }]);
        expect(list).toEqual([key.id]);
        expect(again.getId()).toBe(key.id);
        expect(b.remote.leader!.self).toBe(true);
      });

      it('do not re-send writes that were in flight', async () => {
        const { key, openTab } = provisioned();
        const a = openTab();
        const b = openTab();
        const stream = (await b.remote.client.get('app', key.id))!;

        const writes = [
          stream.exec('INSERT INTO t VALUES (1)').catch((e) => e),
          stream.local().exec('INSERT INTO t VALUES (2)').catch((e) => e),
          stream.local().query('INSERT INTO t VALUES (3) RETURNING id').catch((e) => e),
        ];
        a.kill();

        for (const outcome of await Promise.all(writes)) expect(outcome).toBeInstanceOf(LeaderChangedError);
        expect((await stream.local().query('SELECT * FROM t')).rows).toEqual([]);
      });

      it('re-run a transaction that had not reached its commit', async () => {
        const { key, openTab } = provisioned();
        const a = openTab();
        const b = openTab();
        const local = (await b.remote.client.get('app', key.id))!.local();

        let runs = 0;
        const returned = await local.transaction(async (tx) => {
          runs++;
          await tx.query('INSERT INTO t VALUES ($1)', [7]);
          if (runs === 1) a.kill(); // the leader dies with the insert uncommitted
          const { rows } = await tx.query('SELECT count(*)::int AS c FROM t');
          return rows[0].c;
        });

        expect(runs).toBe(2);
        expect(returned).toBe(1);
        expect((await local.query('SELECT id FROM t')).rows).toEqual([{ id: 7 }]);
      });

      it('re-run a transaction even if the callback swallowed the failure', async () => {
        const { key, openTab } = provisioned();
        const a = openTab();
        const b = openTab();
        const local = (await b.remote.client.get('app', key.id))!.local();

        let runs = 0;
        await local.transaction(async (tx) => {
          runs++;
          await tx.query('INSERT INTO t VALUES ($1)', [7]);
          if (runs === 1) a.kill();
          await tx.query('INSERT INTO t VALUES ($1)', [8]).catch(() => {});
        });

        expect(runs).toBe(2);
        expect((await local.query('SELECT id FROM t ORDER BY id')).rows).toEqual([{ id: 7 }, { id: 8 }]);
      });

      it('report a transaction whose commit was in flight as indeterminate', async () => {
        const { key, openTab } = provisioned();
        const a = openTab();
        const b = openTab();
        const local = (await b.remote.client.get('app', key.id))!.local();

        let runs = 0;
        const outcome = await local.transaction(async (tx) => {
          runs++;
          await tx.query('INSERT INTO t VALUES ($1)', [7]);
          setTimeout(() => a.kill(), 0); // fires before the commit can be delivered
        }).catch((e) => e);

        expect(outcome).toBeInstanceOf(LeaderChangedError);
        expect(runs).toBe(1);
      });

      it('still propagate an ordinary error thrown by the callback', async () => {
        const { key, openTab } = provisioned();
        openTab();
        const b = openTab();
        const local = (await b.remote.client.get('app', key.id))!.local();

        let runs = 0;
        await expect(local.transaction(async (tx) => {
          runs++;
          await tx.query('INSERT INTO t VALUES ($1)', [7]);
          throw new Error('validation failed');
        })).rejects.toThrow('validation failed');
        expect(runs).toBe(1);
        expect((await local.query('SELECT * FROM t')).rows).toEqual([]);
      });

      it('never let a transaction id from the old leader address one on the new leader', async () => {
        const { key, openTab } = provisioned();
        const a = openTab();
        const b = openTab();
        const c = openTab();
        await b.remote.client.list();
        await c.remote.client.list();

        // Tab b opens the first transaction on leader a, then a dies.
        const stale = await b.remote.call('local.txBegin', 'whatever');
        a.kill();
        await waitFor(() => b.remote.leader !== null && c.remote.leader !== null
          && b.remote.leader.id !== 'tab-1' && c.remote.leader.id !== 'tab-1', 'a new leader');

        // Tab c opens the first transaction on the new leader.
        const localC = (await c.remote.client.get('app', key.id))!.local();
        let inside = false;
        let finish!: () => void;
        const open = localC.transaction(async (tx) => {
          await tx.query('INSERT INTO t VALUES ($1)', [1]);
          inside = true;
          await new Promise<void>((r) => (finish = r));
        });
        await waitFor(() => inside, 'tab c transaction to open');

        await expect(b.remote.call('tx.end', stale, 'rollback')).rejects.toBeInstanceOf(LeaderChangedError);
        finish();
        await open;
        expect((await localC.query('SELECT id FROM t')).rows).toEqual([{ id: 1 }]);
      });
    });

    it('queue calls made before any leader exists', async () => {
      const { openTab } = origin();
      const a = openTab();
      // No awaiting: the request is issued before the election has finished.
      expect(await a.remote.client.list()).toEqual([]);
    });

    it('roll back a transaction whose tab died, unblocking the others', async () => {
      const { openTab } = origin();
      const a = openTab();
      const b = openTab();
      const key = newKey();
      const localA = (await a.remote.client.addWriteKey('app', key.privateKey)).local();
      await localA.exec('CREATE TABLE t (id int)');
      const localB = (await b.remote.client.get('app', key.id))!.local();

      let inside = false;
      void localB.transaction(async (tx) => {
        await tx.query('INSERT INTO t VALUES ($1)', [1]);
        inside = true;
        await new Promise(() => {}); // the tab dies while the transaction is open
      }).catch(() => {});
      await waitFor(() => inside, 'transaction to open');

      b.kill();

      expect((await localA.query('SELECT * FROM t')).rows).toEqual([]);
    });

    it('take over cleanly when the leader closes itself', async () => {
      const { openTab } = origin();
      const a = openTab();
      const b = openTab();
      await b.remote.client.list();

      await a.remote.close();
      await waitFor(() => b.remote.leader!.self, 'tab b to become leader');
      expect(await b.remote.client.list()).toEqual([]);
    });
  });

  /** Another device writes `count` notes to a new stream on `server`. */
  async function seedStream(server: FakeServer, count: number) {
    const key = newKey();
    const other = new TributaryClient({ server, db: new PGlite() });
    const stream = await other.addWriteKey('app', key.privateKey);
    await stream.exec('CREATE TABLE note (id int primary key)');
    for (let i = 0; i < count; i++) await stream.exec('INSERT INTO note VALUES ($1)', [i]);
    return { key, stream, blobs: count + 1 };
  }

  describe('background sync', () => {
    it('does nothing until a client asks for it', async () => {
      const server = new CountingServer();
      const { key } = await seedStream(server, 3);
      const { remote } = origin(server).openTab();
      await remote.client.addWriteKey('app', key.privateKey);
      const before = server.polls;
      await new Promise((r) => setTimeout(r, 40));
      expect(server.polls).toBe(before);
    });

    it('brings every stream up to date and reports status to every tab', async () => {
      const server = new FakeServer();
      const one = await seedStream(server, 25);
      const two = await seedStream(server, 4);
      const { openTab } = origin(server);
      const a = openTab();
      const b = openTab();
      await a.remote.client.addWriteKey('app', one.key.privateKey);
      await a.remote.client.addWriteKey('app', two.key.privateKey);

      let status: SyncState = { streams: {} };
      const progress: SyncProgress[] = [];
      b.remote.on<SyncState>(SYNC_STATUS_EVENT, (s) => (status = s));
      b.remote.on<SyncProgress>(SYNC_PROGRESS_EVENT, (p) => progress.push(p));

      await a.remote.sync.attach({ appId: 'app' });
      await waitFor(() => !!status.streams[one.key.id]?.complete && !!status.streams[two.key.id]?.complete, 'both streams');

      expect(status.streams[one.key.id]).toMatchObject({ currentIndex: one.blobs, finalIndex: one.blobs, hasError: false });
      expect(status.streams[one.key.id].lastSyncedAt).toBeGreaterThan(0);
      // Replayed in batches, each reported, so whoever derives data can follow along.
      const first = progress.filter((p) => p.streamId === one.key.id);
      expect(first.length).toBeGreaterThan(1);
      expect(first[0]).toMatchObject({ appId: 'app', complete: false, finalIndex: one.blobs });
      expect(first[first.length - 1]).toMatchObject({ complete: true, currentIndex: one.blobs });

      // The data is in the shared database, whichever tab asks.
      const stream = (await b.remote.client.get('app', one.key.id))!;
      expect((await stream.query('SELECT count(*)::int AS c FROM note')).rows).toEqual([{ c: 25 }]);
    });

    it('picks up later writes and reports them', async () => {
      const server = new FakeServer();
      const { key, stream: writer } = await seedStream(server, 1);
      const { remote } = origin(server).openTab();
      await remote.client.addWriteKey('app', key.privateKey);
      let status: SyncState = { streams: {} };
      remote.on<SyncState>(SYNC_STATUS_EVENT, (s) => (status = s));
      await remote.sync.attach({ appId: 'app' });
      await waitFor(() => !!status.streams[key.id]?.complete, 'initial sync');

      await writer.exec('INSERT INTO note VALUES (100)');
      await waitFor(() => status.streams[key.id].currentIndex === 3, 'the new write');
    });

    it('syncs the focused stream ahead of the others, then the others', async () => {
      const server = new FakeServer();
      const big = await seedStream(server, 60);
      const wanted = await seedStream(server, 60);
      const { remote } = origin(server).openTab();
      await remote.client.addWriteKey('app', big.key.privateKey);
      await remote.client.addWriteKey('app', wanted.key.privateKey);
      const progress: SyncProgress[] = [];
      remote.on<SyncProgress>(SYNC_PROGRESS_EVENT, (p) => progress.push(p));
      let status: SyncState = { streams: {} };
      remote.on<SyncState>(SYNC_STATUS_EVENT, (s) => (status = s));

      // Focused before the host's first pass, as an app opened on a deep link does.
      await remote.sync.attach({ appId: 'app', focus: wanted.key.id });
      await waitFor(() => !!status.streams[big.key.id]?.complete, 'the other stream');

      const caughtUp = progress.findIndex((p) => p.streamId === wanted.key.id && p.complete);
      expect(caughtUp).toBeGreaterThan(0);
      expect(progress.slice(0, caughtUp).every((p) => p.streamId === wanted.key.id)).toBe(true);
    });

    it('goes idle when focused from the start, and keeps the focused stream freshest', async () => {
      const server = new CountingServer();
      const focused = await seedStream(server, 2);
      const other = await seedStream(server, 2);
      const idleDelay = 150;
      const { remote } = origin(server, { sync: { ...FAST, idleDelay } }).openTab();
      await remote.client.addWriteKey('app', focused.key.privateKey);
      await remote.client.addWriteKey('app', other.key.privateKey);
      let status: SyncState = { streams: {} };
      remote.on<SyncState>(SYNC_STATUS_EVENT, (s) => (status = s));

      await remote.sync.attach({ appId: 'app', focus: focused.key.id });
      await waitFor(() => !!status.streams[focused.key.id]?.complete && !!status.streams[other.key.id]?.complete,
        'both streams');

      // Everything is complete: polling drops to the idle rate (two requests
      // per idle pass — the focused stream and one other), not one per activeDelay.
      await new Promise((r) => setTimeout(r, 50));
      const before = server.polls;
      await new Promise((r) => setTimeout(r, idleDelay * 3));
      expect(server.polls - before).toBeLessThanOrEqual(8);

      // A write to the focused stream is picked up on the next idle pass.
      await focused.stream.exec('INSERT INTO note VALUES (100)');
      await waitFor(() => status.streams[focused.key.id].currentIndex === 4, 'the focused write');
    });

    it('stops when the last client detaches or disappears', async () => {
      const server = new CountingServer();
      const { key } = await seedStream(server, 2);
      const { openTab } = origin(server);
      const a = openTab();
      const b = openTab();
      await a.remote.client.addWriteKey('app', key.privateKey);
      const quiet = async () => {
        await new Promise((r) => setTimeout(r, 30));
        const before = server.polls;
        await new Promise((r) => setTimeout(r, 40));
        return server.polls === before;
      };

      await a.remote.sync.attach({ appId: 'app' });
      await b.remote.sync.attach({ appId: 'app' });
      expect(await quiet()).toBe(false);

      await a.remote.sync.detach();
      expect(await quiet()).toBe(false); // tab b still wants it

      b.kill();
      await waitFor(() => server.polls > 0, 'sync to have run');
      expect(await quiet()).toBe(true);
    });

    it('slows down only when every attached client is hidden, and resumes at once', async () => {
      const server = new FakeServer();
      const { key, stream: writer } = await seedStream(server, 1);
      const { openTab } = origin(server);
      const a = openTab();
      const b = openTab();
      await a.remote.client.addWriteKey('app', key.privateKey);
      let status: SyncState = { streams: {} };
      a.remote.on<SyncState>(SYNC_STATUS_EVENT, (s) => (status = s));

      // Starting hidden still gets the first pass.
      await a.remote.sync.attach({ appId: 'app', hidden: true });
      await waitFor(() => status.streams[key.id]?.currentIndex === 2, 'first pass');
      await new Promise((r) => setTimeout(r, 20));

      await writer.exec('INSERT INTO note VALUES (100)');
      await new Promise((r) => setTimeout(r, 60));
      expect(status.streams[key.id].currentIndex).toBe(2);

      // One visible tab is enough.
      await b.remote.sync.attach({ appId: 'app', hidden: false });
      await waitFor(() => status.streams[key.id].currentIndex === 3, 'sync after a tab became visible');
    });

    it('runs a pass on demand', async () => {
      const server = new FakeServer();
      const { key, stream: writer } = await seedStream(server, 1);
      const { remote } = origin(server, { sync: { ...FAST, idleDelay: 3_600_000 } }).openTab();
      await remote.client.addWriteKey('app', key.privateKey);
      let status: SyncState = { streams: {} };
      remote.on<SyncState>(SYNC_STATUS_EVENT, (s) => (status = s));
      await remote.sync.attach({ appId: 'app' });
      await waitFor(() => !!status.streams[key.id]?.complete, 'initial sync');

      await writer.exec('INSERT INTO note VALUES (100)');
      await new Promise((r) => setTimeout(r, 40));
      expect(status.streams[key.id].currentIndex).toBe(2);
      await remote.sync.wake();
      await waitFor(() => status.streams[key.id].currentIndex === 3, 'woken sync');
    });

    it('keeps going on the new leader without the tab asking again', async () => {
      const server = new CountingServer();
      const { openTab } = origin(server);
      const a = openTab();
      const b = openTab();
      await b.remote.sync.attach({ appId: 'app' });
      a.kill();
      await waitFor(() => !!b.remote.leader?.self, 'tab b to become leader');

      // The new leader has a fresh database; give it a stream and watch it sync.
      const { key } = await seedStream(server, 2);
      await b.remote.client.addWriteKey('app', key.privateKey);
      let status: SyncState = { streams: {} };
      b.remote.on<SyncState>(SYNC_STATUS_EVENT, (s) => (status = s));
      await waitFor(() => !!status.streams[key.id]?.complete, 'sync on the new leader');
    });

    it('flags a stream that cannot sync, keeps trying, and clears the flag on recovery', async () => {
      const server = new CountingServer();
      const { key } = await seedStream(server, 2);
      const { remote } = origin(server).openTab();
      await remote.client.addWriteKey('app', key.privateKey);
      let status: SyncState = { streams: {} };
      remote.on<SyncState>(SYNC_STATUS_EVENT, (s) => (status = s));

      server.down = true;
      await remote.sync.attach({ appId: 'app' });
      await waitFor(() => !!status.streams[key.id]?.hasError, 'error flag');
      expect(status.streams[key.id].currentIndex).toBe(0);

      server.down = false;
      await waitFor(() => !!status.streams[key.id]?.complete, 'recovery');
      expect(status.streams[key.id]).toMatchObject({ hasError: false, currentIndex: 3 });
    });

    it('rejects an attach without an app id', async () => {
      const { remote } = origin().openTab();
      await expect(remote.call('sync.attach', {})).rejects.toThrow('appId');
    });
  });

  describe('auth tokens', () => {
    it('reach the server in the worker', async () => {
      const server = new TokenServer();
      const { remote } = origin(server).openTab();
      await remote.setAuthToken('t1');
      await remote.setAuthToken(undefined);
      expect(server.tokens).toEqual(['t1', undefined]);
    });

    it('are asked for when the server rejects one, and any tab may answer', async () => {
      const server = new TokenServer();
      const { openTab } = origin(server);
      const a = openTab();
      const b = openTab();
      await b.remote.client.list();
      let asked = 0;
      b.remote.on(AUTH_REFRESH_EVENT, () => {
        asked++;
        void b.remote.setAuthToken('fresh');
      });
      await new Promise((r) => setTimeout(r, 10));

      expect(await server.refresher!()).toBe('fresh');
      expect(asked).toBe(1);
      expect(server.tokens).toEqual(['fresh']);
      expect(await a.remote.client.list()).toEqual([]);
    });

    it('give up when no tab answers in time', async () => {
      const server = new TokenServer();
      const { remote } = origin(server, { authRefreshTimeoutMs: 20 }).openTab();
      await remote.client.list();
      expect(await server.refresher!()).toBeUndefined();
    });

    it('are handed to a new leader automatically', async () => {
      const server = new TokenServer();
      const { openTab } = origin(server);
      const a = openTab();
      const b = openTab();
      await b.remote.setAuthToken('mine');
      a.kill();
      await waitFor(() => server.tokens.length === 2, 'token re-sent');
      expect(server.tokens).toEqual(['mine', 'mine']);
    });

    it('are refused by a server that has no notion of them', async () => {
      const { remote } = origin().openTab();
      await expect(remote.setAuthToken('x')).rejects.toThrow('does not take a write token');
    });
  });

  describe('events', () => {
    it('let clients publish to every tab, and remember sticky ones for late arrivals', async () => {
      const { openTab } = origin();
      const a = openTab();
      const b = openTab();
      const seenA: any[] = [];
      const seenB: any[] = [];
      a.remote.on('count', (p) => seenA.push(p));
      b.remote.on('count', (p) => seenB.push(p));

      await a.remote.publish('count', 2, { sticky: true });
      await b.remote.publish('count', 5, { sticky: true });
      await b.remote.publish('tick', 'now');
      await waitFor(() => seenA.length === 2 && seenB.length === 2, 'events');
      expect(seenA).toEqual([2, 5]);
      expect(seenB).toEqual([2, 5]);

      // A tab that connects later is brought up to date with sticky events
      // only; transient ones are not replayed.
      const c = openTab();
      const seenC: any[] = [];
      const ticksC: any[] = [];
      c.remote.on('tick', (p) => ticksC.push(p));
      c.remote.on('count', (p) => seenC.push(p));
      await waitFor(() => seenC.length === 1, 'sticky replay');
      expect(seenC).toEqual([5]);
      expect(ticksC).toEqual([]);
      // Subscribing after the fact delivers the remembered value immediately.
      const late: any[] = [];
      c.remote.on('count', (p) => late.push(p));
      expect(late).toEqual(seenC);
    });

    it('keep the host\'s own event names for the host', async () => {
      const { remote } = origin().openTab();
      for (const name of [SYNC_STATUS_EVENT, SYNC_PROGRESS_EVENT, AUTH_REFRESH_EVENT, 'events.snapshot', '']) {
        await expect(remote.publish(name, {})).rejects.toThrow('not an event name');
      }
    });
  });

  describe('the host', () => {
    it('serves a fixed protocol: there is no way to add a method', async () => {
      const { remote } = origin().openTab();
      await expect(remote.call('app.anything')).rejects.toThrow('unknown method');
    });

    it('reports a database that fails to open as an error on every call', async () => {
      const env = new FakeWorkerEnvironment();
      const broken = env.spawn({ name: 'db', config: null }, () => {
        throw new Error('wrong storage key');
      });
      tabs.push(broken);
      await expect(broken.remote.client.list()).rejects.toThrow('wrong storage key');
    });
  });

  describe('a companion', () => {
    it('runs once, beside the leader, with the same connection a tab has', async () => {
      const server = new FakeServer();
      const { key } = await seedStream(server, 12);
      let starts = 0;
      const derived: number[] = [];
      const { openTab } = origin(server, {
        companion: async (connection: TributaryConnection, init) => {
          starts++;
          expect(init.name).toBe('db');
          expect(Object.keys(connection).sort()).toEqual(['client', 'on', 'publish', 'setAuthToken', 'sync']);
          // Derive something from the data as it arrives, and tell the tabs.
          connection.on<SyncProgress>(SYNC_PROGRESS_EVENT, async (p) => {
            const stream = (await connection.client.get(p.appId, p.streamId))!;
            const { rows } = await stream.query('SELECT count(*)::int AS c FROM note').catch(() => ({ rows: [{ c: 0 }] }));
            derived.push((rows[0] as { c: number }).c);
            await connection.publish('app.noteCount', (rows[0] as { c: number }).c, { sticky: true });
          });
        },
      });
      const a = openTab();
      const b = openTab();
      let count = -1;
      b.remote.on<number>('app.noteCount', (c) => (count = c));

      await a.remote.client.addWriteKey('app', key.privateKey);
      await a.remote.sync.attach({ appId: 'app' });
      await waitFor(() => count === 12, 'the derived count to reach a follower tab');
      expect(starts).toBe(1);
      expect(opened).toBe(1);
    });

    it('sees sticky events that were published before it subscribed', async () => {
      let seen: unknown = null;
      let subscribe!: () => void;
      const { remote } = origin(new FakeServer(), {
        companion: (connection) => {
          subscribe = () => connection.on('greeting', (p) => (seen = p));
        },
      }).openTab();
      await remote.publish('greeting', 'hello', { sticky: true });
      subscribe();
      expect(seen).toBe('hello');
    });

    it('moves with the leader, and is torn down when its leader closes', async () => {
      const log: string[] = [];
      let n = 0;
      const { openTab } = origin(new FakeServer(), {
        companion: () => {
          const id = ++n;
          log.push(`start ${id}`);
          return () => {
            log.push(`stop ${id}`);
          };
        },
      });
      const a = openTab();
      const b = openTab();
      await b.remote.client.list();
      expect(log).toEqual(['start 1']);

      await a.remote.close();
      await waitFor(() => !!b.remote.leader?.self, 'tab b to become leader');
      await b.remote.client.list();
      expect(log).toEqual(['start 1', 'stop 1', 'start 2']);
    });

    it('cannot take storage down with it', async () => {
      const errors: unknown[][] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => errors.push(args);
      try {
        const { remote } = origin(new FakeServer(), {
          companion: () => {
            throw new Error('app bug');
          },
        }).openTab();
        expect(await remote.client.list()).toEqual([]);
      } finally {
        console.error = original;
      }
      expect(String(errors[0]?.[1])).toContain('app bug');
    });
  });
  describe('events from a previous leader', () => {
    it('cannot make a tab discard the new leader\'s events', async () => {
      const env = new FakeWorkerEnvironment();
      const openTab = () => {
        const tab = env.spawn({ name: 'db', config: null }, () => ({ db: new PGlite(), server: new FakeServer(), sync: FAST }));
        tabs.push(tab);
        return tab;
      };
      const a = openTab();
      const b = openTab();
      const c = openTab();
      const seen: unknown[] = [];
      c.remote.on('x', (p) => seen.push(p));
      for (let i = 1; i <= 3; i++) await a.remote.publish('x', `old ${i}`, { sticky: true });
      await waitFor(() => seen.length === 3, 'events from the first leader');

      a.kill();
      await waitFor(() => c.remote.leader?.id === 'tab-2', 'tab c to follow the new leader');

      // A straggler from the dead leader, delivered after the hand-over, with a
      // sequence number far ahead of anything the new leader will use soon.
      env.openBus('db').postMessage({
        k: 'event', v: PROTOCOL_VERSION, from: 'tab-1', name: 'x', payload: 'stale', sticky: true, seq: 99,
      } satisfies BusMessage);
      await new Promise((r) => setTimeout(r, 20));

      await b.remote.publish('x', 'fresh', { sticky: true });
      await waitFor(() => seen[seen.length - 1] === 'fresh', 'the new leader\'s event');
      expect(seen).not.toContain('stale');
    });
  });

  describe('version compatibility', () => {
    const waitLong = async (check: () => boolean, what: string) => {
      for (let i = 0; i < 3000; i++) {
        if (check()) return;
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error(`timed out waiting for ${what}`);
    };
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

    let dirs: string[] = [];
    let versioned: FakeTab[] = [];

    afterEach(async () => {
      // On-disk databases: close them properly before deleting the files.
      await Promise.all(versioned.map((tab) => Promise.race([tab.remote.close().catch(() => {}), pause(2000)])));
      versioned = [];
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
      dirs = [];
    });

    /**
     * One site on one device: every tab shares a database that lives on disk,
     * so what one build leaves behind is what the next one finds. Each tab can
     * be from a different build.
     */
    function site() {
      const env = new FakeWorkerEnvironment();
      const dir = mkdtempSync(join(tmpdir(), 'tributary-versions-'));
      dirs.push(dir);
      const server = new FakeServer();
      /** Which builds opened the database, in order. */
      const opens: string[] = [];
      let n = 0;
      const open = (build: Partial<Versions> & { label?: string; gate?: Promise<void> } = {}) => {
        const label = build.label ?? `tab-${n + 1}`;
        n++;
        const tab = env.spawn({ name: 'db', config: null }, async () => {
          opens.push(label);
          if (build.gate) await build.gate;
          return { db: new PGlite(dir), server, sync: FAST };
        }, { appVersion: build.app, protocolVersion: build.protocol });
        tabs.push(tab);
        versioned.push(tab);
        const upgrades: Versions[] = [];
        tab.remote.onUpgradeRequired((v) => upgrades.push(v));
        return { ...tab, upgrades };
      };
      return { env, dir, open, opens };
    }

    it('an older leader steps down when a newer tab joins, and the newer tab leads', async () => {
      const { open, opens } = site();
      const key = newKey();
      const old = open({ app: 0, label: 'old' });
      const local = (await old.remote.client.addWriteKey('app', key.privateKey)).local();
      await local.exec('CREATE TABLE t (id int)');
      await local.query('INSERT INTO t VALUES ($1)', [7]);
      expect(old.remote.leader?.self).toBe(true);
      expect(old.remote.upgradeRequired).toBeNull();

      const newer = open({ app: 1, label: 'new' });
      await waitLong(() => !!newer.remote.leader?.self, 'the newer tab to lead');

      expect(old.upgrades).toEqual([{ protocol: PROTOCOL_VERSION, app: 1 }]);
      expect(old.remote.upgradeRequired).toEqual({ protocol: PROTOCOL_VERSION, app: 1 });
      await expect(old.remote.client.list()).rejects.toBeInstanceOf(UpgradeRequiredError);
      // Asking later still gets the answer.
      const late: Versions[] = [];
      old.remote.onUpgradeRequired((v) => late.push(v));
      expect(late).toEqual(old.upgrades);

      // The old leader closed the database before the new one opened it:
      // everything it wrote is there.
      const reopened = (await newer.remote.client.get('app', key.id))!.local();
      expect((await reopened.query('SELECT id FROM t')).rows).toEqual([{ id: 7 }]);
      expect(opens).toEqual(['old', 'new']);
      expect(newer.upgrades).toEqual([]);
    });

    it('an older follower retires, its calls reject without being sent, and it never leads', async () => {
      const { env, open, opens } = site();
      const a = open({ app: 0, label: 'a' });
      const b = open({ app: 0, label: 'b' });
      expect(await b.remote.client.list()).toEqual([]);

      const c = open({ app: 1, label: 'c' });
      await waitLong(() => !!c.remote.leader?.self, 'the newer tab to lead');
      expect(a.upgrades).toEqual([{ protocol: PROTOCOL_VERSION, app: 1 }]);
      expect(b.upgrades).toEqual([{ protocol: PROTOCOL_VERSION, app: 1 }]);
      // Tab b was ahead of c in the queue for the leader lock, and passed it on.
      expect(opens).toEqual(['a', 'c']);

      const requests: unknown[] = [];
      env.openBus('db').addEventListener('message', (ev) => {
        if (ev.data.k === 'req') requests.push(ev.data);
      });
      await expect(b.remote.client.list()).rejects.toBeInstanceOf(UpgradeRequiredError);
      await expect(b.remote.client.addWriteKey('app', newKey().privateKey)).rejects.toBeInstanceOf(UpgradeRequiredError);
      await expect(b.remote.client.get('app', 'x')).rejects.toBeInstanceOf(UpgradeRequiredError);
      await pause(20);
      expect(requests).toEqual([]);

      // Even with every newer tab gone, the retired tabs do not take over.
      await c.remote.close();
      await pause(100);
      expect(opens).toEqual(['a', 'c']);
      await expect(b.remote.client.list()).rejects.toBeInstanceOf(UpgradeRequiredError);
    });

    it('calls a newer tab makes while the old leader is stepping down complete on the new leader', async () => {
      const { open, opens } = site();
      const key = newKey();
      const old = open({ app: 0, label: 'old' });
      await old.remote.client.addWriteKey('app', key.privateKey);

      const newer = open({ app: 1, label: 'new' });
      // Issued at once: no leader of this tab's version exists yet.
      const early = [
        newer.remote.client.list(),
        newer.remote.client.get('app', key.id).then((stream) => stream!.getId()),
      ];
      expect(await Promise.all(early)).toEqual([[key.id], key.id]);
      expect(newer.remote.leader?.self).toBe(true);
      expect(opens).toEqual(['old', 'new']);
    });

    it('a newer tab arriving while the old leader is still opening the database takes over once it has', async () => {
      const { open, opens } = site();
      let openGate!: () => void;
      const gate = new Promise<void>((r) => (openGate = r));
      const old = open({ app: 0, label: 'old', gate });
      await waitLong(() => opens.length === 1, 'the old tab to start opening the database');
      // One call that may be repeated and one that may not, both waiting on the open.
      const read = old.remote.client.list().catch((e) => e);
      const write = old.remote.publish('x', 1).catch((e) => e);

      const newer = open({ app: 1, label: 'new' });
      const early = newer.remote.client.list();
      await waitLong(() => old.upgrades.length === 1, 'the old tab to be told');
      // The old tab still holds the lock: its database is mid-open.
      await pause(50);
      expect(opens).toEqual(['old']);

      openGate();
      expect(await early).toEqual([]);
      expect(newer.remote.leader?.self).toBe(true);
      expect(opens).toEqual(['old', 'new']);
      // The write's outcome is unknown to the node; the read was re-sent and turned away.
      expect(await write).toBeInstanceOf(LeaderChangedError);
      expect(await read).toBeInstanceOf(UpgradeRequiredError);
      await expect(old.remote.client.list()).rejects.toBeInstanceOf(UpgradeRequiredError);
    });

    it('an old tab that joins late, with no newer tab alive, is refused by the database itself', async () => {
      const { open, opens, dir } = site();
      const key = newKey();
      const newer = open({ app: 1, label: 'new' });
      await newer.remote.client.addWriteKey('app', key.privateKey);
      await newer.remote.close();

      const old = open({ app: 0, label: 'old' });
      // Issued before the old tab can know anything: it was never executed.
      await expect(old.remote.client.list()).rejects.toBeInstanceOf(UpgradeRequiredError);
      await waitLong(() => old.upgrades.length === 1, 'the old tab to be told');
      expect(old.upgrades).toEqual([{ protocol: PROTOCOL_VERSION, app: 1 }]);
      await expect(old.remote.client.list()).rejects.toBeInstanceOf(UpgradeRequiredError);

      // It let go of the database and the lock, and changed nothing.
      const again = open({ app: 1, label: 'new again' });
      expect(await again.remote.client.list()).toEqual([key.id]);
      expect(opens).toEqual(['new', 'old', 'new again']);
      await again.remote.close();
      const db = new PGlite(dir);
      expect(await readVersionMark(db)).toEqual({ protocol: PROTOCOL_VERSION, app: 1 });
      await db.close();
    });

    it('several old tabs that join late are each refused in turn', async () => {
      const { open, opens } = site();
      const newer = open({ app: 2, label: 'new' });
      await newer.remote.client.list();
      await newer.remote.close();

      const first = open({ app: 1, label: 'first' });
      const second = open({ app: 1, label: 'second' });
      const outcome = second.remote.client.list().catch((e) => e);
      await waitLong(() => first.upgrades.length === 1 && second.upgrades.length === 1, 'both old tabs to be told');
      expect(second.upgrades).toEqual([{ protocol: PROTOCOL_VERSION, app: 2 }]);
      // Its call did not hang: it was turned away, by the first tab or by the database.
      const error = await outcome;
      expect(error instanceof UpgradeRequiredError || error instanceof LeaderChangedError).toBe(true);
      await expect(second.remote.client.list()).rejects.toBeInstanceOf(UpgradeRequiredError);
      expect(opens).toEqual(['new', 'first', 'second']);
    });

    for (const [what, older, newerBuild] of [
      ['a higher protocol version and the same app version', { protocol: 1, app: 3 }, { protocol: 2, app: 3 }],
      ['the same protocol version and a higher app version', { protocol: 2, app: 3 }, { protocol: 2, app: 4 }],
      ['both higher', { protocol: 1, app: 0 }, { protocol: 2, app: 1 }],
    ] as const) {
      it(`a tab with ${what} replaces the older one`, async () => {
        const { open, opens } = site();
        const old = open({ ...older, label: 'old' });
        await old.remote.client.list();
        const newer = open({ ...newerBuild, label: 'new' });
        expect(await newer.remote.client.list()).toEqual([]);
        expect(newer.remote.leader?.self).toBe(true);
        expect(old.upgrades).toEqual([newerBuild]);
        expect(newer.upgrades).toEqual([]);
        expect(opens).toEqual(['old', 'new']);
      });
    }

    it('two tabs that are each behind the other on one number both retire, and are told what to reach', async () => {
      const { open } = site();
      const a = open({ protocol: 2, app: 0 });
      await a.remote.client.list();
      const b = open({ protocol: 1, app: 1 });
      await waitLong(() => a.upgrades.length === 1 && b.upgrades.length === 1, 'both to retire');
      expect(a.upgrades).toEqual([{ protocol: 2, app: 1 }]);
      expect(b.upgrades).toEqual([{ protocol: 2, app: 1 }]);
    });

    it('tabs on equal versions share a leader as before', async () => {
      const { open, opens } = site();
      const a = open({ protocol: 3, app: 5 });
      const b = open({ protocol: 3, app: 5 });
      const key = newKey();
      await b.remote.client.addWriteKey('app', key.privateKey);
      expect(await a.remote.client.list()).toEqual([key.id]);
      expect(a.remote.leader).toEqual({ id: 'tab-1', self: true });
      expect(b.remote.leader).toEqual({ id: 'tab-1', self: false });
      expect(a.upgrades).toEqual([]);
      expect(b.upgrades).toEqual([]);
      expect(opens).toEqual(['tab-1']);
    });

    describe('the version mark', () => {
      it('lives in the tributary schema and marks a database that direct mode created', async () => {
        const { dir } = site();
        const server = new FakeServer();
        const key = newKey();

        // A database from before worker mode: Tributary's schema, no mark.
        const before = new PGlite(dir);
        const direct = new TributaryClient({ server, db: before });
        await direct.addWriteKey('app', key.privateKey);
        expect(await readVersionMark(before)).toBeNull();
        await before.close();

        const db = new PGlite(dir);
        const host = await TributaryHost.create({ db, server, emit: () => {}, versions: { protocol: 1, app: 4 } });
        expect(await host.handle('test', 'client.list', [])).toEqual([key.id]);
        const tables = await db.query<{ schemaname: string }>(
          `SELECT schemaname FROM pg_tables WHERE tablename = 'version_mark'`,
        );
        expect(tables.rows).toEqual([{ schemaname: 'tributary' }]);
        const schemas = await db.query(`SELECT 1 FROM pg_namespace WHERE nspname = 'tributary_worker'`);
        expect(schemas.rows).toEqual([]);
        await host.close();

        const after = new PGlite(dir);
        expect(await readVersionMark(after)).toEqual({ protocol: 1, app: 4 });
        await after.close();
      });

      it('remembers the highest of each number and refuses a build behind on either', async () => {
        const { dir } = site();
        const server = new FakeServer();
        const openAs = async (versions: Versions) => {
          const db = new PGlite(dir);
          const host = await TributaryHost.create({ db, server, emit: () => {}, versions });
          await host.close();
        };
        const mark = async () => {
          const db = new PGlite(dir);
          const value = await readVersionMark(db);
          await db.close();
          return value;
        };

        expect(await mark()).toBeNull();
        await openAs({ protocol: 1, app: 2 });
        expect(await mark()).toEqual({ protocol: 1, app: 2 });
        await openAs({ protocol: 3, app: 2 });
        expect(await mark()).toEqual({ protocol: 3, app: 2 });

        for (const behind of [{ protocol: 2, app: 2 }, { protocol: 3, app: 1 }, { protocol: 2, app: 9 }]) {
          const db = new PGlite(dir);
          const refused = await TributaryHost.create({ db, server, emit: () => {}, versions: behind }).catch((e) => e);
          expect(refused).toBeInstanceOf(DatabaseAheadError);
          expect((refused as DatabaseAheadError).mark).toEqual({ protocol: 3, app: 2 });
          expect(db.closed).toBe(true);
        }
        // Being refused raised nothing, not even the number the refused build was ahead on.
        expect(await mark()).toEqual({ protocol: 3, app: 2 });
      });
    });

    describe('on the bus', () => {
      /** Two tabs on the current build, in memory, with a tap on their bus. */
      function pair() {
        const env = new FakeWorkerEnvironment();
        const openTab = () => {
          const tab = env.spawn({ name: 'db', config: null }, () => ({ db: new PGlite(), server: new FakeServer(), sync: FAST }));
          tabs.push(tab);
          const upgrades: Versions[] = [];
          tab.remote.onUpgradeRequired((v) => upgrades.push(v));
          return { ...tab, upgrades };
        };
        const bus = env.openBus('db');
        const heard: any[] = [];
        bus.addEventListener('message', (ev) => heard.push(ev.data));
        return { env, openTab, bus, heard };
      }

      it('every message carries the protocol version and generation, and hello and leader the app version', async () => {
        const { openTab, heard } = pair();
        const a = openTab();
        const b = openTab();
        await b.remote.client.list();
        await a.remote.publish('x', 1);
        await pause(20);

        expect(new Set(heard.map((m) => m.k))).toEqual(new Set(['hello', 'leader', 'req', 'res', 'event']));
        expect(heard.every((m) => m.v === PROTOCOL_VERSION)).toBe(true);
        expect(heard.every((m) => m.gen === 0)).toBe(true);
        expect(heard.filter((m) => m.k === 'hello' || m.k === 'leader').every((m) => m.app === 0)).toBe(true);
        expect(heard.filter((m) => m.k === 'event').every((m) => m.from === 'tab-1')).toBe(true);
      });

      it('a request from the future is not executed; it retires those who hear it', async () => {
        const { openTab, bus, heard } = pair();
        const a = openTab();
        const b = openTab();
        await b.remote.client.list();
        heard.length = 0;

        // Shaped like a request we would understand, but the sender says it is newer.
        bus.postMessage({ k: 'req', v: 7, from: 'ghost', to: 'tab-1', id: 1, method: 'client.list', args: [] });
        await waitFor(() => a.upgrades.length === 1 && b.upgrades.length === 1, 'both tabs to retire');

        expect(a.upgrades).toEqual([{ protocol: 7, app: 0 }]);
        expect(b.upgrades).toEqual([{ protocol: 7, app: 0 }]);
        await pause(20);
        expect(heard.filter((m) => m.to === 'ghost')).toEqual([]);
      });

      it('a kind of message that does not exist yet retires those who hear it', async () => {
        const { openTab, bus } = pair();
        const a = openTab();
        await a.remote.client.list();
        bus.postMessage({ k: 'quorum-vote', v: PROTOCOL_VERSION + 1, term: 4 });
        await waitFor(() => a.upgrades.length === 1, 'the tab to retire');
        expect(a.upgrades).toEqual([{ protocol: PROTOCOL_VERSION + 1, app: 0 }]);
      });

      it('a shutdown from the future is obeyed once the control record agrees, without retiring', async () => {
        const { env, openTab, bus } = pair();
        const a = openTab();
        await a.remote.client.list();
        const closed: string[] = [];
        a.remote.onClosed((reason) => closed.push(reason));

        // Nobody raised the generation: the message alone changes nothing.
        bus.postMessage({ k: 'shutdown', v: 7, gen: 1, extra: { not: 'understood' } });
        await pause(30);
        expect(closed).toEqual([]);
        expect(await a.remote.client.list()).toEqual([]);

        await env.control.update('db', (r) => ({ ...r, generation: r.generation + 1 }));
        bus.postMessage({ k: 'shutdown', v: 7, gen: 1 });
        await waitFor(() => closed.length === 1, 'the tab to shut down');
        expect(closed).toEqual(['shutdown']);
        expect(a.upgrades).toEqual([]);
      });

      it('a hello from the future is read for its versions and nothing else', async () => {
        const { openTab, bus, heard } = pair();
        const a = openTab();
        await a.remote.client.list();
        heard.length = 0;
        bus.postMessage({ k: 'hello', v: 7, app: 5, from: { no: 'longer a string' } });
        await waitFor(() => a.upgrades.length === 1, 'the tab to retire');
        expect(a.upgrades).toEqual([{ protocol: 7, app: 5 }]);
        // The leader did not answer it as it would a hello it understood.
        await pause(20);
        expect(heard).toEqual([]);
      });

      it('a request from older code is not executed, and its sender is told who is here', async () => {
        const { openTab, bus, heard } = pair();
        const a = openTab();
        await a.remote.client.list();
        heard.length = 0;

        // Code from before versioning: no `v` at all.
        bus.postMessage({ k: 'req', from: 'ghost', to: 'tab-1', id: 1, method: 'client.list', args: [] });
        await waitFor(() => heard.length > 0, 'an answer');
        expect(heard).toEqual([{ k: 'leader', v: PROTOCOL_VERSION, gen: 0, app: 0, id: 'tab-1' }]);
        expect(a.upgrades).toEqual([]);
        expect(await a.remote.client.list()).toEqual([]);
      });

      it('an unknown kind at our own version is reported, not swallowed', async () => {
        const { openTab, bus } = pair();
        const a = openTab();
        await a.remote.client.list();
        const warnings: unknown[][] = [];
        const original = console.warn;
        console.warn = (...args: unknown[]) => warnings.push(args);
        try {
          bus.postMessage({ k: 'mystery', v: PROTOCOL_VERSION });
          bus.postMessage('not even an object');
          await pause(20);
        } finally {
          console.warn = original;
        }
        expect(warnings.map((w) => String(w[0]))).toEqual([
          expect.stringContaining('unknown bus message kind "mystery"'),
          expect.stringContaining('malformed'),
        ]);
        expect(a.upgrades).toEqual([]);
        expect(await a.remote.client.list()).toEqual([]);
      });

      it('a request that reaches a leader which has stepped down is answered', async () => {
        const { openTab, bus, heard } = pair();
        const a = openTab();
        await a.remote.client.list();
        bus.postMessage({ k: 'hello', v: PROTOCOL_VERSION, app: 1, from: 'ghost' });
        await waitFor(() => a.upgrades.length === 1, 'the leader to retire');
        heard.length = 0;

        bus.postMessage({ k: 'req', v: PROTOCOL_VERSION, from: 'ghost', to: 'tab-1', id: 9, method: 'client.list', args: [] });
        await waitFor(() => heard.length > 0, 'an answer');
        expect(heard[0]).toMatchObject({ k: 'res', to: 'ghost', id: 9, ok: false, error: { name: 'UpgradeRequiredError' } });
      });
    });

    it('rejects an app version that is not a whole number', () => {
      const port = { postMessage: () => {}, addEventListener: () => {} };
      const env = { port, locks: { request: async () => {} }, createChannel: () => ({ ...port, close: () => {} }) };
      for (const bad of [-1, 1.5, Number.NaN]) {
        expect(() => serveTributaryWorker(() => ({ db: new PGlite(), server: new FakeServer() }), { appVersion: bad }, env))
          .toThrow('appVersion');
      }
    });
  });
  describe('ending a session', () => {
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const waitLong = async (check: () => boolean, what: string) => {
      for (let i = 0; i < 3000; i++) {
        if (check()) return;
        await pause(5);
      }
      throw new Error(`timed out waiting for ${what}`);
    };

    let dirs: string[] = [];
    let onDevice: FakeTab[] = [];

    afterEach(async () => {
      await Promise.all(onDevice.map((tab) => Promise.race([tab.remote.close().catch(() => {}), pause(2000)])));
      onDevice = [];
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
      dirs = [];
    });

    /**
     * One site on one device, with its database on disk. `log` records, in
     * order, every time a tab's worker opens the database and every time one
     * deletes it; `live` holds the tabs whose worker has it open right now.
     */
    function device(options: { destroy?: boolean; server?: FakeServer } = {}) {
      const env = new FakeWorkerEnvironment();
      const dir = mkdtempSync(join(tmpdir(), 'tributary-session-'));
      dirs.push(dir);
      const server = options.server ?? new FakeServer();
      const log: string[] = [];
      const live = new Set<string>();
      const state = { blocked: false, destroyedWhileOpen: false };
      let n = 0;
      const open = (label = `tab-${n + 1}`, build: { app?: number } = {}) => {
        n++;
        const tab = env.spawn({ name: 'db', config: null }, () => {
          log.push(`open ${label}`);
          const db = new PGlite(dir);
          live.add(label);
          const close = db.close.bind(db);
          db.close = async () => {
            await close();
            live.delete(label);
          };
          return { db, server, sync: FAST };
        }, {
          appVersion: build.app,
          destroy: options.destroy === false ? undefined : async () => {
            log.push(`destroy ${label}`);
            if (live.size > 0) state.destroyedWhileOpen = true;
            if (state.blocked) throw new Error('still open elsewhere');
            rmSync(dir, { recursive: true, force: true });
            mkdirSync(dir);
          },
        });
        tabs.push(tab);
        onDevice.push(tab);
        const closed: string[] = [];
        tab.remote.onClosed((reason) => closed.push(reason));
        return { ...tab, label, closed };
      };
      return { env, open, log, live, state, record: () => env.control.read('db') };
    }

    /** Put one row where a later leader can look for it. */
    async function writeRow(tab: FakeTab, key = newKey()) {
      const local = (await tab.remote.client.addWriteKey('app', key.privateKey)).local();
      await local.exec('CREATE TABLE t (id int)');
      await local.query('INSERT INTO t VALUES ($1)', [7]);
      return key;
    }

    describe('shutdownAll', () => {
      it('from a follower: closes every tab, and the database before it resolves', async () => {
        const { open, log, live, record } = device();
        const a = open('a');
        const b = open('b');
        const c = open('c');
        const key = await writeRow(a);
        expect(await b.remote.client.list()).toHaveLength(1);
        expect(await c.remote.client.list()).toHaveLength(1);
        expect([...live]).toEqual(['a']);

        await b.remote.shutdownAll();

        expect([...live]).toEqual([]);
        expect(await record()).toEqual({ generation: 1, destroyPending: false });
        await waitLong(() => a.closed.length > 0 && c.closed.length > 0, 'the other tabs to be told');
        expect(a.closed).toEqual(['shutdown']);
        expect(c.closed).toEqual(['shutdown']);
        // The tab that asked is not told what it already knows.
        expect(b.closed).toEqual([]);
        await expect(a.remote.client.list()).rejects.toBeInstanceOf(ShutdownError);
        await expect(c.remote.client.list()).rejects.toBeInstanceOf(ShutdownError);
        await expect(b.remote.client.list()).rejects.toThrow(/closed/);
        // Nobody took the database over.
        await pause(50);
        expect(log).toEqual(['open a']);
        expect([...live]).toEqual([]);

        // The data was kept: a tab opened afterwards finds it.
        const d = open('d');
        const local = (await d.remote.client.get('app', key.id))!.local();
        expect((await local.query('SELECT id FROM t')).rows).toEqual([{ id: 7 }]);
        expect(log).toEqual(['open a', 'open d']);
        expect(d.closed).toEqual([]);
      });

      it('from the leader: closes its own database and every other tab', async () => {
        const { open, log, live } = device();
        const a = open('a');
        const b = open('b');
        await writeRow(a);
        expect(await b.remote.client.list()).toHaveLength(1);

        await a.remote.shutdownAll();

        expect([...live]).toEqual([]);
        await waitLong(() => b.closed.length > 0, 'the follower to be told');
        expect(b.closed).toEqual(['shutdown']);
        await pause(50);
        expect(log).toEqual(['open a']);
        // Closing again afterwards is harmless.
        await a.remote.close();
        await b.remote.close();
      });

      it('fails a call another tab has in flight with ShutdownError', async () => {
        /** Writes take a while to reach the server. */
        class SlowServer extends FakeServer {
          slow = false;
          override async storeBlob(...args: Parameters<FakeServer['storeBlob']>) {
            if (this.slow) await pause(300);
            return super.storeBlob(...args);
          }
        }
        const server = new SlowServer();
        const { open, live } = device({ server });
        const a = open('a');
        const b = open('b');
        const c = open('c');
        const key = newKey();
        const stream = await c.remote.client.addWriteKey('app', key.privateKey);
        await stream.exec('CREATE TABLE note (id int)');
        expect(await b.remote.client.list()).toHaveLength(1);
        expect(a.remote.leader?.self).toBe(true);
        server.slow = true;
        const write = stream.exec('INSERT INTO note VALUES (1)');
        write.catch(() => {});
        await pause(50);

        await b.remote.shutdownAll();
        // The tab that was waiting is told at once; whether the write reached
        // the server is for it to find out after reloading.
        await expect(write).rejects.toBeInstanceOf(ShutdownError);
        expect([...live]).toEqual([]);
      });

      it('a tab that hears nothing cannot open the database when the lock reaches it', async () => {
        const { open, log, live } = device();
        const a = open('a');
        const b = open('b');
        await writeRow(a);
        expect(await b.remote.client.list()).toHaveLength(1);
        b.deafen();

        await a.remote.shutdownAll();

        // Tab b was next in line for the leader lock and never got the message.
        await waitLong(() => b.closed.length > 0, 'the deaf tab to find out');
        expect(b.closed).toEqual(['shutdown']);
        await expect(b.remote.client.list()).rejects.toBeInstanceOf(ShutdownError);
        expect(log).toEqual(['open a']);
        expect([...live]).toEqual([]);
      });

      it('says so when a leader that hears nothing keeps the database open', async () => {
        const { open, live } = device();
        const a = open('a');
        const b = open('b');
        await writeRow(a);
        expect(await b.remote.client.list()).toHaveLength(1);
        a.deafen();

        const error = await b.remote.shutdownAll({ timeoutMs: 100 }).catch((e) => e);
        expect(error).toBeInstanceOf(ShutdownIncompleteError);
        expect(error.code).toBe('timeout');
        expect([...live]).toEqual(['a']);
        // The tab that asked is closed all the same.
        await expect(b.remote.client.list()).rejects.toThrow(/closed/);
      });

      it('a tab that read the record just before it changed is turned away by the new leader', async () => {
        const { env, open, log } = device();
        const a = open('a');
        await writeRow(a);

        // Tab n starts, reads generation 0, and stalls before joining.
        const read = env.control.read;
        let stall: (() => void) | null = null;
        env.control.read = async (name) => {
          const record = await read(name);
          await new Promise<void>((resume) => (stall = resume));
          return record;
        };
        const n = open('n');
        await waitLong(() => stall !== null, 'tab n to read the record');
        env.control.read = read;
        const early = n.remote.client.list();
        early.catch(() => {});

        // Meanwhile the session ends and a tab of the next generation leads.
        await a.remote.shutdownAll();
        const d = open('d');
        expect(await d.remote.client.list()).toHaveLength(1);

        stall!();
        await waitLong(() => n.closed.length > 0, 'the stale tab to be shut down');
        expect(n.closed).toEqual(['shutdown']);
        await expect(early).rejects.toBeInstanceOf(ShutdownError);
        // The current leader is unaffected.
        expect(await d.remote.client.list()).toHaveLength(1);
        expect(d.closed).toEqual([]);
        expect(log).toEqual(['open a', 'open d']);
      });

      it('two tabs ending the session at once both succeed', async () => {
        const { open, live, record } = device();
        const a = open('a');
        const b = open('b');
        const c = open('c');
        await writeRow(a);
        expect(await c.remote.client.list()).toHaveLength(1);
        expect(await b.remote.client.list()).toHaveLength(1);

        await Promise.all([b.remote.shutdownAll(), c.remote.shutdownAll()]);
        expect([...live]).toEqual([]);
        expect((await record()).generation).toBe(2);
        await waitLong(() => a.closed.length > 0, 'the leader to be told');
      });

      it('shuts down a tab retired by a newer build, and a retired tab can end the session', async () => {
        const { open, live } = device();
        const old = open('old', { app: 0 });
        await writeRow(old);
        const newer = open('new', { app: 1 });
        await waitLong(() => !!newer.remote.leader?.self, 'the newer tab to lead');
        expect(old.remote.upgradeRequired).not.toBeNull();

        const older = open('older', { app: 0 });
        await waitLong(() => older.remote.upgradeRequired !== null, 'the second old tab to retire');

        // A retired tab signs out: the newer tab's database is closed too.
        await older.remote.shutdownAll();
        expect([...live]).toEqual([]);
        await waitLong(() => old.closed.length > 0 && newer.closed.length > 0, 'both other tabs to be told');
        expect(old.closed).toEqual(['shutdown']);
        expect(newer.closed).toEqual(['shutdown']);
      });
    });

    describe('destroy', () => {
      it('from a follower: deletes the data once, with the database closed everywhere', async () => {
        const { open, log, live, state, record } = device();
        const a = open('a');
        const b = open('b');
        const c = open('c');
        await writeRow(a);
        expect(await b.remote.client.list()).toHaveLength(1);
        expect(await c.remote.client.list()).toHaveLength(1);

        await b.remote.destroy();

        expect(log.filter((entry) => entry.startsWith('destroy'))).toHaveLength(1);
        expect(log[0]).toBe('open a');
        expect(state.destroyedWhileOpen).toBe(false);
        expect([...live]).toEqual([]);
        expect(await record()).toEqual({ generation: 1, destroyPending: false });
        await waitLong(() => a.closed.length > 0 && c.closed.length > 0, 'the other tabs to be told');
        expect(a.closed).toEqual(['shutdown']);
        expect(c.closed).toEqual(['shutdown']);
        await pause(50);
        expect(log).toHaveLength(2);

        // A tab opened afterwards starts from nothing.
        const d = open('d');
        expect(await d.remote.client.list()).toEqual([]);
        expect(log).toHaveLength(3);
        expect(log[2]).toBe('open d');
      });

      it('from the leader: closes its database, then deletes it', async () => {
        const { open, log, state, record } = device();
        const a = open('a');
        const b = open('b');
        await writeRow(a);
        expect(await b.remote.client.list()).toHaveLength(1);

        await a.remote.destroy();

        expect(log).toEqual(['open a', 'destroy a']);
        expect(state.destroyedWhileOpen).toBe(false);
        expect(await record()).toEqual({ generation: 1, destroyPending: false });
        await waitLong(() => b.closed.length > 0, 'the follower to be told');
        const d = open('d');
        expect(await d.remote.client.list()).toEqual([]);
      });

      it('interrupted after it was recorded: the next tab to open deletes before opening', async () => {
        const { env, open, log, record } = device();
        const a = open('a');
        await writeRow(a);
        // The tab that asked recorded the request and died before doing more.
        await a.remote.close();
        await env.control.update('db', (r) => ({ generation: r.generation + 1, destroyPending: true }));

        const d = open('d');
        expect(await d.remote.client.list()).toEqual([]);
        expect(log).toEqual(['open a', 'destroy d', 'open d']);
        expect(await record()).toEqual({ generation: 1, destroyPending: false });
        expect(d.closed).toEqual([]);
      });

      it('interrupted after it was recorded: a surviving stale tab deletes, and does not open', async () => {
        const { env, open, log, live, record } = device();
        const a = open('a');
        const b = open('b');
        await writeRow(a);
        expect(await b.remote.client.list()).toHaveLength(1);
        await env.control.update('db', (r) => ({ generation: r.generation + 1, destroyPending: true }));
        // The leader's tab goes away; nobody was ever told anything.
        a.kill();
        live.delete('a');

        await waitLong(() => b.closed.length > 0, 'the surviving tab to shut down');
        expect(b.closed).toEqual(['shutdown']);
        expect(log).toEqual(['open a', 'destroy b']);
        expect(await record()).toEqual({ generation: 1, destroyPending: false });
      });

      it('that cannot delete says so, stays pending, and nobody opens the database until it succeeds', async () => {
        const { open, log, live, state, record } = device();
        const a = open('a');
        const b = open('b');
        const key = await writeRow(a);
        expect(await b.remote.client.list()).toHaveLength(1);
        state.blocked = true;

        const error = await b.remote.destroy().catch((e) => e);
        expect(error).toBeInstanceOf(ShutdownIncompleteError);
        expect(error.code).toBe('destroy-failed');
        expect(error.message).toMatch(/still open elsewhere/);
        expect(await record()).toEqual({ generation: 1, destroyPending: true });
        expect([...live]).toEqual([]);

        // A tab opened now tries again, fails, and is refused the database.
        const d = open('d');
        await waitLong(() => d.closed.length > 0, 'the new tab to be refused');
        expect(d.closed).toEqual(['destroy-failed']);
        await expect(d.remote.client.list()).rejects.toBeInstanceOf(ShutdownError);
        expect(log.filter((entry) => entry.startsWith('open'))).toEqual(['open a']);

        // Once the obstacle is gone the next tab deletes, then opens.
        state.blocked = false;
        const e = open('e');
        expect(await e.remote.client.list()).toEqual([]);
        expect(await e.remote.client.get('app', key.id)).toBeUndefined();
        expect(log.slice(-2)).toEqual(['destroy e', 'open e']);
        expect(await record()).toEqual({ generation: 1, destroyPending: false });
      });

      it('is refused when the worker was served without a destroy option, and changes nothing for others', async () => {
        const { open, live, record } = device({ destroy: false });
        const a = open('a');
        const b = open('b');
        await writeRow(a);
        expect(await b.remote.client.list()).toHaveLength(1);

        await expect(b.remote.destroy()).rejects.toThrow(/destroy option/);
        expect(await record()).toEqual({ generation: 0, destroyPending: false });
        expect([...live]).toEqual(['a']);
        expect(await a.remote.client.list()).toHaveLength(1);
        expect(a.closed).toEqual([]);
      });

      it('is refused on a tab retired by a newer build', async () => {
        const { open, record } = device();
        const old = open('old', { app: 0 });
        await writeRow(old);
        const newer = open('new', { app: 1 });
        await waitLong(() => !!newer.remote.leader?.self, 'the newer tab to lead');

        await expect(old.remote.destroy()).rejects.toBeInstanceOf(UpgradeRequiredError);
        expect(await record()).toEqual({ generation: 0, destroyPending: false });
        expect(await newer.remote.client.list()).toHaveLength(1);
      });
    });
  });
});
