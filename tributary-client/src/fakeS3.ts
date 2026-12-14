// In-memory fake of the subset of the S3 REST API that S3ObjectStore uses.
// It is a fetch-compatible function, so it can be substituted for the network
// without starting a server:
//
//   const s3 = new FakeS3({ bucket: 'b', accessKeyId: 'id' });
//   new S3ObjectStore({ endpoint: s3.endpoint, bucket: 'b', ..., fetch: s3.fetch });
//
// Implemented: path-style PutObject (incl. If-None-Match: *), GetObject (incl.
// Range), HeadObject, DeleteObject, ListObjectsV2 (prefix, start-after,
// max-keys, continuation-token). Signatures are not cryptographically
// verified; requests only need a SigV4 Authorization header naming the
// expected access key.

export interface FakeS3Options {
  bucket: string;
  accessKeyId: string;
  /**
   * When false, If-None-Match is ignored and conditional puts overwrite,
   * mimicking S3 clones that predate conditional writes.
   */
  conditionalWrites?: boolean;
}

interface StoredObject {
  data: Uint8Array;
  lastModified: Date;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function errorResponse(status: number, code: string, message: string): Response {
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${escapeXml(message)}</Message></Error>`,
    { status, headers: { 'Content-Type': 'application/xml' } },
  );
}

export class FakeS3 {
  readonly endpoint = 'https://fake-s3.invalid';

  private readonly bucket: string;
  private readonly accessKeyId: string;
  private readonly conditionalWrites: boolean;
  private objects: Map<string, StoredObject> = new Map();

  /** Number of requests served, by method. Lets tests assert on request cost. */
  requestCounts: Record<string, number> = {};

  constructor(options: FakeS3Options) {
    this.bucket = options.bucket;
    this.accessKeyId = options.accessKeyId;
    this.conditionalWrites = options.conditionalWrites ?? true;
  }

  /** fetch-compatible entry point. */
  fetch: typeof fetch = async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    this.requestCounts[request.method] = (this.requestCounts[request.method] ?? 0) + 1;

    const authorization = request.headers.get('Authorization') ?? '';
    if (!authorization.startsWith(`AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/`)) {
      return errorResponse(403, 'AccessDenied', 'Missing or invalid SigV4 credentials');
    }

    const url = new URL(request.url);
    const segments = url.pathname.split('/').slice(1).map(decodeURIComponent);
    const bucket = segments[0];
    const key = segments.slice(1).join('/');

    if (bucket !== this.bucket) {
      return errorResponse(404, 'NoSuchBucket', 'The specified bucket does not exist');
    }

    if (key === '') {
      if (request.method === 'GET' && url.searchParams.get('list-type') === '2') {
        return this.listObjects(url.searchParams);
      }
      return errorResponse(400, 'InvalidRequest', 'Unsupported bucket operation');
    }

    switch (request.method) {
      case 'PUT':
        return this.putObject(key, request);
      case 'GET':
        return this.getObject(key, request, true);
      case 'HEAD':
        return this.getObject(key, request, false);
      case 'DELETE':
        this.objects.delete(key);
        return new Response(null, { status: 204 });
      default:
        return errorResponse(405, 'MethodNotAllowed', 'Unsupported method');
    }
  };

  private async putObject(key: string, request: Request): Promise<Response> {
    // Read the body before checking the precondition, like a real upload:
    // the existence check and the write below then happen with no await in
    // between, which makes the conditional write atomic.
    const data = new Uint8Array(await request.arrayBuffer());

    const ifNoneMatch = request.headers.get('If-None-Match');
    if (this.conditionalWrites && ifNoneMatch === '*' && this.objects.has(key)) {
      return errorResponse(412, 'PreconditionFailed', 'At least one of the pre-conditions you specified did not hold');
    }

    this.objects.set(key, { data, lastModified: new Date() });
    return new Response(null, { status: 200 });
  }

  private getObject(key: string, request: Request, includeBody: boolean): Response {
    const object = this.objects.get(key);
    if (!object) {
      return includeBody
        ? errorResponse(404, 'NoSuchKey', 'The specified key does not exist.')
        : new Response(null, { status: 404 });
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'Last-Modified': object.lastModified.toUTCString(),
      'Accept-Ranges': 'bytes',
    };

    let data = object.data;
    let status = 200;
    const range = request.headers.get('Range');
    if (range) {
      const match = range.match(/^bytes=(\d+)-(\d*)$/);
      if (!match) {
        return errorResponse(400, 'InvalidArgument', 'Unsupported Range header');
      }
      const start = parseInt(match[1], 10);
      if (start >= object.data.length) {
        return errorResponse(416, 'InvalidRange', 'The requested range is not satisfiable');
      }
      const end = Math.min(
        match[2] === '' ? object.data.length - 1 : parseInt(match[2], 10),
        object.data.length - 1,
      );
      data = object.data.slice(start, end + 1);
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${object.data.length}`;
    }

    headers['Content-Length'] = String(data.length);
    return new Response(includeBody ? (data as BodyInit) : null, { status, headers });
  }

  private listObjects(params: URLSearchParams): Response {
    const prefix = params.get('prefix') ?? '';
    // A continuation token takes precedence over start-after, as in S3.
    const after = params.get('continuation-token') ?? params.get('start-after');
    const maxKeys = Math.min(parseInt(params.get('max-keys') ?? '1000', 10), 1000);

    const keys = Array.from(this.objects.keys())
      .filter(key => key.startsWith(prefix))
      .filter(key => after === null || key > after)
      .sort();
    const page = keys.slice(0, maxKeys);
    const truncated = keys.length > page.length;

    const contents = page.map(key => {
      const object = this.objects.get(key)!;
      return `<Contents><Key>${escapeXml(key)}</Key>` +
        `<LastModified>${object.lastModified.toISOString()}</LastModified>` +
        `<Size>${object.data.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
    }).join('');

    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>` +
      `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
      `<Name>${escapeXml(this.bucket)}</Name><Prefix>${escapeXml(prefix)}</Prefix>` +
      `<KeyCount>${page.length}</KeyCount><MaxKeys>${maxKeys}</MaxKeys>` +
      `<IsTruncated>${truncated}</IsTruncated>` +
      (truncated ? `<NextContinuationToken>${escapeXml(page[page.length - 1])}</NextContinuationToken>` : '') +
      contents +
      `</ListBucketResult>`;
    return new Response(xml, { status: 200, headers: { 'Content-Type': 'application/xml' } });
  }
}
