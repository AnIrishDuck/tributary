// Server implementation that needs no tributary server at all: it runs the
// stream and blob protocols directly against an ObjectStore (e.g. an
// S3-compatible bucket the user owns).
//
// Key layout:
//
//   streams/{pubkey}/{seq, 12 digits}     one stream entry (envelope below)
//   blobs/{rootHash}/upload               in-progress upload parameters (JSON)
//   blobs/{rootHash}/chunks/{index, 8 digits}  one encrypted chunk
//   blobs/{rootHash}/manifest             completed-blob metadata (JSON)
//   config/{sha256(key)}                  one account config entry (JSON)
//
// Stream consistency comes from ObjectStore.putIfAbsent: sequence numbers are
// gapless and start at 1, and the first writer to create key N owns entry N.
// The validation the hosted server performs (signature, hash chain, merkle
// proofs) runs here in the client instead. A writer that bypasses this class
// can therefore store an invalid entry; readers still detect that because
// every entry is verified against the hash chain when it is synced.
import { Server, BlobMetadata, BlobData, ArrowBlob, ObjectBlobMetadata } from './server.js';
import { ObjectStore, listAll } from './objectStore.js';
import { computeHash } from './hashUtils.js';
import { computeChunkHash, verifyChunkProof, type ProofEntry } from './blobHelpers.js';

import * as base64url from 'urlsafe-base64';
import nacl from 'tweetnacl';

const SEQUENCE_DIGITS = 12;
const CHUNK_INDEX_DIGITS = 8;

// Stream entry envelope: MAGIC | u32 BE header length | header JSON | data
const ENVELOPE_MAGIC = new Uint8Array([0x54, 0x52, 0x42, 0x31]); // "TRB1"
const ENVELOPE_PREFIX_LENGTH = ENVELOPE_MAGIC.length + 4;
// Enough to cover the envelope header in one ranged read (it is ~300 bytes).
const HEADER_PROBE_BYTES = 1024;

const ARROW_DEFAULT_MAX = 10;
const ARROW_BYTE_LIMIT = 10 * 1024 * 1024;
const FETCH_CONCURRENCY = 8;

const MAX_CONFIG_ENTRIES = 64;
const MAX_CONFIG_LENGTH = 256;

interface EnvelopeHeader {
  hash: string;
  priorHash: string;
  signature: string;
}

interface UploadRecord {
  chunkCount: number;
  totalSize: number;
  domain: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeJson(value: unknown): Uint8Array {
  return textEncoder.encode(JSON.stringify(value));
}

function decodeJson<T>(data: Uint8Array): T {
  return JSON.parse(textDecoder.decode(data)) as T;
}

function encodeEnvelope(header: EnvelopeHeader, data: Uint8Array): Uint8Array {
  const headerBytes = encodeJson(header);
  const out = new Uint8Array(ENVELOPE_PREFIX_LENGTH + headerBytes.length + data.length);
  out.set(ENVELOPE_MAGIC, 0);
  new DataView(out.buffer).setUint32(ENVELOPE_MAGIC.length, headerBytes.length);
  out.set(headerBytes, ENVELOPE_PREFIX_LENGTH);
  out.set(data, ENVELOPE_PREFIX_LENGTH + headerBytes.length);
  return out;
}

/**
 * Decode an envelope (or a leading slice of one). Returns null when the slice
 * is too short to contain the whole header.
 */
function decodeEnvelope(bytes: Uint8Array): { header: EnvelopeHeader; data: Uint8Array } | null {
  if (bytes.length < ENVELOPE_PREFIX_LENGTH) {
    return null;
  }
  for (let i = 0; i < ENVELOPE_MAGIC.length; i++) {
    if (bytes[i] !== ENVELOPE_MAGIC[i]) {
      throw new Error('Corrupt stream entry: bad envelope magic');
    }
  }
  const headerLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .getUint32(ENVELOPE_MAGIC.length);
  const dataStart = ENVELOPE_PREFIX_LENGTH + headerLength;
  if (bytes.length < dataStart) {
    return null;
  }
  return {
    header: decodeJson<EnvelopeHeader>(bytes.slice(ENVELOPE_PREFIX_LENGTH, dataStart)),
    data: bytes.slice(dataStart),
  };
}

/** Map over items with bounded concurrency, preserving order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

export interface ObjectStoreServerOptions {
  /** Keys requested per listing page. Defaults to the store's maximum. */
  listPageSize?: number;
}

