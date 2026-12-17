// Main entry point for tributary-client
export { TributaryClient } from './tributaryClient.js';
export { TributaryStream } from './tributaryStream.js';
export { TributaryLocal } from './tributaryLocal.js';
export { TributaryServer, UnauthorizedError } from './tributaryServer.js';
export { FakeServer } from './fakeServer.js';
export { createTestServer, createTestClient, createTestDb } from './testUtils.js';
export type { Server, BlobMetadata, BlobData, ArrowBlob, ObjectBlobMetadata } from './server.js';
export { TributaryBlob } from './tributaryBlob.js';
export { SyncRequiredError } from './tributaryStream.js';
export type { SyncStatus, SyncError } from './tributaryStream.js';
export type { StreamStorageEstimate, QuotaEstimate } from './storage.js';
export { estimateStreamStorageBytes, estimateQuota, isStoragePersistent, requestPersistentStorage, queryPersistentStoragePermission } from './storage.js';
export { computeHash } from './hashUtils.js';
export { deriveAuthKey, deriveStreamSeed, deriveStorageKey } from './kdf.js';
export { EncryptedIdbFs, FlushOnCloseIdbFs, createEncryptedIdbfs, encryptBlob, decryptBlob } from './encryptedIdbFs.js';
export {
  createNodeFileReader,
  createBrowserFileReader,
  createDragAndDropFileReader,
  createStringFileReader
} from './fileUtils.js';
export { migrate, hasMigration } from './migrations.js';
export type { Migration, MigratableDb, MigrateOptions } from './migrations.js';
export { createLogger } from './logger.js';
export type {
  TributaryClientApi, TributaryStreamApi, TributaryLocalApi, TributaryBlobApi, TransactionApi, QueryResults,
} from './api.js';
export * from './worker/index.js';
