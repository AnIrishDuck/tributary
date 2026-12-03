import React, { useState } from 'react'
import { ObjectStoreServer, deriveStreamSeed, deriveStorageKey } from 'tributary-client'
import nacl from 'tweetnacl'
import * as base64url from 'urlsafe-base64'
import { CircleStackIcon, LockClosedIcon } from '@heroicons/react/24/outline'
import { CONFIG } from '../config'
import {
  type BucketAccount,
  type BucketDraft,
  MAX_ACCOUNT_NAME_LENGTH,
  accountKeyConfigKey,
  bucketUserId,
  createBucketStore,
  normalizeBucketConfig,
} from '../storage/bucketAccount'

/** Result of connecting to (or unlocking) a bucket account. */
export interface BucketLoginResult {
  account: BucketAccount
  keyPair: nacl.SignKeyPair
  storageKey: Uint8Array
}

async function deriveKeys(password: string, accountName: string) {
  const [rootSeed, storageKey] = await Promise.all([
    deriveStreamSeed(password, accountName, CONFIG.APP_ID),
    deriveStorageKey(password, accountName),
  ])
  const keyPair = nacl.sign.keyPair.fromSeed(rootSeed)
  return { keyPair, storageKey, publicKey: base64url.encode(Buffer.from(keyPair.publicKey)) }
}

/** Turn a connection failure into something a user can act on. */
function describeConnectionError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  if (err instanceof TypeError) {
    // fetch() rejects with a TypeError for network failures and CORS refusals alike.
    return 'Could not reach the bucket. Check the endpoint, and that the bucket\'s CORS policy allows this site.'
  }
  if (/\b403\b/.test(message)) {
    return `The bucket refused these credentials. Check the access key, secret key and their permissions. (${message})`
  }
  if (/\b404\b/.test(message)) {
    return `Bucket not found. Check the endpoint and bucket name. (${message})`
  }
  return message
}

const inputClass =
  'w-full px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent'

interface FieldProps {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  type?: string
  required?: boolean
  placeholder?: string
  hint?: string
  autoComplete?: string
}

function Field({ id, label, value, onChange, type = 'text', required, placeholder, hint, autoComplete }: FieldProps) {
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium text-gray-700 mb-1">{label}</label>
      <input
        id={id}
        type={type}
        value={value}
        onChange={e => onChange(e.target.value)}
        required={required}
        placeholder={placeholder}
        autoComplete={autoComplete}
        spellCheck={false}
        className={inputClass}
      />
      {hint && <p className="text-xs text-gray-500 mt-1">{hint}</p>}
    </div>
  )
}

interface BucketLoginScreenProps {
  onConnect: (result: BucketLoginResult) => void
  /** When set, offers a link back to the hosted sign-in. */
  onUseHosted?: () => void
  /** Prefill from a previous connection. */
  draft?: BucketDraft | null
  /** Substitute the network (tests pass a fake S3 service here). */
  fetch?: typeof fetch
}

/**
 * Sign-in screen for storing a library in the user's own S3-compatible
 * bucket. Verifies the bucket is reachable and enforces conditional writes
 * before accepting it.
 */
