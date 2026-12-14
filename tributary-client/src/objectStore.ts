// Minimal object-store abstraction used by ObjectStoreServer.
//
// This is the entire contract a "dumb" storage service has to satisfy to host
// tributary streams and blobs without a bespoke server:
//
//   - putIfAbsent: atomic create-only write (gives streams first-write-wins)
//   - list:        strongly consistent, lexicographically ordered key listing
//   - get:         whole-object and byte-range reads
//
// put / head / delete are conveniences used for account config and blob
// upload bookkeeping.

export interface ObjectInfo {
  key: string;
  size: number;
  lastModified: Date;
}

export interface ObjectBody {
  data: Uint8Array;
  lastModified: Date;
}

/** Inclusive byte range. A range reaching past the end of the object is clamped. */
export interface ByteRange {
  start: number;
  end: number;
}

export interface ListOptions {
  /** Only return keys strictly greater than this key. */
  startAfter?: string;
  /** Maximum number of keys to return in this page. */
  limit?: number;
}

export interface ListResult {
  /** Objects in ascending key order. */
  objects: ObjectInfo[];
  /** True when more keys exist; continue with startAfter = last returned key. */
  truncated: boolean;
}

export interface ObjectStore {
  /**
   * Atomically create an object only if no object exists at this key.
   * @returns true if created, false if the key was already taken.
   */
  putIfAbsent(key: string, data: Uint8Array): Promise<boolean>;

  /** Create or overwrite an object. */
  put(key: string, data: Uint8Array): Promise<void>;

  /** Read an object (or a byte range of it). Returns null if it does not exist. */
  get(key: string, range?: ByteRange): Promise<ObjectBody | null>;

  /** Get object info without the body. Returns null if it does not exist. */
  head(key: string): Promise<ObjectInfo | null>;

  /** List keys under a prefix in ascending order. */
  list(prefix: string, options?: ListOptions): Promise<ListResult>;

  /** Delete an object. Deleting a missing object is not an error. */
  delete(key: string): Promise<void>;
}

/** List every object under a prefix, following pagination. */
export async function listAll(
  store: ObjectStore,
  prefix: string,
  startAfter?: string,
  pageSize?: number,
): Promise<ObjectInfo[]> {
  const all: ObjectInfo[] = [];
  let cursor = startAfter;
  for (;;) {
    const page = await store.list(prefix, { startAfter: cursor, limit: pageSize });
    all.push(...page.objects);
    if (!page.truncated || page.objects.length === 0) {
      return all;
    }
    cursor = page.objects[page.objects.length - 1].key;
  }
}

/** In-memory ObjectStore. Useful as a fake and as a reference for the contract. */
export class MemoryObjectStore implements ObjectStore {
  private static readonly DEFAULT_PAGE_SIZE = 1000;

  private objects: Map<string, { data: Uint8Array; lastModified: Date }> = new Map();

  async putIfAbsent(key: string, data: Uint8Array): Promise<boolean> {
    if (this.objects.has(key)) {
      return false;
    }
    this.objects.set(key, { data: new Uint8Array(data), lastModified: new Date() });
    return true;
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    this.objects.set(key, { data: new Uint8Array(data), lastModified: new Date() });
  }

  async get(key: string, range?: ByteRange): Promise<ObjectBody | null> {
    const object = this.objects.get(key);
    if (!object) {
      return null;
    }
    const data = range
      ? object.data.slice(range.start, range.end + 1)
      : new Uint8Array(object.data);
    return { data, lastModified: object.lastModified };
  }

  async head(key: string): Promise<ObjectInfo | null> {
    const object = this.objects.get(key);
    if (!object) {
      return null;
    }
    return { key, size: object.data.length, lastModified: object.lastModified };
  }

  async list(prefix: string, options: ListOptions = {}): Promise<ListResult> {
    const limit = Math.min(
      options.limit ?? MemoryObjectStore.DEFAULT_PAGE_SIZE,
      MemoryObjectStore.DEFAULT_PAGE_SIZE,
    );
    const keys = Array.from(this.objects.keys())
      .filter(key => key.startsWith(prefix))
      .filter(key => options.startAfter === undefined || key > options.startAfter)
      .sort();
    const page = keys.slice(0, limit);
    return {
      objects: page.map(key => {
        const object = this.objects.get(key)!;
        return { key, size: object.data.length, lastModified: object.lastModified };
      }),
      truncated: keys.length > page.length,
    };
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }
}
