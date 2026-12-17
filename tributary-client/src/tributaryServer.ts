// Implementation of Server interface that communicates with tributary-server
import { Server, BlobMetadata, BlobData, ArrowBlob, ObjectBlobMetadata } from './server.js';
import { warn } from './logger.js';

// Import base64url functions
import * as base64url from 'urlsafe-base64';

// Import Apache Arrow for blob batch retrieval
import { tableFromIPC } from 'apache-arrow';

/** Map a raw JSON blob from the API (snake_case) to a BlobMetadata (camelCase). */
function mapRawBlob(blob: {
  id: string;
  pubkey: string;
  hash: string;
  prior_hash: string;
  signature: string;
  sequence_number: number;
  created_at: string;
}): BlobMetadata {
  return {
    id: blob.id,
    pubkey: blob.pubkey,
    hash: blob.hash,
    priorHash: blob.prior_hash,
    signature: blob.signature,
    sequenceNumber: blob.sequence_number,
    createdAt: new Date(blob.created_at)
  };
}

/**
 * The server rejected our credentials (401), and refreshing the token did not
 * help: there was no refresher, it produced no token, or the new token was
 * rejected too.
 */
export class UnauthorizedError extends Error {
  readonly status = 401;

  constructor(message: string) {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export class TributaryServer implements Server {
  private baseUrl: string;
  private authKey?: string;
  private writeAuthToken?: string;
  private authTokenRefresher?: () => Promise<string | undefined>;
  /** The refresh in flight, shared by every request that got a 401 meanwhile. */
  private pendingRefresh?: Promise<string | undefined>;

  /**
   * @param baseUrl The functions root URL (e.g. https://xxx.supabase.co/functions/v1).
   *               Stream endpoints are at {baseUrl}/stream/... and blob endpoints at {baseUrl}/blob/...
   *               For backwards compatibility, a trailing /stream is stripped automatically.
   */
  constructor(baseUrl: string, authKey?: string) {
    // Normalize: strip trailing slash, then strip trailing /stream for backwards compat
    this.baseUrl = baseUrl.replace(/\/$/, '').replace(/\/stream$/, '');
    this.authKey = authKey;
  }

  private get streamUrl(): string {
    return `${this.baseUrl}/stream`;
  }

  setWriteAuthToken(token: string | undefined) {
    this.writeAuthToken = token;
  }

  /**
   * Set a callback that refreshes the auth token when a 401 is received.
   * The callback should force-refresh the session and return a new access token.
   */
  setAuthTokenRefresher(refresher: () => Promise<string | undefined>) {
    this.authTokenRefresher = refresher;
  }

  private getAuthHeader(): string | undefined {
    if (this.writeAuthToken) {
      return `Bearer ${this.writeAuthToken}`;
    } else if (this.authKey) {
      return `Bearer ${this.authKey}`;
    }
    return undefined;
  }

  /** Ask the refresher for a new token, once for all requests waiting on it. */
  private refreshAuthToken(): Promise<string | undefined> {
    if (!this.pendingRefresh) {
      const refresher = this.authTokenRefresher!;
      this.pendingRefresh = (async () => {
        try {
          const token = await refresher();
          if (token) this.writeAuthToken = token;
          return token;
        } finally {
          this.pendingRefresh = undefined;
        }
      })();
    }
    return this.pendingRefresh;
  }

  /**
   * Every request to the server goes through here. Sends the current
   * credentials; on a 401, gets a fresh token and retries once. A 401 that
   * survives that is thrown as UnauthorizedError.
   *
   * @param what Names the operation in the error, e.g. "store blob".
   */
  private async authedFetch(
    what: string,
    url: string,
    init: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {}
  ): Promise<Response> {
    const send = (authHeader: string | undefined) => fetch(url, {
      ...init,
      headers: authHeader ? { ...init.headers, Authorization: authHeader } : init.headers,
    });

    const sentWith = this.getAuthHeader();
    const response = await send(sentWith);
    if (response.status !== 401) return response;

    // The token may have been replaced while this request was in flight
    // (another request's refresh, or setWriteAuthToken). If not, refresh it.
    let refreshed = this.getAuthHeader() !== sentWith;
    if (!refreshed && this.authTokenRefresher) {
      refreshed = !!(await this.refreshAuthToken());
    }
    if (!refreshed) {
      throw new UnauthorizedError(`Failed to ${what}: 401 Unauthorized`);
    }

    await response.body?.cancel();
    const retry = await send(this.getAuthHeader());
    if (retry.status === 401) {
      throw new UnauthorizedError(`Failed to ${what}: 401 Unauthorized after token refresh`);
    }
    return retry;
  }

  async storeBlob(
    pubkey: string,
    data: Uint8Array,
    hash: string,
    priorHash: string,
    signature: string,
    sequenceNumber: number
  ): Promise<boolean> {
    // The server now auto-generates IDs based on pubkey and sequence number
    // We don't send the ID in the URL anymore, just the pubkey
    const url = `${this.streamUrl}/${encodeURIComponent(pubkey)}`;

    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'X-Tributary-Hash': hash, // Send the concatenated hash
      'X-Tributary-Authorization': signature
    };

    const response = await this.authedFetch('store blob', url, {
      method: 'POST',
      headers,
      body: data as BodyInit
    });

    if (response.ok) {
      return true;
    } else if (response.status === 409) {
      // Conflict - blob already exists
      return false;
    } else {
      const errorText = await response.text();
      throw new Error(`Failed to store blob: ${response.status} ${response.statusText} - ${errorText}`);
    }
  }

  async retrieveBlob(
    pubkey: string,
    id: string
  ): Promise<BlobData | null> {
    const url = `${this.streamUrl}/${encodeURIComponent(pubkey)}/${encodeURIComponent(id)}`;
    
    const response = await this.authedFetch('retrieve blob', url);
    
    if (response.ok) {
      const blob = await response.json();
      return {
        ...mapRawBlob(blob),
        data: new Uint8Array(blob.data)
      };
    } else if (response.status === 404) {
      return null;
    } else {
      throw new Error(`Failed to retrieve blob: ${response.status} ${response.statusText}`);
    }
  }
  
  async getLatestBlobMetadata(
    pubkey: string
  ): Promise<BlobMetadata | null> {
    const url = `${this.streamUrl}/${encodeURIComponent(pubkey)}/latest`;
    
    try {
      const response = await this.authedFetch('retrieve latest blob metadata', url);
      
      if (response.ok) {
        const blob = await response.json();
        return mapRawBlob(blob);
      } else if (response.status === 404) {
        // No blobs found for this pubkey, return null
        return null;
      } else {
        throw new Error(`Failed to retrieve latest blob metadata: ${response.status} ${response.statusText}`);
      }
    } catch (error) {
      if (error instanceof Error) throw error;
      throw new Error(`Failed to retrieve latest blob metadata: ${String(error)}`);
    }
  }

  /**
   * Get all blob metadata for a given public key, ordered by sequence number
   * This uses the new /all endpoint with pagination support
   */
  async getAllBlobMetadata(
    pubkey: string,
    startSequence?: number,
    max?: number
  ): Promise<{
    blobs: BlobMetadata[];
    totalCount: number;
  }> {
    const url = `${this.streamUrl}/${encodeURIComponent(pubkey)}/all`;
    
    const params = new URLSearchParams();
    if (startSequence !== undefined) {
      params.set('start_sequence', startSequence.toString());
    }
    if (max !== undefined) {
      params.set('max', max.toString());
    }
    
    const urlString = params.toString() 
      ? `${url}?${params.toString()}`
      : url;
    
    try {
      const response = await this.authedFetch('retrieve blob metadata', urlString);
      
      if (response.ok) {
        const result = await response.json();
        
        const blobs = result.blobs.map(mapRawBlob);

        return {
          blobs,
          totalCount: result.total_count
        };
      } else {
        throw new Error(`Failed to retrieve blob metadata: ${response.status} ${response.statusText}`);
      }
    } catch (error) {
      if (error instanceof Error) throw error;
      throw new Error(`Failed to retrieve blob metadata: ${String(error)}`);
    }
  }

  async getAccountConfig(): Promise<Array<{ key: string; value: string }>> {
    const url = `${this.streamUrl}/config`;
    const response = await this.authedFetch('get account config', url);
    if (!response.ok) {
      throw new Error(`Failed to get account config: ${response.status} ${response.statusText}`);
    }

    const result = await response.json();
    return result.account;
  }

  async setAccountConfig(key: string, value: string): Promise<boolean> {
    const url = `${this.streamUrl}/config`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json'
    };
    const response = await this.authedFetch('set account config', url, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ key, value })
    });

    if (!response.ok) {
      if (response.status === 400) {
        return false;
      }
      throw new Error(`Failed to set account config: ${response.status} ${response.statusText}`);
    }

    return true;
  }

  async deleteAccountConfig(key: string): Promise<boolean> {
    const url = `${this.streamUrl}/config`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json'
    };
    const response = await this.authedFetch('delete account config', url, {
      method: 'DELETE',
      headers,
      body: JSON.stringify({ key })
    });

    if (!response.ok) {
      throw new Error(`Failed to delete account config: ${response.status} ${response.statusText}`);
    }

    return true;
  }

  /**
   * Get multiple blobs with data in Apache Arrow IPC format.
   * More efficient than fetching blobs one-by-one.
   */
  async getBlobsArrow(
    pubkey: string,
    startSequence?: number,
    max?: number
  ): Promise<{
    blobs: ArrowBlob[];
    totalCount: number;
  }> {
    const url = `${this.streamUrl}/${encodeURIComponent(pubkey)}/blobs`;
    
    const params = new URLSearchParams();
    if (startSequence !== undefined) {
      params.set('start_sequence', startSequence.toString());
    }
    if (max !== undefined) {
      params.set('max', max.toString());
    }
    
    const urlString = params.toString() 
      ? `${url}?${params.toString()}`
      : url;
    
    try {
      const response = await this.authedFetch('retrieve blobs', urlString);
      
      if (!response.ok) {
        // Try to parse error as JSON
        const contentType = response.headers.get('Content-Type');
        if (contentType && contentType.includes('application/json')) {
          const errorData = await response.json();
          throw new Error(`Failed to retrieve blobs: ${response.status} - ${errorData.error || errorData.message || 'Unknown error'}`);
        } else {
          throw new Error(`Failed to retrieve blobs: ${response.status} ${response.statusText}`);
        }
      }
      
      // Get total count from header
      const totalCountHeader = response.headers.get('X-Total-Count');
      const totalCount = totalCountHeader ? parseInt(totalCountHeader, 10) : 0;
      
      // Get the Arrow IPC data
      const arrayBuffer = await response.arrayBuffer();
      const ipcBytes = new Uint8Array(arrayBuffer);
      
      // Deserialize Arrow IPC stream
      const table = tableFromIPC(ipcBytes);
      
      // Extract blobs from the table
      // Arrow schema: seq (UInt64), hash (Utf8), data (Binary)
      const blobs: ArrowBlob[] = [];
      
      // Iterate through rows and extract data
      for (const row of table) {
        const rowData = row.toJSON();
        blobs.push({
          // Convert BigInt to number (Arrow Uint64 deserializes as BigInt)
          sequenceNumber: Number(rowData.seq),
          hash: rowData.hash,
          data: new Uint8Array(rowData.data)
        });
      }
      
      return {
        blobs,
        totalCount
      };
    } catch (error) {
      if (error instanceof Error) throw error;
      throw new Error(`Failed to retrieve blobs via Arrow: ${String(error)}`);
    }
  }

  // Blob object storage methods

  private getBlobUrl(path: string): string {
    return `${this.baseUrl}/blob${path}`;
  }

  async initBlobUpload(rootHash: string, params: {
    chunkCount: number;
    totalSize: number;
    domain?: string;
  }): Promise<{ tusUploadUrl: string }> {
    const url = this.getBlobUrl(`/${encodeURIComponent(rootHash)}/upload`);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    // In a browser the Origin header is set automatically, but from Node.js
    // we need to set it explicitly so the server can identify the domain.
    if (params.domain) headers['Origin'] = params.domain;

    const response = await this.authedFetch('init blob upload', url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        chunkCount: params.chunkCount,
        totalSize: params.totalSize,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to init blob upload: ${response.status} ${response.statusText} - ${errorText}`);
    }

    const result = await response.json();
    return { tusUploadUrl: result.tusUploadUrl };
  }

  async uploadBlobChunk(rootHash: string, chunkIndex: number,
    data: Uint8Array, proof: Array<{ position: 'left' | 'right'; data: string }>): Promise<boolean> {
    const url = this.getBlobUrl(`/${encodeURIComponent(rootHash)}/chunk/${chunkIndex}`);
    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'X-Merkle-Proof': JSON.stringify(proof),
    };

    const response = await this.authedFetch('upload blob chunk', url, {
      method: 'PATCH',
      headers,
      body: data as BodyInit,
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to upload blob chunk: ${response.status} ${response.statusText} - ${errorText}`);
    }

    return true;
  }

  async getBlobObjectMetadata(rootHash: string): Promise<ObjectBlobMetadata | null> {
    const url = this.getBlobUrl(`/${encodeURIComponent(rootHash)}`);
    const response = await this.authedFetch('get blob metadata', url);

    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`Failed to get blob metadata: ${response.status} ${response.statusText}`);
    }

    const result = await response.json();
    return {
      rootHash: result.rootHash,
      domain: result.domain,
      size: result.size,
      chunkCount: result.chunkCount,
      createdAt: new Date(result.createdAt),
    };
  }

  async downloadBlob(rootHash: string): Promise<Uint8Array | null> {
    const url = this.getBlobUrl(`/${encodeURIComponent(rootHash)}/data`);
    const response = await this.authedFetch('download blob', url);

    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`Failed to download blob: ${response.status} ${response.statusText}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    return new Uint8Array(arrayBuffer);
  }
}