export function BucketLoginScreen({ onConnect, onUseHosted, draft, fetch: fetchImpl }: BucketLoginScreenProps) {
  const [endpoint, setEndpoint] = useState(draft?.endpoint ?? '')
  const [bucket, setBucket] = useState(draft?.bucket ?? '')
  const [region, setRegion] = useState(draft?.region ?? 'auto')
  const [prefix, setPrefix] = useState(draft?.prefix ?? '')
  const [accessKeyId, setAccessKeyId] = useState(draft?.accessKeyId ?? '')
  const [secretAccessKey, setSecretAccessKey] = useState('')
  const [accountName, setAccountName] = useState(draft?.accountName ?? '')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)

    let config
    try {
      config = normalizeBucketConfig({ endpoint, bucket, region, accessKeyId, secretAccessKey, prefix })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return
    }
    const name = accountName.trim()
    if (!name || !password) {
      setError('Account name and password are required')
      return
    }
    if (name.length > MAX_ACCOUNT_NAME_LENGTH) {
      setError(`Account name must be at most ${MAX_ACCOUNT_NAME_LENGTH} characters`)
      return
    }

    setLoading(true)
    try {
      // Proves the endpoint, bucket and credentials work, and that the service
      // enforces the create-only writes that keep streams consistent.
      const store = createBucketStore(config, fetchImpl)
      await store.checkConditionalWriteSupport()

      const { keyPair, storageKey, publicKey } = await deriveKeys(password, name)

      // The first sign-in registers the account's public key in the bucket.
      // Later sign-ins must derive the same key, which catches a wrong
      // password before it creates a second, empty library.
      const server = new ObjectStoreServer(store)
      const registered = (await server.getAccountConfig()).find(e => e.key === accountKeyConfigKey(name))
      if (registered && registered.value !== publicKey) {
        setError('Incorrect password for this account name.')
        setLoading(false)
        return
      }
      if (!registered && !await server.setAccountConfig(accountKeyConfigKey(name), publicKey)) {
        throw new Error('Could not register this account in the bucket.')
      }

      const userId = await bucketUserId(config, name)
      onConnect({ account: { config, accountName: name, userId, publicKey }, keyPair, storageKey })
    } catch (err) {
      setError(describeConnectionError(err))
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center py-12 px-4">
      <div className="max-w-md w-full">
        <div className="card p-8">
          <div className="text-center mb-6">
            <div className="mx-auto w-12 h-12 bg-blue-100 rounded-full flex items-center justify-center mb-4">
              <CircleStackIcon className="w-6 h-6 text-blue-600" />
            </div>
            <h1 className="text-xl font-bold text-gray-900">Connect your storage bucket</h1>
            <p className="text-sm text-gray-500 mt-2">
              Scribe stores your encrypted library in an S3-compatible bucket you own
              (Cloudflare R2, AWS S3, ...). Nothing is sent anywhere else.
            </p>
          </div>
          <form onSubmit={handleSubmit} className="space-y-4" noValidate>
            <Field
              id="bucket-endpoint" label="Endpoint" value={endpoint} onChange={setEndpoint} required
              placeholder="https://<account-id>.r2.cloudflarestorage.com"
            />
            <div className="grid grid-cols-2 gap-3">
              <Field id="bucket-name" label="Bucket" value={bucket} onChange={setBucket} required />
              <Field id="bucket-region" label="Region" value={region} onChange={setRegion} hint='"auto" for R2' />
            </div>
            <Field
              id="bucket-prefix" label="Folder prefix (optional)" value={prefix} onChange={setPrefix}
              placeholder="scribe/"
            />
            <Field
              id="bucket-access-key-id" label="Access key ID" value={accessKeyId} onChange={setAccessKeyId}
              required autoComplete="off"
            />
            <Field
              id="bucket-secret-access-key" label="Secret access key" value={secretAccessKey}
              onChange={setSecretAccessKey} type="password" required autoComplete="off"
              hint="Use a key limited to this bucket. It is saved in this browser until you sign out."
            />
            <hr className="border-gray-200" />
            <Field
              id="bucket-account-name" label="Account name" value={accountName} onChange={setAccountName}
              required autoComplete="username"
              hint="Any name or email. With your password it derives your encryption keys, so use the same one on every device."
            />
            <Field
              id="bucket-password" label="Password" value={password} onChange={setPassword}
              type="password" required autoComplete="current-password"
              hint="Never leaves this device. It cannot be recovered if lost."
            />
            {error && (
              <p role="alert" className="text-sm text-red-600">{error}</p>
            )}
            <button
              type="submit"
              disabled={loading}
              className="w-full px-4 py-2 bg-blue-600 text-white font-medium rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-50"
            >
              {loading ? 'Connecting...' : 'Connect'}
            </button>
            {onUseHosted && (
              <div className="text-center">
                <a
                  href="#"
                  onClick={e => { e.preventDefault(); onUseHosted() }}
                  className="text-sm text-blue-600 hover:text-blue-800"
                >
                  Sign in with a Scribe account instead
                </a>
              </div>
            )}
          </form>
        </div>
      </div>
    </div>
  )
}

interface BucketUnlockScreenProps {
  account: BucketAccount
  onUnlock: (result: BucketLoginResult) => void
  /** Sign out of the bucket account instead of unlocking. */
  onSignOut: () => void
}

/**
 * Password re-entry for a bucket account whose local storage is encrypted.
 * The password is checked by re-deriving the account's public key.
 */
export function BucketUnlockScreen({ account, onUnlock, onSignOut }: BucketUnlockScreenProps) {
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setLoading(true)
    setError(null)
    try {
      const { keyPair, storageKey, publicKey } = await deriveKeys(password, account.accountName)
      if (publicKey !== account.publicKey) {
        setError('Incorrect password')
        setLoading(false)
        return
      }
      onUnlock({ account, keyPair, storageKey })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unlock failed')
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center py-12 px-4">
      <div className="max-w-sm w-full">
        <div className="card p-8">
          <div className="text-center mb-6">
            <div className="mx-auto w-12 h-12 bg-blue-100 rounded-full flex items-center justify-center mb-4">
              <LockClosedIcon className="w-6 h-6 text-blue-600" />
            </div>
            <h1 className="text-xl font-bold text-gray-900">Unlock Encrypted Storage</h1>
            <p className="text-sm text-gray-500 mt-2">Enter your password to decrypt your local data.</p>
          </div>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label htmlFor="bucket-unlock-account" className="block text-sm font-medium text-gray-700 mb-1">Account name</label>
              <input
                id="bucket-unlock-account"
                value={account.accountName}
                readOnly
                className="w-full px-3 py-2 border border-gray-200 rounded-lg bg-gray-50 text-gray-500"
              />
            </div>
            <div>
              <label htmlFor="bucket-unlock-password" className="block text-sm font-medium text-gray-700 mb-1">Password</label>
              <input
                id="bucket-unlock-password"
                type="password"
                value={password}
                onChange={e => setPassword(e.target.value)}
                required
                autoFocus
                className={inputClass}
              />
            </div>
            {error && (
              <p role="alert" className="text-sm text-red-600">{error}</p>
            )}
            <button
              type="submit"
              disabled={loading}
              className="w-full px-4 py-2 bg-blue-600 text-white font-medium rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-50"
            >
              {loading ? 'Unlocking...' : 'Unlock'}
            </button>
            <div className="text-center">
              <a
                href="#"
                onClick={e => { e.preventDefault(); onSignOut() }}
                className="text-sm text-blue-600 hover:text-blue-800"
              >
                Sign out
              </a>
            </div>
          </form>
        </div>
      </div>
    </div>
  )
}