export class ObjectStoreServer implements Server {
  private readonly store: ObjectStore;
  private readonly listPageSize?: number;

  // Highest sequence number this instance has seen per stream. Lets us find
  // the head of a stream with a single list request starting after it instead
  // of listing the whole stream every time.
  private latestSeen: Map<string, number> = new Map();

  constructor(store: ObjectStore, options: ObjectStoreServerOptions = {}) {
    this.store = store;
    this.listPageSize = options.listPageSize;
  }

  private listAll(prefix: string, startAfter?: string) {
    return listAll(this.store, prefix, startAfter, this.listPageSize);
  }

  // ---------------------------------------------------------------------
  // Streams
  // ---------------------------------------------------------------------

  private streamPrefix(pubkey: string): string {
    if (!/^[A-Za-z0-9_-]+={0,2}$/.test(pubkey)) {
      throw new Error('Invalid public key: expected url-safe base64');
    }
    return `streams/${pubkey}/`;
  }

  private streamKey(pubkey: string, sequenceNumber: number): string {
    return this.streamPrefix(pubkey) + String(sequenceNumber).padStart(SEQUENCE_DIGITS, '0');
  }

  /** Sequence number of the last entry in the stream, or 0 if it is empty. */
  private async latestSequence(pubkey: string): Promise<number> {
    const prefix = this.streamPrefix(pubkey);
    const known = this.latestSeen.get(pubkey) ?? 0;
    const newer = await this.listAll(
      prefix,
      known > 0 ? this.streamKey(pubkey, known) : undefined,
    );
    if (newer.length === 0) {
      return known;
    }
    const latest = parseInt(newer[newer.length - 1].key.slice(prefix.length), 10);
    this.latestSeen.set(pubkey, latest);
    return latest;
  }

  private async readEntry(
    pubkey: string,
    sequenceNumber: number,
    headerOnly: boolean,
  ): Promise<BlobData | null> {
    const key = this.streamKey(pubkey, sequenceNumber);
    let object = await this.store.get(
      key,
      headerOnly ? { start: 0, end: HEADER_PROBE_BYTES - 1 } : undefined,
    );
    if (!object) {
      return null;
    }
    let envelope = decodeEnvelope(object.data);
    if (!envelope && headerOnly) {
      // Header larger than the probe: fall back to reading the whole entry.
      object = await this.store.get(key);
      if (!object) {
        return null;
      }
      envelope = decodeEnvelope(object.data);
    }
    if (!envelope) {
      throw new Error(`Corrupt stream entry: truncated envelope at ${key}`);
    }
    return {
      id: `${pubkey}:${sequenceNumber}`,
      pubkey,
      hash: envelope.header.hash,
      priorHash: envelope.header.priorHash,
      signature: envelope.header.signature,
      sequenceNumber,
      createdAt: object.lastModified,
      data: envelope.data,
    };
  }

  private async readMetadata(pubkey: string, sequenceNumber: number): Promise<BlobMetadata | null> {
    const entry = await this.readEntry(pubkey, sequenceNumber, true);
    if (!entry) {
      return null;
    }
    const { data: _data, ...metadata } = entry;
    return metadata;
  }

  private verifySignature(pubkey: string, signature: string, hash: string): boolean {
    try {
      const pubkeyBytes = new Uint8Array(base64url.decode(pubkey));
      const signatureBytes = new Uint8Array(base64url.decode(signature));
      return nacl.sign.detached.verify(textEncoder.encode(hash), signatureBytes, pubkeyBytes);
    } catch {
      return false;
    }
  }

  async storeBlob(
    pubkey: string,
    data: Uint8Array,
    hash: string,
    priorHash: string,
    signature: string,
    sequenceNumber: number
  ): Promise<boolean> {
    if (!Number.isInteger(sequenceNumber) || sequenceNumber < 1) {
      throw new Error('Invalid sequence number');
    }
    const key = this.streamKey(pubkey, sequenceNumber);

    if (!this.verifySignature(pubkey, signature, hash)) {
      throw new Error('Invalid signature');
    }

    // The entry must chain from its predecessor. Entry N-1 is immutable once
    // written, so reading it and then conditionally creating N is race-free.
    let expectedPriorHash: string | null = '';
    if (sequenceNumber > 1) {
      const prior = await this.readMetadata(pubkey, sequenceNumber - 1);
      expectedPriorHash = prior ? prior.hash : null;
    }
    if (expectedPriorHash !== priorHash) {
      // If the slot is already taken the writer is simply behind: report a
      // conflict so it syncs and retries, as the hosted server does.
      if (await this.store.head(key)) {
        return false;
      }
      throw new Error('Invalid prior hash');
    }

    const bodyHash = await computeHash(data);
    const expectedHash = await computeHash(textEncoder.encode(`${priorHash}${bodyHash}`));
    if (expectedHash !== hash) {
      throw new Error('Invalid hash');
    }

    const created = await this.store.putIfAbsent(
      key,
      encodeEnvelope({ hash, priorHash, signature }, data),
    );
    if (created && sequenceNumber > (this.latestSeen.get(pubkey) ?? 0)) {
      this.latestSeen.set(pubkey, sequenceNumber);
    }
    return created;
  }

