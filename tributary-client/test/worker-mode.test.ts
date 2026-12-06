// Worker mode: the full tab → node → leader → host path, using real PGlite and
// FakeServer with in-memory stand-ins for ports, BroadcastChannel and Web Locks.
import { describe, it, expect, afterEach } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import nacl from 'tweetnacl';
import * as base64url from 'urlsafe-base64';
import {
  FakeServer, FakeWorkerEnvironment, LeaderChangedError, SyncRequiredError, TributaryClient, migrate,
  type FakeTab, type HostContext, type Migration, type WorkerResources,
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

describe('worker mode', () => {
  let tabs: FakeTab[] = [];
  let opened = 0;

  /** A browser origin with one account: tabs share a server and a database name. */
  function origin(server = new FakeServer(), setup?: (ctx: HostContext) => any) {
    const env = new FakeWorkerEnvironment();
    const create = (): WorkerResources => {
      opened++;
      return { db: new PGlite(), server, setup };
    };
    return {
      server,
      openTab(): FakeTab {
        const tab = env.spawn({ name: 'db', config: null }, create);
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
      const { openTab } = origin(new FakeServer(), (ctx) => {
        ctx.handle('app.hang', () => new Promise(() => {}));
      });
      const a = openTab();
      const b = openTab();
      await b.remote.client.list();

      const hanging = b.remote.call('app.hang');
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
        const { openTab } = origin(new FakeServer(), async (ctx) => {
          const stream = await ctx.client.addWriteKey('app', key.privateKey);
          await stream.local().exec('CREATE TABLE t (id int)');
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

  describe('application hooks', () => {
    it('run app code next to the database and broadcast events to every tab', async () => {
      const gone: string[] = [];
      const { openTab } = origin(new FakeServer(), (ctx) => {
        let count = 0;
        ctx.handle('app.bump', async (clientId, by: number) => {
          count += by;
          ctx.emit('count', { count, by: clientId }, { sticky: true });
          ctx.emit('tick', count);
          return (await ctx.client.list()).length;
        });
        ctx.onClientGone((id) => gone.push(id));
      });
      const a = openTab();
      const b = openTab();

      const seenA: any[] = [];
      const seenB: any[] = [];
      a.remote.on('count', (p) => seenA.push(p));
      b.remote.on('count', (p) => seenB.push(p));

      expect(await a.remote.call('app.bump', 2)).toBe(0);
      expect(await b.remote.call('app.bump', 3)).toBe(0);
      await waitFor(() => seenA.length === 2 && seenB.length === 2, 'events');
      expect(seenA).toEqual(seenB);
      expect(seenA.map((p) => p.count)).toEqual([2, 5]);
      expect(seenA[0].by).not.toBe(seenA[1].by);

      // A tab that connects later is brought up to date with sticky events
      // only; transient ones are not replayed.
      const c = openTab();
      const seenC: any[] = [];
      const ticksC: any[] = [];
      c.remote.on('tick', (p) => ticksC.push(p));
      c.remote.on('count', (p) => seenC.push(p));
      await waitFor(() => seenC.length === 1, 'sticky replay');
      expect(seenC[0].count).toBe(5);
      expect(ticksC).toEqual([]);
      // Subscribing after the fact delivers the remembered value immediately.
      const late: any[] = [];
      c.remote.on('count', (p) => late.push(p));
      expect(late).toEqual(seenC);

      b.kill();
      await waitFor(() => gone.length === 1, 'client-gone notification');
      expect(gone[0]).toBe(seenA[1].by);
    });

    it('reports unknown methods and failed database start-up as errors', async () => {
      const { remote } = origin().openTab();
      await expect(remote.call('app.missing')).rejects.toThrow('unknown method');

      const env = new FakeWorkerEnvironment();
      const broken = env.spawn({ name: 'db', config: null }, () => {
        throw new Error('wrong storage key');
      });
      tabs.push(broken);
      await expect(broken.remote.client.list()).rejects.toThrow('wrong storage key');
    });
  });
});
