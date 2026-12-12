// Worker mode: the full tab → node → leader → host path, using real PGlite and
// FakeServer with in-memory stand-ins for ports, BroadcastChannel and Web Locks.
import { describe, it, expect, afterEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import nacl from 'tweetnacl';
import * as base64url from 'urlsafe-base64';
import {
  AUTH_REFRESH_EVENT, FakeServer, FakeWorkerEnvironment, LeaderChangedError, SYNC_PROGRESS_EVENT, SYNC_STATUS_EVENT,
  SyncRequiredError, TributaryClient, migrate,
  type FakeTab, type Migration, type ServeOptions, type SyncProgress, type SyncState, type SyncTuning,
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

    it('applies a local migration once when a tab and a companion both run it', async () => {
      const key = newKey();
      let ran = 0;
      const migrations: Migration[] = [{
        name: '001_cache',
        up: async (db) => {
          ran++;
          await db.exec('CREATE TABLE cache (k text)');
        },
        down: async (db) => { await db.exec('DROP TABLE cache'); },
      }];
      let companionDone: Promise<void> = Promise.resolve();
      let start!: () => void;
      const { openTab } = origin(new FakeServer(), {
        companion: async ({ client }) => {
          const stream = await client.addWriteKey('app', key.privateKey);
          start = () => { companionDone = migrate(stream.local(), migrations); };
        },
      });
      const a = openTab();
      const b = openTab();
      const localA = (await a.remote.client.get('app', key.id))!.local();
      const localB = (await b.remote.client.get('app', key.id))!.local();

      // The leader's companion, the leader's tab and a follower tab, all at once.
      start();
      await Promise.all([companionDone, migrate(localA, migrations), migrate(localB, migrations)]);

      expect(ran).toBe(1);
      expect((await localA.query('SELECT name FROM local_migrations')).rows).toEqual([{ name: '001_cache' }]);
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
      expect(remote.isClosed).toBe(false);
      await remote.close();
      expect(remote.isClosed).toBe(true);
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
});
