# tributary-client

Core TypeScript client library that wraps PGLite and ensures server persistence.

## Overview

The tributary-client library enables end-to-end encrypted database operations with guaranteed server persistence before local commits. It wraps PGLite to provide secure, synchronized database operations.

## Approach

Unlike traditional replication systems, tributary-client ensures that all write operations are persisted on the server before being committed locally. This approach provides stronger consistency guarantees and eliminates the possibility of data loss due to client failures.

For synchronization, the client tracks the last sync index directly in the local database to avoid replaying commands. This eliminates multiple sources of state and ensures consistency.

## Key Features

1. **Persistence Guarantees**: Write operations are sent to the server and confirmed before local commitment
2. **End-to-End Encryption**: All data is encrypted before transmission using tweetnacl
3. **PGLite Integration**: Seamless integration with PGLite for local database operations
4. **Sync State Management**: Sync progress tracked in local database to prevent command replay
5. **Conflict Resolution**: Handles network failures and conflict resolution automatically
6. **Cryptographic Signing**: All operations are cryptographically signed for authenticity

## Architecture

The client library implements a write-through cache pattern where:

1. Write operations are queued locally
2. Operations are sent to tributary-server with cryptographic signatures
3. Server confirms persistence before client commits locally
4. Read operations can be served from local PGLite instance
5. Sync state is tracked in a special `tributary.streams` table in the local database
6. Synchronization handles network disruptions gracefully

### Schemas

We extensively use postgres schemas and the search path to manage multiple
streams within the same database.

Schemas take the following format (each app has a unique `app_id` e.g.
`scribe`; the `app_id` must be a valid sql identifier and cannot contain a
`_`):

- `tributary`: internal key and sync state storage
- `[app_id]_[schema_id]`: materializes all the tables for the relevant stream

The `schema_id` is a unique identifier generated from the stream's public key using the following process:
1. Take the SHA-256 hash of the public key
2. Extract the first 16 hexadecimal characters as the initial schema ID
3. Check if this schema ID already exists in the database
4. If it exists, increment a counter and hash the public key combined with the counter until a unique schema ID is found
5. The final schema ID is guaranteed to be unique within the database

### Internal Schema

Tributary keeps all of its own local state under the `tributary` schema:

- `streams` - key and sequence tracking
  - `id` - stream identifier (derived from public key)
  - `schema_id` - unique schema identifier (derived from public key)
  - `read_key` - required. read key material for the stream. 
  - `write_key` - optional. only present if a write key has been given for the stream.
  - `last_sync_index` - optional. last sequence number from the server that has been
    persisted locally. if NULL, no stream entries have been processed.

## Security Model

### Key Management
- **Write Keys**: NaCl private keys used for signing messages
- **Read Keys**: NaCl private keys used for decrypting operations (can be derived from write keys by hashing the private key)

### Nonce Generation
ENSURE THAT NONCES ARE UNIQUELY AND CRYPTOGRAPHICALLY GENERATED FOR EACH MESSAGE!

Failure to properly generate unique nonces can compromise the security of the entire system.

## Installation

```bash
npm install tributary-client
```

## Usage

### Basic Setup

```typescript
import { TributaryClient, TributaryServer } from 'tributary-client';

const client = new TributaryClient({
  server: new TributaryServer('https://your-tributary-server.com'),
});

const data = client.addWriteKey('scribe', 'your-private-key-url-b64');
```

### Serverless Setup (S3-compatible bucket) — prototype

Instead of a tributary server, a client can talk directly to an S3-compatible
bucket (AWS S3, Cloudflare R2, Tigris, MinIO, ...):

```typescript
import { TributaryClient, ObjectStoreServer, S3ObjectStore } from 'tributary-client';

const store = new S3ObjectStore({
  endpoint: 'https://<account-id>.r2.cloudflarestorage.com',
  bucket: 'my-tributary',
  accessKeyId: '...',
  secretAccessKey: '...',
});

// Run once when the user configures a bucket: fails if the service does not
// enforce conditional writes, which stream consistency depends on.
await store.checkConditionalWriteSupport();

const client = new TributaryClient({ server: new ObjectStoreServer(store) });
```

How it maps onto the bucket:

- **Streams** are one object per entry at `streams/{pubkey}/{sequence}`. Appends
  use `PUT` with `If-None-Match: *`, so the first writer of a sequence number
  wins and everyone else gets a conflict, exactly like the hosted server.
- **Blobs** are one object per encrypted chunk under `blobs/{rootHash}/`, plus a
  manifest written once all chunks are present.
- **Account config** is one small object per entry under `config/`. The bucket
  credentials are the account.

