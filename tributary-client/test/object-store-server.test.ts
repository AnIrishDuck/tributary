// Tests for ObjectStoreServer: the Server implementation that runs the stream
// and blob protocols directly on an object store. Everything here goes through
// S3ObjectStore against the in-process FakeS3 service.
import { describe, it, expect } from 'vitest';
import nacl from 'tweetnacl';
import * as base64url from 'urlsafe-base64';
import { ObjectStoreServer, type ObjectStoreServerOptions } from '../src/objectStoreServer.js';
import { S3ObjectStore } from '../src/s3ObjectStore.js';
import { FakeS3 } from '../src/fakeS3.js';
import { FakeServer } from '../src/fakeServer.js';
import { TributaryBlob } from '../src/tributaryBlob.js';
import { computeHash } from '../src/hashUtils.js';
import { computeChunkHash, buildChunkTree, getChunkProof } from '../src/blobHelpers.js';
import { createTestClient, createTestDb } from '../src/testUtils.js';
import type { Server } from '../src/server.js';

const BUCKET = 'bucket';
const ACCESS_KEY_ID = 'key-id';

function createBucket() {
  return new FakeS3({ bucket: BUCKET, accessKeyId: ACCESS_KEY_ID });
}

/** A new ObjectStoreServer instance ("device") on the given bucket. */
function connect(s3: FakeS3, options?: ObjectStoreServerOptions): ObjectStoreServer {
  return new ObjectStoreServer(new S3ObjectStore({
    endpoint: s3.endpoint,
    bucket: BUCKET,
    accessKeyId: ACCESS_KEY_ID,
    secretAccessKey: 'secret',
    fetch: s3.fetch,
  }), options);
}

function setup() {
  const s3 = createBucket();
  return { s3, server: connect(s3) };
}

function totalRequests(s3: FakeS3): number {
  return Object.values(s3.requestCounts).reduce((sum, count) => sum + count, 0);
}

interface Writer {
  pubkey: string;
  /** Build a correctly hashed and signed entry chaining from priorHash. */
  entry(priorHash: string, data: Uint8Array): Promise<{ data: Uint8Array; hash: string; priorHash: string; signature: string }>;
}

function createWriter(): Writer {
  const keyPair = nacl.sign.keyPair();
  const pubkey = base64url.encode(Buffer.from(keyPair.publicKey));
  return {
    pubkey,
    async entry(priorHash, data) {
      const bodyHash = await computeHash(data);
      const hash = await computeHash(new TextEncoder().encode(`${priorHash}${bodyHash}`));
      const signature = base64url.encode(Buffer.from(
        nacl.sign.detached(new TextEncoder().encode(hash), keyPair.secretKey),
      ));
      return { data, hash, priorHash, signature };
    },
  };
}

const payload = (label: string) => new TextEncoder().encode(`payload-${label}`);

/** Append `count` valid entries to the writer's stream; returns their hashes. */
async function append(server: Server, writer: Writer, count: number, startAfter = 0, priorHash = ''): Promise<string[]> {
  const hashes: string[] = [];
  let prior = priorHash;
  for (let seq = startAfter + 1; seq <= startAfter + count; seq++) {
    const e = await writer.entry(prior, payload(String(seq)));
    expect(await server.storeBlob(writer.pubkey, e.data, e.hash, e.priorHash, e.signature, seq)).toBe(true);
    hashes.push(e.hash);
    prior = e.hash;
  }
  return hashes;
}