  async retrieveBlob(pubkey: string, id: string): Promise<BlobData | null> {
    const idPrefix = `${pubkey}:`;
    if (!id.startsWith(idPrefix)) {
      return null;
    }
    const sequenceText = id.slice(idPrefix.length);
    if (!/^\d+$/.test(sequenceText)) {
      return null;
    }
    return this.readEntry(pubkey, parseInt(sequenceText, 10), false);
  }

  async getLatestBlobMetadata(pubkey: string): Promise<BlobMetadata | null> {
    const latest = await this.latestSequence(pubkey);
    if (latest === 0) {
      return null;
    }
    return this.readMetadata(pubkey, latest);
  }

  /** Sequence numbers after startSequence, capped at max and at the stream head. */
  private sequenceRange(latest: number, startSequence: number | undefined, max: number | undefined): number[] {
    const first = (startSequence ?? 0) + 1;
    const last = max !== undefined ? Math.min(latest, first + max - 1) : latest;
    const range: number[] = [];
    for (let seq = Math.max(first, 1); seq <= last; seq++) {
      range.push(seq);
    }
    return range;
  }

  async getAllBlobMetadata(
    pubkey: string,
    startSequence?: number,
    max?: number
  ): Promise<{
    blobs: BlobMetadata[];
    totalCount: number;
  }> {
    const latest = await this.latestSequence(pubkey);
    const range = this.sequenceRange(latest, startSequence, max);
    const blobs = await mapLimit(range, FETCH_CONCURRENCY, seq => this.readMetadata(pubkey, seq));
    return {
      blobs: blobs.filter((blob): blob is BlobMetadata => blob !== null),
      totalCount: latest,
    };
  }

  async getBlobsArrow(
    pubkey: string,
    startSequence?: number,
    max?: number
  ): Promise<{
    blobs: ArrowBlob[];
    totalCount: number;
  }> {
    const latest = await this.latestSequence(pubkey);
    const range = this.sequenceRange(latest, startSequence, max ?? ARROW_DEFAULT_MAX);
    const entries = await mapLimit(range, FETCH_CONCURRENCY, seq => this.readEntry(pubkey, seq, false));

    const blobs: ArrowBlob[] = [];
    let totalBytes = 0;
    for (const entry of entries) {
      // Stop at a gap or at the byte limit so the result stays contiguous.
      if (!entry || totalBytes + entry.data.length > ARROW_BYTE_LIMIT) {
        break;
      }
      totalBytes += entry.data.length;
      blobs.push({ sequenceNumber: entry.sequenceNumber, hash: entry.hash, data: entry.data });
    }
    return { blobs, totalCount: latest };
  }

  // ---------------------------------------------------------------------
  // Account config
  // ---------------------------------------------------------------------
  // The store's credentials are the account: every holder of write access to
  // this bucket/prefix shares one config namespace.

  private async configKey(key: string): Promise<string> {
    return `config/${await computeHash(textEncoder.encode(key))}`;
  }

  async getAccountConfig(): Promise<Array<{ key: string; value: string }>> {
    const objects = await this.listAll('config/');
    const entries = await mapLimit(objects, FETCH_CONCURRENCY, async info => {
      const object = await this.store.get(info.key);
      return object ? decodeJson<{ key: string; value: string }>(object.data) : null;
    });
    return entries
      .filter((entry): entry is { key: string; value: string } => entry !== null)
      .map(({ key, value }) => ({ key, value }));
  }

