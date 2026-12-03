// Utility functions for tests
import { PGlite, PGliteInterface } from '@electric-sql/pglite';
import { Server } from './server.js';
import { FakeServer } from './fakeServer.js';
import { TributaryServer } from './tributaryServer.js';
import { TributaryClient } from './tributaryClient.js';
import { ObjectStoreServer } from './objectStoreServer.js';
import { S3ObjectStore } from './s3ObjectStore.js';
import { FakeS3 } from './fakeS3.js';
import { info } from './logger.js';

let s3PrefixCounter = 0;

/**
 * Creates an ObjectStoreServer on an S3ObjectStore backed by an isolated,
 * in-memory FakeS3 service.
 */
export function createFakeS3Server(): ObjectStoreServer {
  const s3 = new FakeS3({ bucket: 'tributary-test', accessKeyId: 'test-access-key' });
  return new ObjectStoreServer(new S3ObjectStore({
    endpoint: s3.endpoint,
    bucket: 'tributary-test',
    accessKeyId: 'test-access-key',
    secretAccessKey: 'test-secret-key',
    fetch: s3.fetch,
  }));
}

/**
 * Creates an ObjectStoreServer on a real S3-compatible bucket, configured via
 * TRIBUTARY_TEST_S3_{ENDPOINT,BUCKET,ACCESS_KEY_ID,SECRET_ACCESS_KEY,REGION}.
 * Each call gets its own key prefix so tests stay isolated.
 */
export function createRealS3Server(): ObjectStoreServer {
  const env = (name: string): string => {
    const value = process.env[`TRIBUTARY_TEST_S3_${name}`];
    if (!value) {
      throw new Error(`TRIBUTARY_TEST_S3_${name} must be set when TRIBUTARY_TEST_BACKEND=s3`);
    }
    return value;
  };
  return new ObjectStoreServer(new S3ObjectStore({
    endpoint: env('ENDPOINT'),
    bucket: env('BUCKET'),
    accessKeyId: env('ACCESS_KEY_ID'),
    secretAccessKey: env('SECRET_ACCESS_KEY'),
    region: process.env.TRIBUTARY_TEST_S3_REGION,
    prefix: `tributary-test/${Date.now()}-${process.pid}-${s3PrefixCounter++}/`,
  }));
}

/**
 * Creates a test server instance for use in tests
 * @returns Server instance. Defaults to FakeServer. TRIBUTARY_TEST_URL selects
 *   a real TributaryServer; TRIBUTARY_TEST_BACKEND=s3-fake selects the
 *   S3 backend on an in-memory fake S3, and TRIBUTARY_TEST_BACKEND=s3 selects
 *   the S3 backend on a real bucket.
 */
export function createTestServer(): Server {
  const testUrl = process.env.TRIBUTARY_TEST_URL;
  const testKey = process.env.TRIBUTARY_TEST_KEY;
  const backend = process.env.TRIBUTARY_TEST_BACKEND;

  if (backend === 's3-fake') {
    return createFakeS3Server();
  } else if (backend === 's3') {
    return createRealS3Server();
  } else if (testUrl) {
    // Return a real TributaryServer when TRIBUTARY_TEST_URL is set
    return new TributaryServer(testUrl, testKey);
  } else {
    // Return a FakeServer by default
    return new FakeServer();
  }
}

let encryptedDbCounter = 0;

/**
 * Create a PGlite instance for tests. When TRIBUTARY_TEST_ENCRYPTED is set,
 * returns a PGlite backed by EncryptedIdbFs.
 */
export async function createTestDb(): Promise<PGliteInterface> {
  if (process.env.TRIBUTARY_TEST_ENCRYPTED) {
    // @ts-ignore -- fake-indexeddb/auto types don't resolve under package.json "exports"
    await import('fake-indexeddb/auto');
    const nacl = await import('tweetnacl');
    const { EncryptedIdbFs } = await import('./encryptedIdbFs.js');
    const key = nacl.default.randomBytes(nacl.default.secretbox.keyLength);
    const dbName = `test-encrypted-${encryptedDbCounter++}`;
    info(`Creating encrypted PGlite database: ${dbName}`);
    return new PGlite({
      fs: new EncryptedIdbFs(dbName, key) as any,
    });
  }
  return new PGlite();
}

/**
 * Create a TributaryClient for tests. When TRIBUTARY_TEST_ENCRYPTED is set,
 * the client's PGlite is backed by EncryptedIdbFs.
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