describe('ObjectStoreServer streams', () => {
  it('reports an empty stream', async () => {
    const { server } = setup();
    const writer = createWriter();

    expect(await server.getLatestBlobMetadata(writer.pubkey)).toBeNull();
    expect(await server.getBlobsArrow(writer.pubkey)).toEqual({ blobs: [], totalCount: 0 });
    expect(await server.getAllBlobMetadata(writer.pubkey)).toEqual({ blobs: [], totalCount: 0 });
    expect(await server.retrieveBlob(writer.pubkey, `${writer.pubkey}:1`)).toBeNull();
  });

  it('appends entries and reads them back', async () => {
    const { server } = setup();
    const writer = createWriter();
    const hashes = await append(server, writer, 3);

    const latest = await server.getLatestBlobMetadata(writer.pubkey);
    expect(latest).toMatchObject({
      id: `${writer.pubkey}:3`,
      pubkey: writer.pubkey,
      hash: hashes[2],
      priorHash: hashes[1],
      sequenceNumber: 3,
    });
    expect(latest!.createdAt).toBeInstanceOf(Date);
    expect('data' in latest!).toBe(false);

    const second = await server.retrieveBlob(writer.pubkey, `${writer.pubkey}:2`);
    expect(second!.data).toEqual(payload('2'));
    expect(second!.hash).toBe(hashes[1]);
    expect(second!.priorHash).toBe(hashes[0]);
    expect(second!.sequenceNumber).toBe(2);

    expect(await server.retrieveBlob(writer.pubkey, `${writer.pubkey}:4`)).toBeNull();
    expect(await server.retrieveBlob(writer.pubkey, 'not-an-id')).toBeNull();

    const all = await server.getAllBlobMetadata(writer.pubkey);
    expect(all.totalCount).toBe(3);
    expect(all.blobs.map(b => b.sequenceNumber)).toEqual([1, 2, 3]);
    expect(all.blobs.map(b => b.hash)).toEqual(hashes);

    const page = await server.getAllBlobMetadata(writer.pubkey, 1, 1);
    expect(page.totalCount).toBe(3);
    expect(page.blobs.map(b => b.sequenceNumber)).toEqual([2]);
  });

  it('stores entries with empty and large payloads', async () => {
    const { server } = setup();
    const writer = createWriter();

    const empty = await writer.entry('', new Uint8Array(0));
    expect(await server.storeBlob(writer.pubkey, empty.data, empty.hash, '', empty.signature, 1)).toBe(true);

    const big = new Uint8Array(300000);
    for (let i = 0; i < big.length; i++) big[i] = (i * 7) % 256;
    const large = await writer.entry(empty.hash, big);
    expect(await server.storeBlob(writer.pubkey, large.data, large.hash, large.priorHash, large.signature, 2)).toBe(true);

    const { blobs } = await server.getBlobsArrow(writer.pubkey);
    expect(blobs[0].data.length).toBe(0);
    expect(blobs[1].data).toEqual(big);
    // Metadata reads of a large entry only return metadata
    expect((await server.getLatestBlobMetadata(writer.pubkey))!.hash).toBe(large.hash);
  });

  it('first write wins: a second write to the same sequence number is a conflict', async () => {
    const { server } = setup();
    const writer = createWriter();
    const [hash1] = await append(server, writer, 1);

    const winner = await writer.entry(hash1, payload('winner'));
    const loser = await writer.entry(hash1, payload('loser'));

    expect(await server.storeBlob(writer.pubkey, winner.data, winner.hash, hash1, winner.signature, 2)).toBe(true);
    expect(await server.storeBlob(writer.pubkey, loser.data, loser.hash, hash1, loser.signature, 2)).toBe(false);

    const stored = await server.retrieveBlob(writer.pubkey, `${writer.pubkey}:2`);
    expect(stored!.data).toEqual(payload('winner'));
    expect(stored!.hash).toBe(winner.hash);
  });

  it('first write wins across devices writing concurrently', async () => {
    const s3 = createBucket();
    const writer = createWriter();
    const [hash1] = await append(connect(s3), writer, 1);

    const devices = Array.from({ length: 8 }, () => connect(s3));
    const results = await Promise.all(devices.map(async (device, i) => {
      const e = await writer.entry(hash1, payload(`device-${i}`));
      return device.storeBlob(writer.pubkey, e.data, e.hash, hash1, e.signature, 2);
    }));

    const winners = results.flatMap((won, i) => (won ? [i] : []));
    expect(winners).toHaveLength(1);

    const reader = connect(s3);
    expect((await reader.getBlobsArrow(writer.pubkey)).totalCount).toBe(2);
    const stored = await reader.retrieveBlob(writer.pubkey, `${writer.pubkey}:2`);
    expect(stored!.data).toEqual(payload(`device-${winners[0]}`));
  });

  it('reports a conflict (not an error) to a writer that is behind', async () => {
    const { server } = setup();
    const writer = createWriter();
    const hashes = await append(server, writer, 3);

    // A stale device still thinks entry 1 is the head and tries to write entry 2,
    // chaining correctly from entry 1.
    const stale = await writer.entry(hashes[0], payload('stale'));
    expect(await server.storeBlob(writer.pubkey, stale.data, stale.hash, hashes[0], stale.signature, 2)).toBe(false);

    // A device with an empty view of the stream tries to write entry 3 chaining from nothing.
    const confused = await writer.entry('', payload('confused'));
    expect(await server.storeBlob(writer.pubkey, confused.data, confused.hash, '', confused.signature, 3)).toBe(false);

    expect((await server.getAllBlobMetadata(writer.pubkey)).blobs.map(b => b.hash)).toEqual(hashes);
  });

  it('rejects entries that do not chain from their predecessor', async () => {
    const { server } = setup();
    const writer = createWriter();
    const hashes = await append(server, writer, 2);

    const wrongPrior = await writer.entry(hashes[0], payload('wrong-prior'));
    await expect(
      server.storeBlob(writer.pubkey, wrongPrior.data, wrongPrior.hash, hashes[0], wrongPrior.signature, 3),
    ).rejects.toThrow('Invalid prior hash');

    // Skipping ahead would leave a gap in the sequence
    const gap = await writer.entry(hashes[1], payload('gap'));
    await expect(
      server.storeBlob(writer.pubkey, gap.data, gap.hash, hashes[1], gap.signature, 5),
    ).rejects.toThrow('Invalid prior hash');

    // The first entry must chain from the empty hash
    const other = createWriter();
    const badFirst = await other.entry(hashes[0], payload('bad-first'));
    await expect(
      server.storeBlob(other.pubkey, badFirst.data, badFirst.hash, hashes[0], badFirst.signature, 1),
    ).rejects.toThrow('Invalid prior hash');

    expect((await server.getBlobsArrow(writer.pubkey)).totalCount).toBe(2);
    expect(await server.getLatestBlobMetadata(other.pubkey)).toBeNull();
  });

  it('rejects invalid signatures, hashes and sequence numbers without storing anything', async () => {
    const { s3, server } = setup();
    const writer = createWriter();
    const impostor = createWriter();

    const e = await writer.entry('', payload('1'));
    const forged = await impostor.entry('', payload('1'));

    await expect(
      server.storeBlob(writer.pubkey, e.data, e.hash, '', forged.signature, 1),
    ).rejects.toThrow('Invalid signature');
    await expect(
      server.storeBlob(writer.pubkey, e.data, e.hash, '', 'not-a-signature', 1),
    ).rejects.toThrow('Invalid signature');

    // Correctly signed hash that does not match the data
    await expect(
      server.storeBlob(writer.pubkey, payload('tampered'), e.hash, '', e.signature, 1),
    ).rejects.toThrow('Invalid hash');

    for (const seq of [0, -1, 1.5]) {
      await expect(
        server.storeBlob(writer.pubkey, e.data, e.hash, '', e.signature, seq),
      ).rejects.toThrow('Invalid sequence number');
    }

    await expect(
      server.storeBlob('../escape', e.data, e.hash, '', e.signature, 1),
    ).rejects.toThrow('Invalid public key');

    expect(s3.requestCounts['PUT'] ?? 0).toBe(0);
    expect(await server.getLatestBlobMetadata(writer.pubkey)).toBeNull();
  });

  it('keeps streams for different keys separate', async () => {
    const { server } = setup();
    const a = createWriter();
    const b = createWriter();
    const hashesA = await append(server, a, 2);
    const hashesB = await append(server, b, 1);

    expect((await server.getLatestBlobMetadata(a.pubkey))!.hash).toBe(hashesA[1]);
    expect((await server.getLatestBlobMetadata(b.pubkey))!.hash).toBe(hashesB[0]);
    expect((await server.getBlobsArrow(a.pubkey)).totalCount).toBe(2);
    expect((await server.getBlobsArrow(b.pubkey)).totalCount).toBe(1);
  });

  it('getBlobsArrow honours startSequence, max, and the default page size', async () => {
    const { server } = setup();
    const writer = createWriter();
    const hashes = await append(server, writer, 14);

    const first = await server.getBlobsArrow(writer.pubkey);
    expect(first.totalCount).toBe(14);
    expect(first.blobs.map(b => b.sequenceNumber)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(first.blobs.map(b => b.hash)).toEqual(hashes.slice(0, 10));
    expect(first.blobs[3].data).toEqual(payload('4'));

    const rest = await server.getBlobsArrow(writer.pubkey, 10);
    expect(rest.blobs.map(b => b.sequenceNumber)).toEqual([11, 12, 13, 14]);

    const limited = await server.getBlobsArrow(writer.pubkey, 2, 3);
    expect(limited.blobs.map(b => b.sequenceNumber)).toEqual([3, 4, 5]);
    expect(limited.totalCount).toBe(14);

    const caughtUp = await server.getBlobsArrow(writer.pubkey, 14, 1);
    expect(caughtUp).toEqual({ blobs: [], totalCount: 14 });

    const all = await server.getBlobsArrow(writer.pubkey, undefined, 1000);
    expect(all.blobs).toHaveLength(14);
  });

  it('getBlobsArrow caps a batch at 10MB of data', async () => {
    const { server } = setup();
    const writer = createWriter();
    let prior = '';
    for (let seq = 1; seq <= 3; seq++) {
      const e = await writer.entry(prior, new Uint8Array(4 * 1024 * 1024).fill(seq));
      expect(await server.storeBlob(writer.pubkey, e.data, e.hash, prior, e.signature, seq)).toBe(true);
      prior = e.hash;
    }

    const batch = await server.getBlobsArrow(writer.pubkey);
    expect(batch.totalCount).toBe(3);
    expect(batch.blobs.map(b => b.sequenceNumber)).toEqual([1, 2]);

    const next = await server.getBlobsArrow(writer.pubkey, 2);
    expect(next.blobs.map(b => b.sequenceNumber)).toEqual([3]);
  });

  it('sees entries written by other devices after it has cached the stream head', async () => {
    const s3 = createBucket();
    const writer = createWriter();
    const deviceA = connect(s3);
    const deviceB = connect(s3);

    const hashes = await append(deviceA, writer, 2);
    expect((await deviceB.getLatestBlobMetadata(writer.pubkey))!.sequenceNumber).toBe(2);

    const more = await append(deviceA, writer, 3, 2, hashes[1]);
    const latest = await deviceB.getLatestBlobMetadata(writer.pubkey);
    expect(latest!.sequenceNumber).toBe(5);
    expect(latest!.hash).toBe(more[2]);
    expect((await deviceB.getBlobsArrow(writer.pubkey, 2)).blobs.map(b => b.sequenceNumber)).toEqual([3, 4, 5]);
  });

  it('finds the head of a stream longer than one listing page', async () => {
    const s3 = createBucket();
    const writer = createWriter();
    const hashes = await append(connect(s3), writer, 11);

    const cold = connect(s3, { listPageSize: 3 });
    const getsBefore = s3.requestCounts['GET'] ?? 0;
    const latest = await cold.getLatestBlobMetadata(writer.pubkey);
    expect(latest!.sequenceNumber).toBe(11);
    expect(latest!.hash).toBe(hashes[10]);
    // 4 listing pages (3+3+3+2) plus one ranged read of the head entry
    expect((s3.requestCounts['GET'] ?? 0) - getsBefore).toBe(5);

    const tail = await cold.getBlobsArrow(writer.pubkey, 8);
    expect(tail.totalCount).toBe(11);
    expect(tail.blobs.map(b => b.sequenceNumber)).toEqual([9, 10, 11]);

    const all = await cold.getAllBlobMetadata(writer.pubkey);
    expect(all.blobs.map(b => b.hash)).toEqual(hashes);
  });

  it('checks for new entries with a single request once the head is known', async () => {
    const { s3, server } = setup();
    const writer = createWriter();
    await append(server, writer, 5);

    const before = totalRequests(s3);
    // This is the sync guard the stream runs before every write.
    const probe = await server.getBlobsArrow(writer.pubkey, 5, 1);
    expect(probe).toEqual({ blobs: [], totalCount: 5 });
    expect(totalRequests(s3) - before).toBe(1);
  });
});

describe('ObjectStoreServer account config', () => {
  it('sets, overwrites, lists and deletes entries', async () => {
    const { server } = setup();
    expect(await server.getAccountConfig()).toEqual([]);

    expect(await server.setAccountConfig('theme', 'dark')).toBe(true);
    expect(await server.setAccountConfig('weird key/with ../chars?&=', 'value with spaces & ünïcödé')).toBe(true);
    expect(await server.setAccountConfig('theme', 'light')).toBe(true);

    const sort = (entries: Array<{ key: string; value: string }>) =>
      [...entries].sort((a, b) => a.key.localeCompare(b.key));
    expect(sort(await server.getAccountConfig())).toEqual(sort([
      { key: 'theme', value: 'light' },
      { key: 'weird key/with ../chars?&=', value: 'value with spaces & ünïcödé' },
    ]));

    expect(await server.deleteAccountConfig('theme')).toBe(true);
    expect(await server.deleteAccountConfig('never-set')).toBe(true);
    expect(await server.getAccountConfig()).toEqual([
      { key: 'weird key/with ../chars?&=', value: 'value with spaces & ünïcödé' },
    ]);
  });

  it('is shared by every device on the bucket', async () => {
    const s3 = createBucket();
    await connect(s3).setAccountConfig('k', 'v');
    expect(await connect(s3).getAccountConfig()).toEqual([{ key: 'k', value: 'v' }]);
  });

  it('enforces the same limits as the hosted server', async () => {
    const { server } = setup();
    expect(await server.setAccountConfig('k'.repeat(257), 'v')).toBe(false);
    expect(await server.setAccountConfig('k', 'v'.repeat(257))).toBe(false);
    expect(await server.setAccountConfig('k'.repeat(256), 'v'.repeat(256))).toBe(true);

    for (let i = 1; i < 64; i++) {
      expect(await server.setAccountConfig(`key-${i}`, 'v')).toBe(true);
    }
    expect(await server.setAccountConfig('one-too-many', 'v')).toBe(false);
    // Updating an existing entry is still allowed at the limit
    expect(await server.setAccountConfig('key-1', 'updated')).toBe(true);
    expect(await server.getAccountConfig()).toHaveLength(64);

    expect(await server.deleteAccountConfig('key-2')).toBe(true);
    expect(await server.setAccountConfig('one-too-many', 'v')).toBe(true);
  });
});

describe('ObjectStoreServer blob objects', () => {
  /** Build a small multi-chunk blob directly (chunks need not be 6MB for the protocol). */
  async function buildBlob(chunkCount: number) {
    const chunks = Array.from({ length: chunkCount }, () => nacl.randomBytes(500 + Math.floor(Math.random() * 500)));
    const hashes = await Promise.all(chunks.map(c => computeChunkHash(c)));
    const { root, tree } = buildChunkTree(hashes);
    const proofs = hashes.map(h => getChunkProof(tree, h));
    const totalSize = chunks.reduce((sum, c) => sum + c.length, 0);
    const assembled = new Uint8Array(totalSize);
    let offset = 0;
    for (const chunk of chunks) {
      assembled.set(chunk, offset);
      offset += chunk.length;
    }
    return { chunks, proofs, root, totalSize, assembled };
  }

  it('assembles a blob from chunks uploaded out of order', async () => {
    const s3 = createBucket();
    const server = connect(s3);
    const blob = await buildBlob(5);

    await server.initBlobUpload(blob.root, { chunkCount: 5, totalSize: blob.totalSize, domain: 'https://app.example' });

    for (const index of [3, 0, 4, 1]) {
      expect(await server.uploadBlobChunk(blob.root, index, blob.chunks[index], blob.proofs[index])).toBe(true);
      // Not visible until every chunk is present
      expect(await server.getBlobObjectMetadata(blob.root)).toBeNull();
      expect(await server.downloadBlob(blob.root)).toBeNull();
    }
    expect(await server.uploadBlobChunk(blob.root, 2, blob.chunks[2], blob.proofs[2])).toBe(true);

    // Another device can read it
    const reader = connect(s3);
    const metadata = await reader.getBlobObjectMetadata(blob.root);
    expect(metadata).toMatchObject({
      rootHash: blob.root,
      domain: 'https://app.example',
      size: blob.totalSize,
      chunkCount: 5,
    });
    expect(metadata!.createdAt).toBeInstanceOf(Date);
    expect(Math.abs(metadata!.createdAt.getTime() - Date.now())).toBeLessThan(60000);
    expect(await reader.downloadBlob(blob.root)).toEqual(blob.assembled);
  });

  it('returns null for unknown blobs', async () => {
    const { server } = setup();
    expect(await server.getBlobObjectMetadata('ab'.repeat(32))).toBeNull();
    expect(await server.downloadBlob('ab'.repeat(32))).toBeNull();
  });

  it('rejects chunks that fail verification', async () => {
    const { server } = setup();
    const blob = await buildBlob(3);
    const other = await buildBlob(3);

    await expect(
      server.uploadBlobChunk(blob.root, 0, blob.chunks[0], blob.proofs[0]),
    ).rejects.toThrow('No upload session found');

    await server.initBlobUpload(blob.root, { chunkCount: 3, totalSize: blob.totalSize });

    await expect(
      server.uploadBlobChunk(blob.root, 0, other.chunks[0], blob.proofs[0]),
    ).rejects.toThrow('Merkle proof verification failed');
    await expect(
      server.uploadBlobChunk(blob.root, 0, blob.chunks[0], other.proofs[0]),
    ).rejects.toThrow('Merkle proof verification failed');
    await expect(
      server.uploadBlobChunk(blob.root, 3, blob.chunks[0], blob.proofs[0]),
    ).rejects.toThrow('Chunk index out of range');
    await expect(
      server.uploadBlobChunk(blob.root, -1, blob.chunks[0], blob.proofs[0]),
    ).rejects.toThrow('Chunk index out of range');

    // Nothing rejected above counted towards completion
    for (let i = 0; i < 3; i++) {
      expect(await server.getBlobObjectMetadata(blob.root)).toBeNull();
      await server.uploadBlobChunk(blob.root, i, blob.chunks[i], blob.proofs[i]);
    }
    expect(await server.downloadBlob(blob.root)).toEqual(blob.assembled);
  });

  it('rejects duplicate upload sessions and re-uploads of existing blobs', async () => {
    const { server } = setup();
    const blob = await buildBlob(2);
    const params = { chunkCount: 2, totalSize: blob.totalSize, domain: 'd' };

    await server.initBlobUpload(blob.root, params);
    await expect(server.initBlobUpload(blob.root, params)).rejects.toThrow('Upload already in progress');

    await server.uploadBlobChunk(blob.root, 0, blob.chunks[0], blob.proofs[0]);
    await server.uploadBlobChunk(blob.root, 1, blob.chunks[1], blob.proofs[1]);

    await expect(server.initBlobUpload(blob.root, params)).rejects.toThrow('Blob already exists');
    await expect(
      server.uploadBlobChunk(blob.root, 0, blob.chunks[0], blob.proofs[0]),
    ).rejects.toThrow('No upload session found');
  });

  it('rejects root hashes that are not hex', async () => {
    const { server } = setup();
    await expect(
      server.initBlobUpload('../../streams/x', { chunkCount: 1, totalSize: 1 }),
    ).rejects.toThrow('Invalid root hash');
    await expect(server.downloadBlob('NOT-HEX')).rejects.toThrow('Invalid root hash');
  });

  it('behaves like FakeServer for the same upload sequence', async () => {
    const blob = await buildBlob(3);
    const outcomes: string[][] = [];
    for (const server of [new FakeServer(), setup().server] as Server[]) {
      const log: string[] = [];
      const attempt = async (label: string, fn: () => Promise<unknown>) => {
        try {
          const result = await fn();
          log.push(`${label}: ok ${result instanceof Uint8Array ? result.length : JSON.stringify(result === null ? null : typeof result)}`);
        } catch (error) {
          log.push(`${label}: ${(error as Error).message}`);
        }
      };
      const params = { chunkCount: 3, totalSize: blob.totalSize, domain: 'd' };
      await attempt('chunk before init', () => server.uploadBlobChunk(blob.root, 0, blob.chunks[0], blob.proofs[0]));
      await attempt('init', () => server.initBlobUpload(blob.root, params).then(() => true));
      await attempt('init again', () => server.initBlobUpload(blob.root, params).then(() => true));
      await attempt('bad proof', () => server.uploadBlobChunk(blob.root, 0, blob.chunks[1], blob.proofs[0]));
      await attempt('out of range', () => server.uploadBlobChunk(blob.root, 3, blob.chunks[0], blob.proofs[0]));
      await attempt('chunk 1', () => server.uploadBlobChunk(blob.root, 1, blob.chunks[1], blob.proofs[1]));
      await attempt('metadata early', () => server.getBlobObjectMetadata(blob.root));
      await attempt('download early', () => server.downloadBlob(blob.root));
      await attempt('chunk 0', () => server.uploadBlobChunk(blob.root, 0, blob.chunks[0], blob.proofs[0]));
      await attempt('chunk 2', () => server.uploadBlobChunk(blob.root, 2, blob.chunks[2], blob.proofs[2]));
      await attempt('metadata', () => server.getBlobObjectMetadata(blob.root));
      await attempt('download', () => server.downloadBlob(blob.root));
      await attempt('init after complete', () => server.initBlobUpload(blob.root, params).then(() => true));
      await attempt('chunk after complete', () => server.uploadBlobChunk(blob.root, 0, blob.chunks[0], blob.proofs[0]));
      outcomes.push(log);
    }
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(outcomes[0]).toContain(`download: ok ${blob.totalSize}`);
  });

  it('round-trips encrypted blobs through TributaryBlob', async () => {
    const s3 = createBucket();
    const readKey = nacl.randomBytes(64);
    const data = nacl.randomBytes(50000);

    const rootHash = await new TributaryBlob(connect(s3), readKey).upload(data, 'test-domain');

    const reader = new TributaryBlob(connect(s3), readKey);
    expect(await reader.download(rootHash)).toEqual(data);
    expect(await reader.getMetadata(rootHash)).toMatchObject({ domain: 'test-domain', chunkCount: 1 });

    const empty = await reader.upload(new Uint8Array(0));
    expect((await reader.download(empty)).length).toBe(0);

    await expect(new TributaryBlob(connect(s3), nacl.randomBytes(64)).download(rootHash))
      .rejects.toThrow('Failed to decrypt');
  });
});

describe('ObjectStoreServer with TributaryClient', () => {
  it('replicates a database between two devices sharing only a bucket', async () => {
    const s3 = createBucket();
    const keyPair = nacl.sign.keyPair();
    const privateKey = base64url.encode(Buffer.from(keyPair.secretKey));

    const client1 = await createTestClient({ server: connect(s3), db: await createTestDb() });
    const stream1 = await client1.addWriteKey('notes', privateKey);
    await stream1.query('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)');
    await stream1.query("INSERT INTO notes VALUES (1, 'from device 1')");

    const client2 = await createTestClient({ server: connect(s3), db: await createTestDb() });
    const stream2 = await client2.addWriteKey('notes', privateKey);
    await stream2.sync(10000);
    expect((await stream2.query('SELECT body FROM notes ORDER BY id')).rows).toEqual([{ body: 'from device 1' }]);

    await stream2.query("INSERT INTO notes VALUES (2, 'from device 2')");

    // Device 1 is now behind: its write must be refused until it syncs.
    await expect(stream1.query("INSERT INTO notes VALUES (3, 'too early')")).rejects.toThrow();
    await stream1.sync(10000);
    await stream1.query("INSERT INTO notes VALUES (3, 'from device 1 again')");

    await stream2.sync(10000);
    const expected = [
      { body: 'from device 1' },
      { body: 'from device 2' },
      { body: 'from device 1 again' },
    ];
    expect((await stream1.query('SELECT body FROM notes ORDER BY id')).rows).toEqual(expected);
    expect((await stream2.query('SELECT body FROM notes ORDER BY id')).rows).toEqual(expected);

    // The bucket holds only ciphertext
    const { blobs } = await connect(s3).getBlobsArrow(stream1.getPublicKeyBase64());
    expect(blobs.length).toBeGreaterThanOrEqual(4);
    for (const blob of blobs) {
      expect(new TextDecoder().decode(blob.data)).not.toContain('from device');
    }
  });
});