  async setAccountConfig(key: string, value: string): Promise<boolean> {
    if (key.length > MAX_CONFIG_LENGTH || value.length > MAX_CONFIG_LENGTH) {
      return false;
    }
    const objectKey = await this.configKey(key);
    if (!await this.store.head(objectKey)) {
      const existing = await this.listAll('config/');
      if (existing.length >= MAX_CONFIG_ENTRIES) {
        return false;
      }
    }
    await this.store.put(objectKey, encodeJson({ key, value }));
    return true;
  }

  async deleteAccountConfig(key: string): Promise<boolean> {
    await this.store.delete(await this.configKey(key));
    return true;
  }

  // ---------------------------------------------------------------------
  // Blob objects (content-addressed encrypted blobs)
  // ---------------------------------------------------------------------

  private blobPrefix(rootHash: string): string {
    if (!/^[0-9a-f]+$/.test(rootHash)) {
      throw new Error('Invalid root hash: expected lowercase hex');
    }
    return `blobs/${rootHash}/`;
  }

  private chunkKey(rootHash: string, chunkIndex: number): string {
    return `${this.blobPrefix(rootHash)}chunks/${String(chunkIndex).padStart(CHUNK_INDEX_DIGITS, '0')}`;
  }

  async initBlobUpload(rootHash: string, params: {
    chunkCount: number;
    totalSize: number;
    domain?: string;
  }): Promise<{ tusUploadUrl: string }> {
    const prefix = this.blobPrefix(rootHash);
    if (await this.store.head(`${prefix}manifest`)) {
      throw new Error('Blob already exists');
    }
    const record: UploadRecord = {
      chunkCount: params.chunkCount,
      totalSize: params.totalSize,
      domain: params.domain || '',
    };
    if (!await this.store.putIfAbsent(`${prefix}upload`, encodeJson(record))) {
      throw new Error('Upload already in progress');
    }
    return { tusUploadUrl: `object-store://${prefix}chunks/` };
  }

  async uploadBlobChunk(rootHash: string, chunkIndex: number,
    data: Uint8Array, proof: ProofEntry[]): Promise<boolean> {
    const prefix = this.blobPrefix(rootHash);
    const uploadObject = await this.store.get(`${prefix}upload`);
    if (!uploadObject) {
      throw new Error('No upload session found for this root hash');
    }
    const upload = decodeJson<UploadRecord>(uploadObject.data);

    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= upload.chunkCount) {
      throw new Error('Chunk index out of range');
    }

    const chunkHash = await computeChunkHash(data);
    if (!verifyChunkProof(rootHash, chunkHash, proof)) {
      throw new Error('Merkle proof verification failed');
    }

    await this.store.put(this.chunkKey(rootHash, chunkIndex), data);

    // The blob is complete once every chunk is present. Publishing the
    // manifest is what makes it visible to readers.
    const chunks = await this.listAll(`${prefix}chunks/`);
    if (chunks.length === upload.chunkCount) {
      const metadata: ObjectBlobMetadata = {
        rootHash,
        domain: upload.domain,
        size: chunks.reduce((sum, chunk) => sum + chunk.size, 0),
        chunkCount: upload.chunkCount,
        createdAt: new Date(),
      };
      await this.store.putIfAbsent(`${prefix}manifest`, encodeJson(metadata));
      await this.store.delete(`${prefix}upload`);
    }

    return true;
  }

  async getBlobObjectMetadata(rootHash: string): Promise<ObjectBlobMetadata | null> {
    const object = await this.store.get(`${this.blobPrefix(rootHash)}manifest`);
    if (!object) {
      return null;
    }
    const manifest = decodeJson<Omit<ObjectBlobMetadata, 'createdAt'> & { createdAt: string }>(object.data);
    return { ...manifest, createdAt: new Date(manifest.createdAt) };
  }

  async downloadBlob(rootHash: string): Promise<Uint8Array | null> {
    const metadata = await this.getBlobObjectMetadata(rootHash);
    if (!metadata) {
      return null;
    }
    const indices = Array.from({ length: metadata.chunkCount }, (_, i) => i);
    const chunks = await mapLimit(indices, FETCH_CONCURRENCY, async index => {
      const chunk = await this.store.get(this.chunkKey(rootHash, index));
      if (!chunk) {
        throw new Error(`Blob ${rootHash} is missing chunk ${index}`);
      }
      return chunk.data;
    });

    const assembled = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
    let offset = 0;
    for (const chunk of chunks) {
      assembled.set(chunk, offset);
      offset += chunk.length;
    }
    return assembled;
  }
}
