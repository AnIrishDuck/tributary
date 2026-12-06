/**
 * Public API shapes shared by the in-process classes (TributaryClient,
 * TributaryStream, TributaryLocal, TributaryBlob) and their worker-backed
 * proxies (see ./worker). Application code should depend on these interfaces
 * so it runs unchanged against either.
 */
import type { Results } from '@electric-sql/pglite';
import type { MigratableDb } from './migrations.js';
import type { SyncStatus, SyncError } from './tributaryStream.js';
import type { StreamStorageEstimate } from './storage.js';
import type { ObjectBlobMetadata } from './server.js';

export type QueryResults = Results<unknown>;

/** The handle passed to transaction callbacks. */
export interface TransactionApi {
  query(sql: string, params?: any[]): Promise<QueryResults>;
  exec(sql: string, params?: any[]): Promise<any>;
}

/** Local (non-synced) access to a stream's schema. */
export interface TributaryLocalApi extends MigratableDb {
  getFullTable(table: string): string;
  query(sql: string, params?: any[]): Promise<QueryResults>;
  exec(sql: string, params?: any[]): Promise<void>;
  transaction<T>(callback: (tx: any) => Promise<T>): Promise<T>;
}

/** Content-addressed encrypted blob storage for a stream. */
export interface TributaryBlobApi {
  upload(data: Uint8Array, domain?: string): Promise<string>;
  download(rootHash: string): Promise<Uint8Array>;
  getMetadata(rootHash: string): Promise<ObjectBlobMetadata | null>;
}

/** A synced stream. */
export interface TributaryStreamApi extends MigratableDb {
  getId(): string;
  getSchemaName(): string;
  getFullTable(table: string): string;
  estimateStorage(): Promise<StreamStorageEstimate>;
  local(): TributaryLocalApi;
  blob(): TributaryBlobApi;
  query(sql: string, params?: any[]): Promise<QueryResults>;
  exec(sql: string, params?: any[]): Promise<void>;
  transaction<T>(callback: (tx: any) => Promise<T>): Promise<T>;
  sync(max: number): Promise<SyncStatus>;
  getErrors(): Promise<SyncError[]>;
  clearErrors(): Promise<void>;
}

/** A collection of streams sharing one local database. */
export interface TributaryClientApi {
  addWriteKey(appId: string, key: string | Uint8Array): Promise<TributaryStreamApi>;
  getWriteKey(id: string): Promise<string | null>;
  list(): Promise<string[]>;
  get(appId: string, id: string): Promise<TributaryStreamApi | undefined>;
  getLocal(appId: string, id: string): Promise<TributaryLocalApi | undefined>;
  setHomeStream(streamId: string): Promise<void>;
  getHomeStream(): Promise<string | null>;
  sync(max?: number): Promise<Map<string, SyncStatus>>;
  getErrors(): Promise<SyncError[]>;
  clearErrors(): Promise<void>;
}
