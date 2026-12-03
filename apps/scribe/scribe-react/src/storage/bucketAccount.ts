// "Bring your own bucket" accounts: instead of signing in to a hosted
// tributary server, the user points scribe at an S3-compatible bucket they
// own. This module holds the connection settings, persists them, and builds
// the Server implementation for them.
import { ObjectStoreServer, S3ObjectStore, computeHash } from 'tributary-client'

/** Connection settings for an S3-compatible bucket. */
export interface BucketConfig {
  /** Service endpoint without the bucket, e.g. https://<account>.r2.cloudflarestorage.com */
  endpoint: string
  bucket: string
  /** SigV4 signing region ("auto" for Cloudflare R2). */
  region: string
  accessKeyId: string
  secretAccessKey: string
  /** Optional key prefix, either empty or ending in "/". */
  prefix: string
}

/** A signed-in bucket account. */
export interface BucketAccount {
  config: BucketConfig
  /** Name the encryption keys are derived from, together with the password. */
  accountName: string
  /** Stable local identifier, used to scope the local database and persisted seed. */
  userId: string
  /** Url-safe base64 public key of the account's home stream. */
  publicKey: string
}

/** Everything about a previous connection except the secret key, for prefilling the form. */
export type BucketDraft = Omit<BucketConfig, 'secretAccessKey'> & { accountName: string }

/** Raw form input for a bucket connection. */
export interface BucketConfigInput {
  endpoint: string
  bucket: string
  region?: string
  accessKeyId: string
  secretAccessKey: string
  prefix?: string
}

const ACCOUNT_STORAGE_KEY = 'scribe-bucket-account'
const DRAFT_STORAGE_KEY = 'scribe-bucket-draft'

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

/**
 * Validate and normalize form input into a BucketConfig.
 * Throws an Error with a user-facing message when the input is unusable.
 */
export function normalizeBucketConfig(input: BucketConfigInput): BucketConfig {
  const endpointText = input.endpoint.trim()
  let url: URL
  try {
    url = new URL(endpointText)
  } catch {
    throw new Error('Endpoint must be a full URL, for example https://<account-id>.r2.cloudflarestorage.com')
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalHost(url.hostname))) {
    throw new Error('Endpoint must use https')
  }
  if (url.search || url.hash || url.username || url.password) {
    throw new Error('Endpoint must not contain a query string, fragment or credentials')
  }

  const bucket = input.bucket.trim()
  if (!bucket) {
    throw new Error('Bucket name is required')
  }
  if (bucket.includes('/')) {
    throw new Error('Bucket name must not contain "/" (use the prefix field for folders)')
  }

  const accessKeyId = input.accessKeyId.trim()
  const secretAccessKey = input.secretAccessKey.trim()
  if (!accessKeyId || !secretAccessKey) {
    throw new Error('Access key ID and secret access key are required')
  }

  let prefix = (input.prefix ?? '').trim().replace(/^\/+/, '')
  if (prefix && !prefix.endsWith('/')) {
    prefix += '/'
  }

  return {
    endpoint: `${url.origin}${url.pathname}`.replace(/\/+$/, ''),
    bucket,
    region: (input.region ?? '').trim() || 'auto',
    accessKeyId,
    secretAccessKey,
    prefix,
  }
}

/** Build the object store for a bucket. `fetchImpl` substitutes the network in tests. */
export function createBucketStore(config: BucketConfig, fetchImpl?: typeof fetch): S3ObjectStore {
  return new S3ObjectStore({
    endpoint: config.endpoint,
    bucket: config.bucket,
    region: config.region,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    prefix: config.prefix,
    fetch: fetchImpl,
  })
}

/** Build the tributary Server for a bucket. */
export function createBucketServer(config: BucketConfig, fetchImpl?: typeof fetch): ObjectStoreServer {
  return new ObjectStoreServer(createBucketStore(config, fetchImpl))
}

/**
 * Stable identifier for an account in a bucket. The same bucket location and
 * account name always map to the same id; credentials are deliberately not
 * part of it, so rotating keys keeps the local database.
 */
export async function bucketUserId(
  config: Pick<BucketConfig, 'endpoint' | 'bucket' | 'prefix'>,
  accountName: string,
): Promise<string> {
  const identity = JSON.stringify([config.endpoint, config.bucket, config.prefix, accountName.toLowerCase()])
  const hash = await computeHash(new TextEncoder().encode(identity))
  return `bucket-${hash.slice(0, 32)}`
}

/** Longest account name that still fits in an account config key. */
export const MAX_ACCOUNT_NAME_LENGTH = 200

/**
 * Account config key under which an account's public key is registered in
 * the bucket. Signing in compares against it, so a mistyped password is
 * reported instead of silently creating a second, empty library.
 */
export function accountKeyConfigKey(accountName: string): string {
  return `account-key:${accountName.toLowerCase()}`
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function parseStored(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Persist the signed-in bucket account, including its secret access key.
 * localStorage is the same trust boundary scribe already uses for the hosted
 * session token and the root seed.
 */
export function saveBucketAccount(account: BucketAccount): void {
  localStorage.setItem(ACCOUNT_STORAGE_KEY, JSON.stringify(account))
}

/** Load the persisted bucket account, or null if there is none (or it is malformed). */
export function loadBucketAccount(): BucketAccount | null {
  const stored = parseStored(localStorage.getItem(ACCOUNT_STORAGE_KEY))
  if (!stored) return null
  const config = stored.config as Record<string, unknown> | undefined
  if (
    !config ||
    ![config.endpoint, config.bucket, config.region, config.accessKeyId, config.secretAccessKey, config.prefix].every(isString) ||
    ![stored.accountName, stored.userId, stored.publicKey].every(isString)
  ) {
    return null
  }
  return stored as unknown as BucketAccount
}

/**
 * Forget the signed-in bucket account. The secret access key is dropped; the
 * rest of the connection is kept as a draft so signing back in only needs the
 * secret key and password.
 */
export function clearBucketAccount(): void {
  const account = loadBucketAccount()
  if (account) {
    const { secretAccessKey: _secret, ...rest } = account.config
    const draft: BucketDraft = { ...rest, accountName: account.accountName }
    localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft))
  }
  localStorage.removeItem(ACCOUNT_STORAGE_KEY)
}

/** Load the connection details remembered from the last bucket sign-in, if any. */
export function loadBucketDraft(): BucketDraft | null {
  const stored = parseStored(localStorage.getItem(DRAFT_STORAGE_KEY))
  if (
    !stored ||
    ![stored.endpoint, stored.bucket, stored.region, stored.accessKeyId, stored.prefix, stored.accountName].every(isString)
  ) {
    return null
  }
  return stored as unknown as BucketDraft
}
