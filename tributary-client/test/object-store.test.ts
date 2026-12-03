// Contract tests for ObjectStore implementations. The same suite runs against
// the in-memory store, S3ObjectStore on the in-process FakeS3, and (when
// TRIBUTARY_TEST_S3_ENDPOINT is set) S3ObjectStore on a real bucket.
import { describe, it, expect } from 'vitest';
import { MemoryObjectStore, listAll, type ObjectStore } from '../src/objectStore.js';
import { S3ObjectStore } from '../src/s3ObjectStore.js';
import { FakeS3 } from '../src/fakeS3.js';

const bytes = (...values: number[]) => new Uint8Array(values);
const text = (value: string) => new TextEncoder().encode(value);

function fakeS3Store(prefix?: string, fakeOptions: { conditionalWrites?: boolean } = {}) {
  const s3 = new FakeS3({ bucket: 'bucket', accessKeyId: 'key-id', ...fakeOptions });
  const store = new S3ObjectStore({
    endpoint: s3.endpoint,
    bucket: 'bucket',
    accessKeyId: 'key-id',
    secretAccessKey: 'secret',
    prefix,
    fetch: s3.fetch,
  });
  return { s3, store };
}

let realPrefixCounter = 0;

const implementations: Array<[string, () => ObjectStore]> = [
  ['MemoryObjectStore', () => new MemoryObjectStore()],
  ['S3ObjectStore on FakeS3', () => fakeS3Store().store],
  ['S3ObjectStore on FakeS3 with key prefix', () => fakeS3Store('some/prefix/').store],
];

if (process.env.TRIBUTARY_TEST_S3_ENDPOINT) {
  implementations.push(['S3ObjectStore on real bucket', () => new S3ObjectStore({
    endpoint: process.env.TRIBUTARY_TEST_S3_ENDPOINT!,
    bucket: process.env.TRIBUTARY_TEST_S3_BUCKET!,
    accessKeyId: process.env.TRIBUTARY_TEST_S3_ACCESS_KEY_ID!,
    secretAccessKey: process.env.TRIBUTARY_TEST_S3_SECRET_ACCESS_KEY!,
    region: process.env.TRIBUTARY_TEST_S3_REGION,
    prefix: `tributary-test/contract-${Date.now()}-${realPrefixCounter++}/`,
  })]);
}

describe.each(implementations)('ObjectStore contract: %s', (_name, createStore) => {
  it('returns null for missing objects', async () => {
    const store = createStore();
    expect(await store.get('missing')).toBeNull();
    expect(await store.head('missing')).toBeNull();
  });

  it('round-trips binary data', async () => {
    const store = createStore();
    const data = new Uint8Array(70000);
    for (let i = 0; i < data.length; i++) data[i] = (i * 31) % 256;

    await store.put('a/binary', data);

    const object = await store.get('a/binary');
    expect(object!.data).toEqual(data);
    expect(Math.abs(object!.lastModified.getTime() - Date.now())).toBeLessThan(5 * 60 * 1000);

    const info = await store.head('a/binary');
    expect(info!.size).toBe(70000);
    expect(info!.key).toBe('a/binary');
  });

  it('stores empty objects', async () => {
    const store = createStore();
    await store.put('empty', new Uint8Array(0));
    expect((await store.get('empty'))!.data.length).toBe(0);
    expect((await store.head('empty'))!.size).toBe(0);
  });

  it('putIfAbsent creates once and never overwrites', async () => {
    const store = createStore();
    expect(await store.putIfAbsent('k', text('first'))).toBe(true);
    expect(await store.putIfAbsent('k', text('second'))).toBe(false);
    expect((await store.get('k'))!.data).toEqual(text('first'));
  });

  it('putIfAbsent lets exactly one of many concurrent writers win', async () => {
    const store = createStore();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => store.putIfAbsent('race', text(`writer-${i}`))),
    );
    const winners = results.flatMap((won, i) => (won ? [i] : []));
    expect(winners).toHaveLength(1);
    expect((await store.get('race'))!.data).toEqual(text(`writer-${winners[0]}`));
  });

  it('put overwrites', async () => {
    const store = createStore();
    await store.put('k', text('one'));
    await store.put('k', text('two'));
    expect((await store.get('k'))!.data).toEqual(text('two'));
  });

  it('reads inclusive byte ranges and clamps past the end', async () => {
    const store = createStore();
    await store.put('r', bytes(0, 1, 2, 3, 4, 5, 6, 7, 8, 9));

    expect((await store.get('r', { start: 2, end: 4 }))!.data).toEqual(bytes(2, 3, 4));
    expect((await store.get('r', { start: 0, end: 0 }))!.data).toEqual(bytes(0));
    expect((await store.get('r', { start: 7, end: 1000 }))!.data).toEqual(bytes(7, 8, 9));
    expect((await store.get('r', { start: 50, end: 60 }))!.data.length).toBe(0);
    expect(await store.get('missing', { start: 0, end: 5 })).toBeNull();
  });

  it('lists keys under a prefix in ascending order', async () => {
    const store = createStore();
    for (const key of ['s/b/002', 's/a/010', 's/a/002', 's/a/001', 's/ab/001', 'other']) {
      await store.put(key, text(key));
    }

    const page = await store.list('s/a/');
    expect(page.objects.map(o => o.key)).toEqual(['s/a/001', 's/a/002', 's/a/010']);
    expect(page.objects.map(o => o.size)).toEqual([7, 7, 7]);
    expect(page.truncated).toBe(false);

    expect((await store.list('nothing/')).objects).toEqual([]);
  });

  it('lists with startAfter and limit, and paginates', async () => {
    const store = createStore();
    const keys = Array.from({ length: 7 }, (_, i) => `p/${String(i).padStart(3, '0')}`);
    for (const key of keys) {
      await store.put(key, bytes(1));
    }

    const after = await store.list('p/', { startAfter: 'p/004' });
    expect(after.objects.map(o => o.key)).toEqual(['p/005', 'p/006']);

    const first = await store.list('p/', { limit: 3 });
    expect(first.objects.map(o => o.key)).toEqual(keys.slice(0, 3));
    expect(first.truncated).toBe(true);

    const second = await store.list('p/', { limit: 3, startAfter: 'p/002' });
    expect(second.objects.map(o => o.key)).toEqual(keys.slice(3, 6));
    expect(second.truncated).toBe(true);

    const third = await store.list('p/', { limit: 3, startAfter: 'p/005' });
    expect(third.objects.map(o => o.key)).toEqual(keys.slice(6));
    expect(third.truncated).toBe(false);

    expect((await listAll(store, 'p/')).map(o => o.key)).toEqual(keys);
    expect((await listAll(store, 'p/', 'p/003')).map(o => o.key)).toEqual(keys.slice(4));
  });

  it('deletes objects and tolerates deleting missing ones', async () => {
    const store = createStore();
    await store.put('d', bytes(1));
    await store.delete('d');
    expect(await store.get('d')).toBeNull();
    await store.delete('d');
    expect(await store.putIfAbsent('d', bytes(2))).toBe(true);
  });

  it('handles keys with characters that need URL encoding', async () => {
    const store = createStore();
    const key = 'weird/a b+c=d&e?f#g%h';
    await store.put(key, text('v'));
    expect((await store.get(key))!.data).toEqual(text('v'));
    expect((await store.list('weird/')).objects.map(o => o.key)).toEqual([key]);
  });
});

