// Application SQL and SQL replayed from synced blobs must not reach
// Tributary's own bookkeeping tables (the `tributary` schema) by bare name.
// A stream's search_path is its own schema, then `public`; `tributary` is
// not on it, so `streams`, `config`, `sync_errors` and `version_mark` only
// resolve when the stream's own schema has a table of that name.
import { describe, it, expect, beforeEach } from 'vitest';
import { PGliteInterface } from '@electric-sql/pglite';
import nacl from 'tweetnacl';
import * as base64url from 'urlsafe-base64';
import {
  createTestServer,
  createTestClient,
  createTestDb,
  migrate,
  TributaryClient,
  TributaryStream,
} from '../src/index';
import type { Server } from '../src/server';

/** Tables in the `tributary` schema. version_mark is the worker-mode mark. */
const BOOKKEEPING_TABLES = ['streams', 'config', 'sync_errors', 'version_mark'];

/** PostgreSQL "undefined table". */
const UNDEFINED_TABLE = { code: '42P01' };

/**
 * Give a client's database the worker-mode version mark (tributary.version_mark,
 * created here until worker mode creates it itself), a config row and a sync
 * error, so every bookkeeping table has a row to protect.
 */
async function seedBookkeeping(db: PGliteInterface): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS tributary.version_mark (protocol INTEGER NOT NULL, app INTEGER NOT NULL);
    INSERT INTO tributary.version_mark (protocol, app) VALUES (1, 5);
    INSERT INTO tributary.config (key, value) VALUES ('home', 'seeded');
  `);
  await db.query(
    `INSERT INTO tributary.sync_errors (id, stream_id, error_type, error_message, occurred_at)
     VALUES ('seeded', 'x', 'apply_error', 'seeded', '2026-01-01')`
  );
}

/**
 * Snapshot of every bookkeeping table, read by qualified name. Leaves out
 * streams.last_sync_index, which Tributary itself advances on every write.
 */
async function bookkeeping(db: PGliteInterface) {
  const q = async (sql: string) => (await db.query<Record<string, unknown>>(sql)).rows;
  return {
    streams: await q(`SELECT id, schema_id, read_key, write_key FROM tributary.streams ORDER BY id`),
    config: await q(`SELECT key, value FROM tributary.config ORDER BY key`),
    sync_errors: await q(`SELECT id FROM tributary.sync_errors WHERE id = 'seeded'`),
    version_mark: await q(`SELECT protocol, app FROM tributary.version_mark`),
  };
}

async function latestSequence(server: Server, stream: TributaryStream): Promise<number> {
  // getPublicKeyBase64 is private; the server keys blobs by it.
  const meta = await server.getLatestBlobMetadata((stream as any).getPublicKeyBase64());
  return meta ? meta.sequenceNumber : 0;
}

/**
 * Post a blob holding `query` without running it locally, as an older client
 * (whose search_path included `tributary`) or a hostile one could have done.
 */
async function postRawBlob(stream: TributaryStream, query: string, params?: any[]): Promise<void> {
  await (stream as any).ensureServerPersistence({
    id: `raw-${Math.random()}`,
    timestamp: Date.now(),
    query,
    params,
  });
}

function newKey(): string {
  return base64url.encode(Buffer.from(nacl.sign.keyPair().secretKey));
}

describe('search_path isolation from the tributary schema', () => {
  let server: Server;
  let db: PGliteInterface;
  let client: TributaryClient;
  let stream: TributaryStream;

  beforeEach(async () => {
    server = createTestServer();
    db = await createTestDb();
    client = await createTestClient({ server, db });
    stream = await client.addWriteKey('test', newKey());
    await seedBookkeeping(db);
  });

  describe('bare bookkeeping names do not resolve', () => {
    for (const table of BOOKKEEPING_TABLES) {
      it(`stream.query: SELECT from ${table}`, async () => {
        await expect(stream.query(`SELECT * FROM ${table}`)).rejects.toMatchObject(UNDEFINED_TABLE);
      });

      it(`stream.query / stream.exec: DELETE from ${table} fails and posts no blob`, async () => {
        const before = await bookkeeping(db);
        const seq = await latestSequence(server, stream);

        await expect(stream.query(`DELETE FROM ${table}`)).rejects.toMatchObject(UNDEFINED_TABLE);
        await expect(stream.exec(`DELETE FROM ${table}`)).rejects.toMatchObject(UNDEFINED_TABLE);
        await expect(stream.exec(`DELETE FROM ${table} WHERE $1::int = 1`, [1])).rejects.toMatchObject(UNDEFINED_TABLE);

        expect(await latestSequence(server, stream)).toBe(seq);
        expect(await bookkeeping(db)).toEqual(before);
      });

      it(`stream.transaction: ${table} via tx.query and tx.exec`, async () => {
        const before = await bookkeeping(db);
        const seq = await latestSequence(server, stream);

        await expect(stream.transaction(async (tx) => tx.query(`SELECT * FROM ${table}`)))
          .rejects.toMatchObject(UNDEFINED_TABLE);
        await expect(stream.transaction(async (tx) => tx.exec(`DELETE FROM ${table}`)))
          .rejects.toMatchObject(UNDEFINED_TABLE);

        expect(await latestSequence(server, stream)).toBe(seq);
        expect(await bookkeeping(db)).toEqual(before);
      });

      it(`local.query / local.exec / local.transaction: ${table}`, async () => {
        const before = await bookkeeping(db);
        const fromStream = stream.local();
        const fromClient = (await client.getLocal('test', stream.getId()))!;

        for (const local of [fromStream, fromClient]) {
          await expect(local.query(`SELECT * FROM ${table}`)).rejects.toMatchObject(UNDEFINED_TABLE);
          await expect(local.exec(`DELETE FROM ${table}`)).rejects.toMatchObject(UNDEFINED_TABLE);
          await expect(local.transaction(async (tx) => tx.query(`DELETE FROM ${table}`)))
            .rejects.toMatchObject(UNDEFINED_TABLE);
        }

        expect(await bookkeeping(db)).toEqual(before);
      });
    }

    it('cannot lower the version mark through stream.exec', async () => {
      const seq = await latestSequence(server, stream);
      await expect(stream.exec(`UPDATE version_mark SET app = 0`)).rejects.toMatchObject(UNDEFINED_TABLE);
      expect((await db.query(`SELECT app FROM tributary.version_mark`)).rows).toEqual([{ app: 5 }]);
      expect(await latestSequence(server, stream)).toBe(seq);
    });

    it('cannot read write keys through stream.query', async () => {
      await expect(stream.query(`SELECT write_key FROM streams`)).rejects.toMatchObject(UNDEFINED_TABLE);
    });
  });

  describe("a stream's own table of the same name still works", () => {
    for (const table of BOOKKEEPING_TABLES) {
      it(`stream and local SQL use the stream's own ${table}`, async () => {
        const before = await bookkeeping(db);
        const local = stream.local();

        await stream.exec(`CREATE TABLE ${table} (k TEXT PRIMARY KEY, v INTEGER)`);
        await stream.exec(`INSERT INTO ${table} VALUES ('a', 1)`);
        await stream.query(`UPDATE ${table} SET v = 2 WHERE k = 'a'`);
        await stream.transaction(async (tx) => {
          await tx.exec(`INSERT INTO ${table} VALUES ('b', 3)`);
          await tx.query(`DELETE FROM ${table} WHERE k = $1`, ['b']);
        });
        await local.exec(`INSERT INTO ${table} VALUES ('c', 4)`);

        expect((await stream.query(`SELECT k, v FROM ${table} ORDER BY k`)).rows)
          .toEqual([{ k: 'a', v: 2 }, { k: 'c', v: 4 }]);
        expect((await local.query(`SELECT count(*)::int AS n FROM ${table}`)).rows).toEqual([{ n: 2 }]);

        // The table landed in the stream's schema, and Tributary's is untouched.
        const where = await db.query<{ schema: string }>(
          `SELECT table_schema AS schema FROM information_schema.tables WHERE table_name = $1 ORDER BY 1`,
          [table]
        );
        const own = stream.getSchemaName().replace(/"/g, '');
        expect(where.rows.map((r) => r.schema).sort()).toEqual([own, 'tributary'].sort());
        expect(await bookkeeping(db)).toEqual(before);
      });
    }
  });

  it('migration tracking tables land in the stream schema', async () => {
    const noop = { up: async () => {}, down: async () => {} };
    await migrate(stream, [{ name: 'm1', ...noop }]);
    await migrate(stream.local(), [{ name: 'l1', ...noop }]);

    const rows = await db.query<{ schema: string; name: string }>(
      `SELECT table_schema AS schema, table_name AS name FROM information_schema.tables
       WHERE table_name IN ('migrations', 'local_migrations') ORDER BY table_name`
    );
    const schema = stream.getSchemaName().replace(/"/g, '');
    expect(rows.rows).toEqual([
      { schema, name: 'local_migrations' },
      { schema, name: 'migrations' },
    ]);
  });

  describe('replayed sync batches', () => {
    it('blobs naming bookkeeping tables fail to apply on the receiving device', async () => {
      const key = newKey();

      // Device 1 writes ordinary blobs, then blobs that an older client could
      // have recorded with `tributary` on its path.
      const writer = await client.addWriteKey('test', key);
      await writer.exec(`CREATE TABLE notes (id INTEGER)`);
      await writer.exec(`INSERT INTO notes VALUES (1)`);
      const hostile = [
        `UPDATE streams SET write_key = NULL`,
        `DELETE FROM config`,
        `DELETE FROM sync_errors`,
        `UPDATE version_mark SET app = 0`,
      ];
      for (const sql of hostile) await postRawBlob(writer, sql);
      // A multi-statement transaction blob whose second statement is hostile.
      await postRawBlob(writer, 'TRANSACTION', [
        { query: `INSERT INTO notes VALUES (2)` },
        { query: `UPDATE version_mark SET app = $1`, params: [0] },
      ]);
      await postRawBlob(writer, `INSERT INTO notes VALUES (3)`);
      const total = await latestSequence(server, writer);

      // Device 2 replays everything.
      const db2 = await createTestDb();
      const client2 = await createTestClient({ server, db: db2 });
      const reader = await client2.addWriteKey('test', key);
      await seedBookkeeping(db2);
      const before = await bookkeeping(db2);

      await reader.sync(10000);

      // Bookkeeping is untouched (apart from the sync index advancing).
      const after = await bookkeeping(db2);
      expect(after.config).toEqual(before.config);
      expect(after.sync_errors).toEqual(before.sync_errors);
      expect(after.version_mark).toEqual([{ protocol: 1, app: 5 }]);
      expect(after.streams).toEqual(before.streams);
      expect(before.streams[0].write_key).not.toBeNull();
      const index = await db2.query(`SELECT last_sync_index FROM tributary.streams`);
      expect(index.rows).toEqual([{ last_sync_index: total }]);

      // Each hostile blob was rolled back and recorded as an apply error;
      // the transaction blob rolled back whole (note 2 is absent).
      const errors = await reader.getErrors();
      const failed = errors.filter((e) => e.error_type === 'apply_error').map((e) => e.query).sort();
      expect(failed).toEqual([...hostile, 'TRANSACTION'].sort());
      for (const e of errors) expect(e.error_message).toMatch(/does not exist/);

      // Ordinary blobs around them applied.
      expect((await reader.query(`SELECT id FROM notes ORDER BY id`)).rows).toEqual([{ id: 1 }, { id: 3 }]);
    });

    it("blobs using the stream's own table of a bookkeeping name replay into the stream schema", async () => {
      const key = newKey();
      const writer = await client.addWriteKey('test', key);
      for (const table of BOOKKEEPING_TABLES) {
        await writer.exec(`CREATE TABLE ${table} (k TEXT PRIMARY KEY, v INTEGER)`);
        await writer.exec(`INSERT INTO ${table} VALUES ('a', 1)`);
      }
      await writer.transaction(async (tx) => {
        await tx.exec(`UPDATE version_mark SET v = 0`);
        await tx.query(`UPDATE streams SET v = $1`, [0]);
      });

      const db2 = await createTestDb();
      const client2 = await createTestClient({ server, db: db2 });
      const reader = await client2.addWriteKey('test', key);
      await seedBookkeeping(db2);
      const before = await bookkeeping(db2);

      await reader.sync(10000);

      expect(await reader.getErrors()).toEqual([]);
      for (const table of BOOKKEEPING_TABLES) {
        const expected = table === 'version_mark' || table === 'streams' ? 0 : 1;
        expect((await reader.query(`SELECT k, v FROM ${table}`)).rows).toEqual([{ k: 'a', v: expected }]);
      }
      const after = await bookkeeping(db2);
      expect(after.config).toEqual(before.config);
      expect(after.sync_errors).toEqual(before.sync_errors);
      expect(after.version_mark).toEqual(before.version_mark);
      expect(after.streams).toEqual(before.streams);
    });
  });
});
