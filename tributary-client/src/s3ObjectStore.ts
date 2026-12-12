// ObjectStore backed by any S3-compatible service (AWS S3, Cloudflare R2,
// Tigris, MinIO, ...). Talks to the service directly with SigV4-signed fetch
// requests, so it works in the browser (given a CORS policy on the bucket) and
// in Node.
//
// First-write-wins relies on conditional writes: PUT with `If-None-Match: *`.
// Not every S3 clone implements that header, and one that ignores it would
// silently turn appends into overwrites. Call checkConditionalWriteSupport()
// once when a user configures a bucket.
import { AwsClient } from 'aws4fetch';
import type {
  ObjectStore,
  ObjectInfo,
  ObjectBody,
  ByteRange,
  ListOptions,
  ListResult,
} from './objectStore.js';

export interface S3ObjectStoreOptions {
  /**
   * Service endpoint, without the bucket. Requests are path-style:
   * {endpoint}/{bucket}/{key}. Examples:
   *   https://<account-id>.r2.cloudflarestorage.com
   *   https://s3.us-east-1.amazonaws.com
   */
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** Signing region. R2 uses "auto" (the default). */
  region?: string;
  /** Optional key prefix so several accounts/apps can share one bucket. */
  prefix?: string;
  /** Override fetch (used to substitute a fake S3 service in tests). */
  fetch?: typeof fetch;
}

const MAX_CONFLICT_RETRIES = 5;

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&');
}

function xmlTag(xml: string, tag: string): string | undefined {
  const match = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return match ? decodeXmlEntities(match[1]) : undefined;
}

export class S3ObjectStore implements ObjectStore {
  private readonly client: AwsClient;
  private readonly bucketUrl: string;
  private readonly prefix: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: S3ObjectStoreOptions) {
    this.client = new AwsClient({
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      sessionToken: options.sessionToken,
      service: 's3',
      region: options.region ?? 'auto',
    });
    this.bucketUrl = `${options.endpoint.replace(/\/+$/, '')}/${encodeURIComponent(options.bucket)}`;
    this.prefix = options.prefix ?? '';
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  }

  private objectUrl(key: string): string {
    const path = (this.prefix + key).split('/').map(encodeURIComponent).join('/');
    return `${this.bucketUrl}/${path}`;
  }

  private async request(
    url: string,
    init: { method: string; headers?: Record<string, string>; body?: Uint8Array },
  ): Promise<Response> {
    const signed = await this.client.sign(url, {
      method: init.method,
      headers: init.headers,
      body: init.body as BodyInit | undefined,
    });
    return this.fetchImpl(signed);
  }

  private async fail(action: string, key: string, response: Response): Promise<never> {
    const body = await response.text().catch(() => '');
    const code = xmlTag(body, 'Code');
    throw new Error(
      `S3 ${action} failed for "${key}": ${response.status} ${response.statusText}${code ? ` (${code})` : ''}`,
    );
  }

  async putIfAbsent(key: string, data: Uint8Array): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      const response = await this.request(this.objectUrl(key), {
        method: 'PUT',
        headers: { 'If-None-Match': '*', 'Content-Type': 'application/octet-stream' },
        body: data,
      });
      if (response.ok) {
        return true;
      }
      if (response.status === 412) {
        return false;
      }
      // 409 ConditionalRequestConflict: another write to this key is in flight.
      // Retrying resolves to either success or 412.
      if (response.status === 409 && attempt < MAX_CONFLICT_RETRIES) {
        await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)));
        continue;
      }
      return this.fail('conditional put', key, response);
    }
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    const response = await this.request(this.objectUrl(key), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: data,
    });
    if (!response.ok) {
      await this.fail('put', key, response);
    }
  }

  async get(key: string, range?: ByteRange): Promise<ObjectBody | null> {
    const headers: Record<string, string> = {};
    if (range) {
      headers['Range'] = `bytes=${range.start}-${range.end}`;
    }
    const response = await this.request(this.objectUrl(key), { method: 'GET', headers });
    if (response.status === 404) {
      return null;
    }
    if (range && response.status === 416) {
      // Range starts at or past the end of the object: nothing to return.
      const info = await this.head(key);
      return info ? { data: new Uint8Array(0), lastModified: info.lastModified } : null;
    }
    if (!response.ok) {
      await this.fail('get', key, response);
    }
    let data = new Uint8Array(await response.arrayBuffer());
    if (range && response.status === 200) {
      // Service ignored the Range header and returned the whole object.
      data = data.slice(range.start, range.end + 1);
    }
    return { data, lastModified: parseLastModified(response) };
  }

  async head(key: string): Promise<ObjectInfo | null> {
    const response = await this.request(this.objectUrl(key), { method: 'HEAD' });
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      await this.fail('head', key, response);
    }
    return {
      key,
      size: parseInt(response.headers.get('Content-Length') ?? '0', 10),
      lastModified: parseLastModified(response),
    };
  }

  async list(prefix: string, options: ListOptions = {}): Promise<ListResult> {
    const url = new URL(this.bucketUrl);
    url.searchParams.set('list-type', '2');
    url.searchParams.set('prefix', this.prefix + prefix);
    if (options.startAfter !== undefined) {
      url.searchParams.set('start-after', this.prefix + options.startAfter);
    }
    if (options.limit !== undefined) {
      url.searchParams.set('max-keys', String(options.limit));
    }

    const response = await this.request(url.toString(), { method: 'GET' });
    if (!response.ok) {
      await this.fail('list', prefix, response);
    }
    const xml = await response.text();

    const objects: ObjectInfo[] = [];
    for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const fullKey = xmlTag(match[1], 'Key');
      if (fullKey === undefined) continue;
      objects.push({
        key: fullKey.slice(this.prefix.length),
        size: parseInt(xmlTag(match[1], 'Size') ?? '0', 10),
        lastModified: new Date(xmlTag(match[1], 'LastModified') ?? 0),
      });
    }
    return { objects, truncated: xmlTag(xml, 'IsTruncated') === 'true' };
  }

  async delete(key: string): Promise<void> {
    const response = await this.request(this.objectUrl(key), { method: 'DELETE' });
    if (!response.ok && response.status !== 404) {
      await this.fail('delete', key, response);
    }
  }

  /**
   * Verify that this bucket honours `If-None-Match: *` on PUT. Throws if a
   * second conditional write to the same key is accepted, since stream
   * consistency depends on it. Writes and removes one small probe object.
   */
  async checkConditionalWriteSupport(): Promise<void> {
    const nonce = Array.from(crypto.getRandomValues(new Uint8Array(8)))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
    const key = `.tributary-probe/${nonce}`;
    try {
      const first = await this.putIfAbsent(key, new Uint8Array([1]));
      const second = await this.putIfAbsent(key, new Uint8Array([2]));
      if (!first || second) {
        throw new Error(
          'This storage service does not enforce conditional writes (If-None-Match: *); ' +
          'tributary streams cannot be stored on it safely.',
        );
      }
    } finally {
      await this.delete(key);
    }
  }
}

function parseLastModified(response: Response): Date {
  const header = response.headers.get('Last-Modified');
  return header ? new Date(header) : new Date(0);
}