describe('listAll', () => {
  it('follows pagination across more than one page', async () => {
    const store = new MemoryObjectStore();
    const keys = Array.from({ length: 1005 }, (_, i) => `many/${String(i).padStart(5, '0')}`);
    for (const key of keys) {
      await store.put(key, bytes(1));
    }
    expect((await store.list('many/')).truncated).toBe(true);
    expect((await listAll(store, 'many/')).map(o => o.key)).toEqual(keys);
  });
});

describe('S3ObjectStore', () => {
  it('isolates stores that share a bucket under different prefixes', async () => {
    const s3 = new FakeS3({ bucket: 'bucket', accessKeyId: 'key-id' });
    const make = (prefix: string) => new S3ObjectStore({
      endpoint: s3.endpoint, bucket: 'bucket', accessKeyId: 'key-id', secretAccessKey: 'secret',
      prefix, fetch: s3.fetch,
    });
    const alice = make('alice/');
    const bob = make('bob/');

    expect(await alice.putIfAbsent('k', text('alice'))).toBe(true);
    expect(await bob.putIfAbsent('k', text('bob'))).toBe(true);
    expect((await alice.get('k'))!.data).toEqual(text('alice'));
    expect((await alice.list('')).objects.map(o => o.key)).toEqual(['k']);
  });

  it('surfaces service errors with status and S3 error code', async () => {
    const s3 = new FakeS3({ bucket: 'bucket', accessKeyId: 'key-id' });
    const wrongKey = new S3ObjectStore({
      endpoint: s3.endpoint, bucket: 'bucket', accessKeyId: 'someone-else', secretAccessKey: 'secret',
      fetch: s3.fetch,
    });
    await expect(wrongKey.put('k', bytes(1))).rejects.toThrow(/403.*AccessDenied/);
    await expect(wrongKey.list('')).rejects.toThrow(/403.*AccessDenied/);

    const wrongBucket = new S3ObjectStore({
      endpoint: s3.endpoint, bucket: 'nope', accessKeyId: 'key-id', secretAccessKey: 'secret',
      fetch: s3.fetch,
    });
    await expect(wrongBucket.list('')).rejects.toThrow(/404.*NoSuchBucket/);
  });

  it('checkConditionalWriteSupport passes on a compliant service and cleans up', async () => {
    const { store } = fakeS3Store();
    await store.checkConditionalWriteSupport();
    expect((await store.list('')).objects).toEqual([]);
  });

  it('checkConditionalWriteSupport rejects a service that ignores If-None-Match', async () => {
    const { store } = fakeS3Store(undefined, { conditionalWrites: false });
    await expect(store.checkConditionalWriteSupport()).rejects.toThrow(/conditional writes/);
    expect((await store.list('')).objects).toEqual([]);
  });
});
