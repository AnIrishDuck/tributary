// Utility functions for tests
import { PGlite, PGliteInterface } from '@electric-sql/pglite';
import { Server } from './server.js';
import { FakeServer } from './fakeServer.js';
import { TributaryServer } from './tributaryServer.js';
import { TributaryClient } from './tributaryClient.js';
import { info } from './logger.js';

/**
 * Creates a test server instance for use in tests
 * @returns Server instance (either FakeServer or TributaryServer)
 */
export function createTestServer(): Server {
  const testUrl = process.env.TRIBUTARY_TEST_URL;
  const testKey = process.env.TRIBUTARY_TEST_KEY;

  if (testUrl) {
    // Return a real TributaryServer when TRIBUTARY_TEST_URL is set
    return new TributaryServer(testUrl, testKey);
  } else {
    // Return a FakeServer by default
    return new FakeServer();
  }
}

let testDbCounter = 0;

/**
 * Which storage createTestDb() uses, selected by environment:
 *
 *   (default)                             in-memory PGlite
 *   TRIBUTARY_TEST_STORAGE=tomefs         tomefs over (fake) IndexedDB
 *   TRIBUTARY_TEST_STORAGE=tomefs-encrypted
 *   TRIBUTARY_TEST_ENCRYPTED=1            same as tomefs-encrypted
 *
 * TRIBUTARY_TEST_MAX_PAGES sets the tomefs cache size (in 8 KB pages); a
 * small value such as 64 forces constant eviction.
 */
function testStorageMode(): 'memory' | 'tomefs' | 'tomefs-encrypted' {
  if (process.env.TRIBUTARY_TEST_ENCRYPTED) return 'tomefs-encrypted';
  const mode = process.env.TRIBUTARY_TEST_STORAGE;
  if (mode === 'tomefs' || mode === 'tomefs-encrypted') return mode;
  return 'memory';
}

/**
 * Create a PGlite instance for tests. See testStorageMode() for how the
 * environment selects in-memory, tomefs or encrypted tomefs storage.
 */
export async function createTestDb(): Promise<PGliteInterface> {
  const mode = testStorageMode();
  if (mode === 'memory') {
    const db = new PGlite();
    openTestDbs.push({ db, release: async () => {} });
    return db;
  }

  // @ts-ignore -- fake-indexeddb/auto types don't resolve under package.json "exports"
  await import('fake-indexeddb/auto');
  const { createPreloadedPGliteFs, crashSafeStartParams } = await import('./tomefsStorage.js');
  const dbName = `test-${mode}-${process.pid}-${testDbCounter++}`;
  let encryptionKey: Uint8Array | undefined;
  if (mode === 'tomefs-encrypted') {
    const nacl = await import('tweetnacl');
    encryptionKey = nacl.default.randomBytes(nacl.default.secretbox.keyLength);
  }
  const maxPages = Number(process.env.TRIBUTARY_TEST_MAX_PAGES) || undefined;
  info(`Creating ${mode} PGlite database: ${dbName}`);
  const storage = await createPreloadedPGliteFs({ dbName, encryptionKey, maxPages });
  const db = new PGlite({ fs: storage.fs, startParams: crashSafeStartParams() });
  openTestDbs.push({
    db,
    release: async () => {
      storage.dispose();
      const { storageDatabaseName } = await import('./storageBackend.js');
      await new Promise<void>((resolve) => {
        const request = indexedDB.deleteDatabase(storageDatabaseName(dbName));
        request.onsuccess = request.onerror = request.onblocked = () => resolve();
      });
    },
  });
  return db;
}

const openTestDbs: Array<{ db: PGliteInterface; release: () => Promise<void> }> = [];

/** How many databases createTestDb() has handed out and not yet closed. */
export function testDbMark(): number {
  return openTestDbs.length;
}

/**
 * Close the databases createTestDb() created after `mark` (see
 * testDbMark) and free their storage. A PGlite instance holds roughly
 * 250 MB, so a test file that leaves one open per test needs gigabytes.
 */
export async function closeTestDbs(mark = 0): Promise<void> {
  for (const { db, release } of openTestDbs.splice(mark)) {
    try {
      if (!db.closed) await db.close();
    } catch {
      // Already closed, or closed mid-query by the test itself.
    }
    await release();
  }
}

/**
 * Create a TributaryClient for tests, backed by createTestDb() unless a db
 * is supplied.
 */
export async function createTestClient(options: {
  server: Server;
  db?: PGliteInterface;
  privateKey?: string | Uint8Array;
  collectionId?: string;
}): Promise<TributaryClient> {
  const db = options.db ?? await createTestDb();
  return new TributaryClient({ ...options, db });
}