Things to know:

- Signature, hash-chain and merkle-proof checks run in the client. Anyone with
  write credentials can bypass them, so write access means full trust; readers
  still verify the hash chain on sync.
- Used from a browser, the bucket needs a CORS policy allowing the app's origin,
  the `GET`, `PUT`, `HEAD` and `DELETE` methods, and the `Authorization`,
  `Content-Type`, `If-None-Match`, `Range`, `X-Amz-Date` and
  `X-Amz-Content-Sha256` request headers (plus `X-Amz-Security-Token` when
  using session credentials).
- Syncing fetches one object per stream entry (8 at a time), so replaying a
  long stream costs more requests than the hosted server's batch endpoint.
- The test suite runs this backend against an in-memory fake of the S3 API. It
  has not yet been exercised against a real provider; see Testing below.

`ObjectStoreServer` works on any `ObjectStore` (`putIfAbsent`, `get`, `list`,
...), so other storage services can be added by implementing that interface.

### Configuration Options

| Option | Type | Description |
|--------|------|-------------|
| `server` | Server | Server implementation (TributaryServer, ObjectStoreServer or FakeServer) |
| `db` | PGlite | Optional existing PGlite instance |

## API

The `TributaryClient` object exposes methods for listing and adding streams:

### list()
List all `TributaryStream` objects tracked locally

### addWriteKey(appId, key)
Add a stream with the given private write key and application ID, return the associated `TributaryStream`

### get(appId, id)
Get a `TributaryStream` given an application ID and url-base64 encoded stream ID, `undefined` if are not tracking that stream

### getLocal(appId, id)
Get a `TributaryLocal` given an application ID and url-base64 encoded stream ID, `undefined` if are not tracking that stream

## Stream API

The `TributaryStream` object exposes methods for database operations.

It sets the appropriate schema `search_path` before each operation to ensure that
they operate on the correct set of tables:

### query(query, params?)
Execute SQL query with persistence guarantee

### exec(query, params?)
Execute SQL command with persistence guarantee

### transaction(callback)
Execute SQL transaction with persistence guarantee

### sync()
Sync with server - retrieve and apply remote changes

When syncing, the client:
1. Fetches all operations from the server
2. Filters out operations that have already been processed (based on `last_sync_index`)
3. Applies only new operations to the local database
4. Updates the sync state in the local database

### getFullTable(table)
Gets the fully qualified table name given a short table name.

### local()
Returns a `TributaryLocal` object with the pglite database API and the correct
schema search path set before each operation.

## Local API
The `TributaryLocal` object exposes methods for local (non-synced) database operations.

It sets the appropriate schema `search_path` before each operation to ensure that
they operate on the correct set of tables:

### query(query, params?)
Execute SQL query with persistence guarantee

### exec(query, params?)
Execute SQL command with persistence guarantee

### transaction(callback)
Execute SQL transaction with persistence guarantee

### getFullTable(table)
Gets the fully qualified table name given a short table name.

## Development

### Building

```bash
npm run build
```

### Testing

```bash
npm run test
```

All components must be thoroughly tested. We never use mocks for testing. We prefer fakes where necessary that can be easily substituted for the associated clients for thorough integration testing.

We facilitate testing of this library by creating an interface (Server) for common server operations (put stream entry, get stream entry).

In normal operation, the client will be passed a `TributaryServer(url)` which will perform the necessary raw server requests.

However, in testing this enables us to pass in a `FakeServer` which stores all stream entries in memory. Crucially, this `FakeServer` MUST IMPLEMENT THE SAME HASH AND SIGNATURE VALIDATIONS THAT `tributary-server` DOES.

This will ensure smooth operation when we switch from testing to normal usage.

#### Testing the S3 backend

`S3ObjectStore` is tested against `FakeS3`, an in-memory fake of the S3 REST
API that is substituted for `fetch`, so no server is needed. To run the whole
client suite on the S3 backend instead of `FakeServer`:

```bash
TRIBUTARY_TEST_BACKEND=s3-fake npm run test   # or: make test-client-s3
```

To run against a real bucket, set `TRIBUTARY_TEST_BACKEND=s3` together with
`TRIBUTARY_TEST_S3_ENDPOINT`, `TRIBUTARY_TEST_S3_BUCKET`,
`TRIBUTARY_TEST_S3_ACCESS_KEY_ID`, `TRIBUTARY_TEST_S3_SECRET_ACCESS_KEY` and
optionally `TRIBUTARY_TEST_S3_REGION`. Each test server writes under its own
`tributary-test/...` key prefix; objects are not cleaned up afterwards.
