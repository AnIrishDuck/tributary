// TributaryServer refreshes a rejected token and retries once, on every request.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { TributaryServer, UnauthorizedError } from '../src/index';

/**
 * A stand-in for tributary-server that only does authentication: any request
 * whose bearer token is not `validToken` gets a 401, everything else a small
 * well-formed answer.
 */
class AuthOnlyServer {
  validToken = 'fresh';
  /** "METHOD path token" for every request received. */
  requests: string[] = [];
  private http: HttpServer;

  constructor() {
    this.http = createServer((req, res) => {
      const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      const path = (req.url ?? '').split('?')[0];
      this.requests.push(`${req.method} ${path} ${token}`);
      req.resume();
      req.on('end', () => {
        if (token !== this.validToken) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Unauthorized' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (path.endsWith('/all')) res.end(JSON.stringify({ blobs: [], total_count: 0 }));
        else if (path.endsWith('/config')) res.end(JSON.stringify({ account: [] }));
        else if (path.endsWith('/upload')) res.end(JSON.stringify({ tusUploadUrl: 'http://tus.invalid/1' }));
        else if (path.endsWith('/data')) res.end('bytes');
        else if (path.startsWith('/blob/')) {
          res.end(JSON.stringify({
            rootHash: 'root', domain: 'd', size: 1, chunkCount: 1, createdAt: '2026-01-01T00:00:00Z',
          }));
        } else {
          res.end(JSON.stringify({
            id: 'id', pubkey: 'pk', hash: 'h', prior_hash: 'p', signature: 's',
            sequence_number: 1, created_at: '2026-01-01T00:00:00Z', data: [1],
          }));
        }
      });
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.http.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(this.http.address() as AddressInfo).port}`;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.http.close(() => resolve()));
  }
}

describe('TributaryServer token refresh', () => {
  let backend: AuthOnlyServer;
  let server: TributaryServer;
  let refreshes: number;

  beforeEach(async () => {
    backend = new AuthOnlyServer();
    server = new TributaryServer(await backend.start(), 'anon-key');
    server.setWriteAuthToken('expired');
    refreshes = 0;
  });

  afterEach(() => backend.stop());

  function refreshTo(token: string | undefined) {
    server.setAuthTokenRefresher(async () => {
      refreshes++;
      return token;
    });
  }

  // Every authenticated request the class makes. getBlobsArrow is covered
  // separately: its success body is Arrow IPC.
  const calls: Array<[string, (s: TributaryServer) => Promise<unknown>]> = [
    ['storeBlob', (s) => s.storeBlob('pk', new Uint8Array([1, 2]), 'h', 'p', 'sig', 1)],
    ['retrieveBlob', (s) => s.retrieveBlob('pk', 'id')],
    ['getLatestBlobMetadata', (s) => s.getLatestBlobMetadata('pk')],
    ['getAllBlobMetadata', (s) => s.getAllBlobMetadata('pk')],
    ['getAccountConfig', (s) => s.getAccountConfig()],
    ['setAccountConfig', (s) => s.setAccountConfig('k', 'v')],
    ['deleteAccountConfig', (s) => s.deleteAccountConfig('k')],
    ['initBlobUpload', (s) => s.initBlobUpload('root', { chunkCount: 1, totalSize: 1 })],
    ['uploadBlobChunk', (s) => s.uploadBlobChunk('root', 0, new Uint8Array([1]), [])],
    ['getBlobObjectMetadata', (s) => s.getBlobObjectMetadata('root')],
    ['downloadBlob', (s) => s.downloadBlob('root')],
  ];

  for (const [name, call] of calls) {
    it(`${name} refreshes an expired token and retries`, async () => {
      refreshTo('fresh');
      await call(server);
      expect(refreshes).toBe(1);
      expect(backend.requests).toHaveLength(2);
      expect(backend.requests[0]).toMatch(/ expired$/);
      expect(backend.requests[1]).toMatch(/ fresh$/);
      // Same request both times
      expect(backend.requests[1].replace(/ fresh$/, '')).toBe(backend.requests[0].replace(/ expired$/, ''));
    });

    it(`${name} throws UnauthorizedError when the refresh yields no token`, async () => {
      refreshTo(undefined);
      await expect(call(server)).rejects.toBeInstanceOf(UnauthorizedError);
      expect(refreshes).toBe(1);
      expect(backend.requests).toHaveLength(1);
    });
  }

  it('getBlobsArrow refreshes an expired token and retries', async () => {
    refreshTo('fresh');
    // The retry is accepted; only its JSON body is not the Arrow the client wants.
    await expect(server.getBlobsArrow('pk')).rejects.not.toBeInstanceOf(UnauthorizedError);
    expect(backend.requests.map((r) => r.split(' ')[2])).toEqual(['expired', 'fresh']);
  });

  it('getBlobsArrow throws UnauthorizedError when the refresh yields no token', async () => {
    refreshTo(undefined);
    await expect(server.getBlobsArrow('pk')).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('retries only once when the refreshed token is rejected too', async () => {
    refreshTo('also-bad');
    await expect(server.getLatestBlobMetadata('pk')).rejects.toThrow(/401 Unauthorized after token refresh/);
    expect(refreshes).toBe(1);
    expect(backend.requests).toHaveLength(2);
  });

  it('throws UnauthorizedError on a 401 with no refresher', async () => {
    await expect(server.getLatestBlobMetadata('pk')).rejects.toBeInstanceOf(UnauthorizedError);
    expect(backend.requests).toHaveLength(1);
  });

  it('keeps the refreshed token for later requests', async () => {
    refreshTo('fresh');
    await server.getLatestBlobMetadata('pk');
    await server.getAllBlobMetadata('pk');
    expect(refreshes).toBe(1);
    expect(backend.requests).toHaveLength(3);
  });

  it('shares one refresh between concurrent requests', async () => {
    server.setAuthTokenRefresher(async () => {
      refreshes++;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return 'fresh';
    });
    await Promise.all([
      server.getLatestBlobMetadata('pk'),
      server.getAllBlobMetadata('pk'),
      server.storeBlob('pk', new Uint8Array([1]), 'h', 'p', 'sig', 1),
    ]);
    expect(refreshes).toBe(1);
    expect(backend.requests).toHaveLength(6);
  });

  it('does not refresh when the token is accepted', async () => {
    server.setWriteAuthToken('fresh');
    refreshTo('other');
    await server.getLatestBlobMetadata('pk');
    expect(refreshes).toBe(0);
    expect(backend.requests).toHaveLength(1);
  });
});
