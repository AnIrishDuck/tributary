import React, { useState, useEffect } from 'react'
import { RouterProvider, createHashRouter } from 'react-router'
import { routes } from './route'
import { TributaryProvider } from 'scribe-react-common/src/context/tributaryContext'
import { SyncStatusProvider } from 'scribe-react-common/src/context/syncStatusContext'
import { TributaryClient, TributaryServer, deriveAuthKey, deriveStreamSeed, deriveStorageKey, type Server } from 'tributary-client'
import { createClient as createSupabaseClient, SupabaseClient, Session } from '@supabase/supabase-js'
import nacl from 'tweetnacl'
import * as base64url from 'urlsafe-base64'
import { getPGlite, closePGlite, wipeDatabase } from './db/persistence'
import { CONFIG } from './config'
import { ShieldCheckIcon, ExclamationCircleIcon, LockClosedIcon } from '@heroicons/react/24/outline'
import SetPasswordPage from './pages/SetPasswordPage'
import { ensureHomeLibrary } from './storage/homeLibrary'
import { BucketLoginScreen, BucketUnlockScreen, type BucketLoginResult } from './pages/BucketLoginScreen'
import {
  type BucketAccount,
  clearBucketAccount,
  createBucketServer,
  loadBucketAccount,
  loadBucketDraft,
  saveBucketAccount,
} from './storage/bucketAccount'

// Create a Supabase auth client (only if project URL is configured).
// The default auth options (persistSession, autoRefreshToken, detectSessionInUrl
// all true) handle PWA lifecycle correctly — gotrue-js includes a built-in
// visibilitychange listener that refreshes tokens when the tab resumes.
let supabaseAuth: SupabaseClient | null = null
if (CONFIG.SUPABASE_PROJECT_URL && CONFIG.API_KEY) {
  supabaseAuth = createSupabaseClient(CONFIG.SUPABASE_PROJECT_URL, CONFIG.API_KEY)
}

// Detect password recovery redirect before Supabase processes the hash.
// Supabase redirects back with: #access_token=xxx&type=recovery
// The PASSWORD_RECOVERY event fires during createSupabaseClient() above,
// before any React listener is registered, so we detect it here instead.
const initialPasswordRecovery = window.location.hash.includes('type=recovery')

// When set, this deployment has no hosted sign-in: users always connect their
// own storage bucket.
const bucketOnly = CONFIG.STORAGE_BACKEND === 's3'

// Singleton to prevent multiple PGlite instances (WASM can only load once)
let clientPromise: Promise<{ client: TributaryClient; server: Server }> | null = null

/** Derive the per-account IndexedDB database name. */
function accountDbName(userId: string | undefined): string {
  return userId ? `${CONFIG.DB_NAME}-${userId}` : CONFIG.DB_NAME
}

/**
 * Build the Server for the signed-in account: the user's own bucket for a
 * bucket account, otherwise the hosted tributary server.
 */
function createServer(session: Session | null, bucketAccount: BucketAccount | null): Server {
  if (bucketAccount) {
    return createBucketServer(bucketAccount.config)
  }
  const server = new TributaryServer(CONFIG.API_URL, CONFIG.API_KEY)
  if (session?.access_token) {
    server.setWriteAuthToken(session.access_token)
  }
  return server
}

/** Where the signed-in account's data lives, for status and error screens. */
function storageLocation(bucketAccount: BucketAccount | null): string {
  return bucketAccount
    ? `${bucketAccount.config.endpoint}/${bucketAccount.config.bucket}/${bucketAccount.config.prefix}`
    : CONFIG.API_URL
}

// Create the tributary client for an account on the given server.
async function createTributaryClient(server: Server, userId: string | undefined, encryptionKey?: Uint8Array) {
  // Return existing promise if already creating
  if (clientPromise) {
    return clientPromise
  }

  clientPromise = (async () => {
    // Migrate: delete the legacy shared database if it exists.
    // Data is a local cache and can be re-synced from the server.
    if (userId && typeof indexedDB !== 'undefined' && indexedDB.databases) {
      const dbs = await indexedDB.databases()
      const legacyPgliteName = `/pglite/${CONFIG.DB_NAME}`
      if (dbs.some(db => db.name === CONFIG.DB_NAME || db.name === legacyPgliteName)) {
        try {
          await wipeDatabase(CONFIG.DB_NAME)
        } catch (err) {
          console.warn('[createTributaryClient] failed to clean up legacy DB:', err)
        }
      }
    }

    // Use a separate per-account IndexedDB database for encrypted storage so
    // the two formats never collide, and per-account wipes can target only
    // the relevant database.
    const baseDbName = accountDbName(userId)
    const dbName = encryptionKey ? `${baseDbName}-encrypted` : baseDbName
    const pglite = getPGlite(dbName, encryptionKey)

    return { client: new TributaryClient({ server, db: pglite }), server }
  })()

  return clientPromise
}

const router = createHashRouter(routes)

// localStorage key for the persisted root seed.  The root seed is equivalent to
// the signing private key — storing it in localStorage puts it on the same
// trust boundary as the Supabase refresh token that's already there.
// Scoped per Supabase user ID so multiple accounts can coexist.
const ROOT_SEED_STORAGE_PREFIX = 'scribe-root-seed'
const LEGACY_ROOT_SEED_KEY = 'scribe-root-seed'

function rootSeedKey(userId: string | undefined): string {
  return userId ? `${ROOT_SEED_STORAGE_PREFIX}-${userId}` : LEGACY_ROOT_SEED_KEY
}

function persistRootSeed(seed: Uint8Array, userId: string | undefined) {
  localStorage.setItem(rootSeedKey(userId), base64url.encode(Buffer.from(seed)))
}

function loadPersistedRootSeed(userId: string | undefined): Uint8Array | null {
  const key = rootSeedKey(userId)
  let raw = localStorage.getItem(key)
  if (!raw && userId) {
    // Migration: check the legacy unscoped key
    raw = localStorage.getItem(LEGACY_ROOT_SEED_KEY)
    if (raw) {
      // Migrate to scoped key and remove legacy
      localStorage.setItem(key, raw)
      localStorage.removeItem(LEGACY_ROOT_SEED_KEY)
    }
  }
  if (!raw) return null
  return new Uint8Array(base64url.decode(raw))
}

function clearPersistedRootSeed(userId: string | undefined) {
  localStorage.removeItem(rootSeedKey(userId))
}

// Check whether a Supabase session has exceeded the configurable expiry
// window. Supabase tracks `created_at` on every session (epoch seconds).
// We compare that against CONFIG.SESSION_EXPIRY_SECONDS so operators can
// extend sessions to e.g. one week for PWA use.
function isSessionExpired(session: Session): boolean {
  const createdAt = (session as any).created_at
  if (typeof createdAt !== 'number') return false
  const age = Math.floor(Date.now() / 1000) - createdAt
  return age > CONFIG.SESSION_EXPIRY_SECONDS
}

interface DerivedKeyPair {
  publicKey: Uint8Array
  secretKey: Uint8Array
}

/** Result returned by login/password-reentry screens. */
interface LoginResult {
  keyPair: DerivedKeyPair
  storageKey: Uint8Array
}

// Login screen shown when Supabase auth is configured but user is not signed in
function LoginScreen({ onLogin, onUseBucket }: { onLogin: (result: LoginResult) => void; onUseBucket: () => void }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [resetSent, setResetSent] = useState(false)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!supabaseAuth) return
    setLoading(true)
    setError(null)

    try {
      // Derive auth key from password
      const authKey = await deriveAuthKey(password, email)
      const { data: signInData, error: signInError } = await supabaseAuth.auth.signInWithPassword({ email, password: authKey })
      if (signInError) {
        setError(signInError.message)
        setLoading(false)
        return
      }

      // Derive root seed, keypair, and storage key.
      // The storage key is always derived so it's available if encrypted
      // storage is enabled; it's simply ignored otherwise.
      const [rootSeed, encKey] = await Promise.all([
        deriveStreamSeed(password, email, CONFIG.APP_ID),
        deriveStorageKey(password, email),
      ])
      const keyPair = nacl.sign.keyPair.fromSeed(rootSeed)
      onLogin({ keyPair, storageKey: encKey })
    } catch (err: any) {
      setError(err.message || 'Login failed')
    }
    setLoading(false)
  }

  async function handleForgotPassword(e: React.MouseEvent) {
    e.preventDefault()
    if (!supabaseAuth || !email) {
      setError('Please enter your email address first')
      return
    }
    setLoading(true)
    setError(null)

    const { error } = await supabaseAuth.auth.resetPasswordForEmail(email, {
      redirectTo: window.location.origin + window.location.pathname,
    })
    if (error) {
      setError(error.message)
    } else {
      setResetSent(true)
    }
    setLoading(false)
  }

  return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center py-12 px-4">
      <div className="max-w-sm w-full">
        <div className="card p-8">
          <div className="text-center mb-6">
            <div className="mx-auto w-12 h-12 bg-blue-100 rounded-full flex items-center justify-center mb-4">
              <LockClosedIcon className="w-6 h-6 text-blue-600" />
            </div>
            <h1 className="text-xl font-bold text-gray-900">Sign in to Scribe</h1>
          </div>
          {resetSent ? (
            <div className="text-center">
              <p className="text-sm text-gray-700">Check your email for a password reset link.</p>
            </div>
          ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Email</label>
              <input
                type="email"
                value={email}
                onChange={e => setEmail(e.target.value)}
                required
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Password</label>
              <input
                type="password"
                value={password}
                onChange={e => setPassword(e.target.value)}
                required
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              />
            </div>
            {error && (
              <p className="text-sm text-red-600">{error}</p>
            )}
            <button
              type="submit"
              disabled={loading}
              className="w-full px-4 py-2 bg-blue-600 text-white font-medium rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-50"
            >
              {loading ? 'Signing in...' : 'Sign in'}
            </button>
            <div className="text-center">
              <a
                href="#"
                onClick={handleForgotPassword}
                className="text-sm text-blue-600 hover:text-blue-800"
              >
                Forgot password?
              </a>
            </div>
            <div className="text-center">
              <a
                href="#"
                onClick={e => { e.preventDefault(); onUseBucket() }}
                className="text-sm text-blue-600 hover:text-blue-800"
              >
                Use your own storage bucket instead
              </a>
            </div>
          </form>
          )}
        </div>
      </div>
    </div>
  )
}

// Password re-entry screen shown on page reload when encrypted storage is enabled.
// The Supabase session is still valid, but the encryption key (derived from the
// password) is not persisted — the user must re-enter their password to unlock.
function PasswordReentryScreen({ email, onLogin }: { email: string; onLogin: (result: LoginResult) => void }) {
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!supabaseAuth) return
    setLoading(true)
    setError(null)

    try {
      // Re-authenticate to validate the password
      const authKey = await deriveAuthKey(password, email)
      const { error: signInError } = await supabaseAuth.auth.signInWithPassword({ email, password: authKey })
      if (signInError) {
        setError(signInError.message)
        setLoading(false)
        return
      }

      const [rootSeed, encKey] = await Promise.all([
        deriveStreamSeed(password, email, CONFIG.APP_ID),
        deriveStorageKey(password, email),
      ])
      const keyPair = nacl.sign.keyPair.fromSeed(rootSeed)
      onLogin({ keyPair, storageKey: encKey })
    } catch (err: any) {
      setError(err.message || 'Unlock failed')
    }
    setLoading(false)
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
              <label className="block text-sm font-medium text-gray-700 mb-1">Email</label>
              <input
                type="email"
                value={email}
                readOnly
                className="w-full px-3 py-2 border border-gray-200 rounded-lg bg-gray-50 text-gray-500"
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">Password</label>
              <input
                type="password"
                value={password}
                onChange={e => setPassword(e.target.value)}
                required
                autoFocus
                className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              />
            </div>
            {error && (
              <p className="text-sm text-red-600">{error}</p>
            )}
            <button
              type="submit"
              disabled={loading}
              className="w-full px-4 py-2 bg-blue-600 text-white font-medium rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-50"
            >
              {loading ? 'Unlocking...' : 'Unlock'}
            </button>
          </form>
        </div>
      </div>
    </div>
  )
}

function App() {
  const [client, setClient] = useState<TributaryClient | null>(null)
  const [server, setServer] = useState<Server | null>(null)
  const [session, setSession] = useState<Session | null>(null)
  // Bucket accounts ("bring your own storage"): signed in when bucketAccount is
  // set; choseBucket shows the bucket sign-in instead of the hosted one.
  const [bucketAccount, setBucketAccount] = useState<BucketAccount | null>(() => loadBucketAccount())
  const [choseBucket, setChoseBucket] = useState(() => loadBucketDraft() !== null)
  const [authReady, setAuthReady] = useState(!supabaseAuth) // skip auth gate if no supabase auth
  const [error, setError] = useState<string | null>(null)
  const [passwordRecovery, setPasswordRecovery] = useState(initialPasswordRecovery)
  const [derivedKeyPair, setDerivedKeyPair] = useState<DerivedKeyPair | null>(null)
  const [setupStep, setSetupStep] = useState<string | null>(null)

  const bucketMode = bucketOnly || choseBucket || bucketAccount !== null
  // A hosted session is ignored while a bucket account is in use.
  const hostedSession = bucketMode ? null : session
  const userId = bucketAccount ? bucketAccount.userId : hostedSession?.user?.id
  const accountEmail = bucketAccount ? bucketAccount.accountName : hostedSession?.user?.email
  const signedIn = bucketAccount !== null || hostedSession !== null
  // Whether this deployment has accounts at all (false only in local no-auth dev mode)
  const authRequired = bucketMode || !!supabaseAuth
  const ready = bucketMode || authReady

  // Encrypted storage state — key is derived from the user's password and
  // kept in memory only.  null means we haven't checked the account config yet.
  const [encryptedStorageEnabled, setEncryptedStorageEnabled] = useState<boolean | null>(null)
  const [storageKey, setStorageKey] = useState<Uint8Array | null>(null)
  const [needsPasswordReentry, setNeedsPasswordReentry] = useState(false)

  // Callback for LoginScreen / PasswordReentryScreen
  function handleLogin(result: LoginResult) {
    setDerivedKeyPair(result.keyPair)
    setStorageKey(result.storageKey)
    setNeedsPasswordReentry(false)
  }

  // Callback for BucketLoginScreen / BucketUnlockScreen
  function handleBucketLogin(result: BucketLoginResult) {
    saveBucketAccount(result.account)
    setBucketAccount(result.account)
    handleLogin(result)
  }

  // Logout: sign out of Supabase and reset in-memory state.
  // The per-account local database is preserved so the next login is fast.
  async function logout() {
    clearPersistedRootSeed(userId)
    if (bucketAccount) {
      // Drops the saved secret key; the rest is kept to prefill the next sign-in
      clearBucketAccount()
      setBucketAccount(null)
      setChoseBucket(true)
    } else if (supabaseAuth) {
      await supabaseAuth.auth.signOut()
    }
    try {
      await closePGlite()
    } catch (err) {
      console.error('closePGlite failed during logout:', err)
    }
    clientPromise = null
    setClient(null)
    setServer(null)
    setSession(null)
    setDerivedKeyPair(null)
    setStorageKey(null)
    setEncryptedStorageEnabled(null)
    setNeedsPasswordReentry(false)
  }

  // Clear: sign out, request deletion of this account's local database,
  // then hard-reload.  The reload is necessary because PGlite / IdbFs may
  // hold internal IndexedDB connections that prevent deleteDatabase from
  // completing — the reload closes them so the pending delete succeeds.
  async function clearAccount() {
    const baseDbName = accountDbName(userId)
    clearPersistedRootSeed(userId)
    if (bucketAccount) {
      clearBucketAccount()
    } else if (supabaseAuth) {
      await supabaseAuth.auth.signOut()
    }
    try {
      // Wipe both the plain and encrypted database variants for this account
      await wipeDatabase(baseDbName)
      await wipeDatabase(`${baseDbName}-encrypted`)
    } catch (err) {
      console.error('wipeDatabase failed during clear:', err)
    }
    window.location.reload()
  }

  // Listen for auth state changes
  useEffect(() => {
    if (!supabaseAuth) return

    // Get initial session
    supabaseAuth.auth.getSession().then(({ data: { session } }) => {
      if (session && isSessionExpired(session)) {
        // Persisted session has exceeded the configured expiry — force re-auth
        supabaseAuth!.auth.signOut()
        setSession(null)
      } else {
        setSession(session)
      }
      setAuthReady(true)
    })

    const { data: { subscription } } = supabaseAuth.auth.onAuthStateChange((event, session) => {
      setSession(session)
      setAuthReady(true)
      if (event === 'PASSWORD_RECOVERY') {
        setPasswordRecovery(true)
      }
    })

    return () => subscription.unsubscribe()
  }, [])

  // Check account config for encryptedStorage flag once we have a session.
  // This runs BEFORE client creation so we know whether to pass an encryption key.
  useEffect(() => {
    if (!ready || !signedIn) return
    // Skip if we already know (e.g. just logged in and storageKey is set)
    if (encryptedStorageEnabled !== null) return

    let mounted = true

    async function checkConfig() {
      try {
        const tempServer = createServer(hostedSession, bucketAccount)
        const config = await tempServer.getAccountConfig()
        const entry = config.find(e => e.key === 'encryptedStorage')
        const enabled = entry?.value === 'true'
        if (mounted) {
          setEncryptedStorageEnabled(enabled)
          if (enabled && !storageKey) {
            // Persisted session but no password-derived key in memory — prompt
            setNeedsPasswordReentry(true)
          }
        }
      } catch (err) {
        console.error('Failed to check account config:', err)
        // Fail-open to unencrypted so the app remains usable
        if (mounted) setEncryptedStorageEnabled(false)
      }
    }

    checkConfig()
    return () => { mounted = false }
  }, [ready, hostedSession, bucketAccount, encryptedStorageEnabled, storageKey])

  // Initialize tributary client once we have a session (or auth is not configured)
  // and the encrypted-storage config check has completed.
  useEffect(() => {
    if (!ready) return
    // If auth is configured, require a session before initializing
    if (authRequired && !signedIn) return
    // Wait for the encrypted-storage config check to complete
    if (authRequired && encryptedStorageEnabled === null) return
    // If encrypted storage is enabled, wait for the password-derived key
    if (encryptedStorageEnabled && !storageKey) return

    let mounted = true

    async function init() {
      try {
        const { client: newClient, server: newServer } = await createTributaryClient(
          createServer(hostedSession, bucketAccount),
          userId,
          encryptedStorageEnabled ? storageKey ?? undefined : undefined
        )
        if (mounted) {
          setClient(newClient)
          setServer(newServer)
        }

        // Keep write token fresh on session changes (hosted server only)
        if (supabaseAuth && newServer instanceof TributaryServer) {
          // Proactively update token when Supabase auto-refreshes it
          const { data: { subscription } } = supabaseAuth.auth.onAuthStateChange((_event, session) => {
            newServer.setWriteAuthToken(session?.access_token ?? undefined)
          })

          // Force-refresh the token when a 401 is received (e.g. after
          // the browser tab was suspended and auto-refresh didn't fire)
          newServer.setAuthTokenRefresher(async () => {
            const { data, error } = await supabaseAuth!.auth.refreshSession()
            if (error || !data.session) return undefined
            return data.session.access_token
          })

          return () => subscription.unsubscribe()
        }
      } catch (err) {
        if (mounted) {
          setError(`Failed to initialize client: ${err}`)
        }
      }
    }

    let unsubscribe: (() => void) | undefined
    init().then(cleanup => {
      unsubscribe = cleanup
    })

    return () => {
      mounted = false
      unsubscribe?.()
    }
  }, [ready, authRequired, hostedSession, bucketAccount, encryptedStorageEnabled, storageKey])

  // Persist the root seed when encrypted storage is NOT enabled, so that PWA
  // restarts can re-derive the key pair without prompting for the password.
  // When encrypted storage IS enabled, never persist the seed — the user must
  // re-enter their password on every page load.
  useEffect(() => {
    if (!derivedKeyPair || encryptedStorageEnabled === null) return
    if (encryptedStorageEnabled) {
      // Ensure no seed is persisted when encryption is active
      clearPersistedRootSeed(userId)
    } else {
      // Persist seed for auto-recovery on reload
      // Recover the seed from the secret key (first 32 bytes of the 64-byte Ed25519 secret key)
      persistRootSeed(derivedKeyPair.secretKey.slice(0, 32), userId)
    }
  }, [derivedKeyPair, encryptedStorageEnabled])

  // Post-login home stream registration: re-derive and register the home key.
  // Updates setupStep so the UI can show progress during the multi-step process.
  // Includes a timeout to detect when the local database is stuck (e.g.
  // corrupted IndexedDB) so the user can recover instead of spinning forever.
  useEffect(() => {
    if (!client || !derivedKeyPair || !signedIn) return

    let mounted = true
    let timedOut = false

    async function registerHomeKey() {
      const t0 = performance.now()
      const elapsed = () => `${(performance.now() - t0).toFixed(0)}ms`
      try {
        console.log(`[registerHomeKey] start`)
        if (mounted) setSetupStep('Registering encryption keys...')
        await client!.addWriteKey(CONFIG.APP_ID, derivedKeyPair!.secretKey)
        console.log(`[registerHomeKey] addWriteKey done at ${elapsed()}`)

        if (bucketAccount) {
          // A bucket account has no separate signup: its first sign-in creates
          // the home library, later ones sync and adopt the existing one.
          clearTimeout(timeoutId)
          if (mounted) setSetupStep('Syncing your library...')
          const outcome = await ensureHomeLibrary(client!, derivedKeyPair!)
          console.log(`[registerHomeKey] home library ${outcome} at ${elapsed()}`)
        } else {
          const existingHome = await client!.getHomeStream()
          console.log(`[registerHomeKey] getHomeStream done at ${elapsed()}, exists=${!!existingHome}`)
          if (!existingHome) {
            if (mounted) setSetupStep('Setting up your library...')
            const publicKeyBase64 = base64url.encode(Buffer.from(derivedKeyPair!.publicKey))
            await client!.setHomeStream(publicKeyBase64)
            console.log(`[registerHomeKey] setHomeStream done at ${elapsed()}`)
          }

          // Database setup completed — clear the stuck-database timeout before
          // starting sync, which can legitimately take a long time for large
          // streams without indicating a problem.
          clearTimeout(timeoutId)

          if (mounted) setSetupStep('Syncing your library...')
          const publicKeyBase64 = base64url.encode(Buffer.from(derivedKeyPair!.publicKey))
          const stream = await client!.get(CONFIG.APP_ID, publicKeyBase64)
          console.log(`[registerHomeKey] get stream done at ${elapsed()}, found=${!!stream}`)
          if (stream) {
            await stream.sync(1000)
            console.log(`[registerHomeKey] initial sync done at ${elapsed()}`)
          }
        }
      } catch (err) {
        console.error(`[registerHomeKey] failed at ${elapsed()}:`, err)
        if (bucketAccount && mounted && !timedOut) {
          // Without the home library a bucket account is unusable, so say so
          // instead of continuing into an empty app.
          setError(`Failed to set up your library in the bucket: ${err}`)
        }
      }

      if (mounted && !timedOut) {
        setSetupStep(null)
        setDerivedKeyPair(null)
      }
    }

    const timeoutId = setTimeout(() => {
      if (mounted) {
        timedOut = true
        console.error('[app] registerHomeKey timed out — local database may be stuck')
        setError(
          'Setup timed out. Your browser\'s local database may be corrupted. ' +
          'Try clearing site data for this origin, or close other tabs that may have this site open.'
        )
        setSetupStep(null)
        setDerivedKeyPair(null)
      }
    }, 15_000)

    registerHomeKey()

    return () => {
      mounted = false
      clearTimeout(timeoutId)
      setSetupStep(null)
    }
  }, [client, derivedKeyPair, hostedSession, bucketAccount])

  // Recover from missing home stream without forcing re-login.
  // This happens when the page is refreshed (or the PWA resumes) before the
  // initial registerHomeKey flushes to IndexedDB — the Supabase session
  // survives (localStorage) but PGlite's writes are lost and derivedKeyPair
  // (React state) is gone.
  //
  // When encrypted storage is enabled this recovery path is skipped — the
  // password reentry screen will provide both the keypair and storage key.
  //
  // If we have a persisted root seed we can re-derive the key pair and
  // re-run registration without prompting for the password.  Only force
  // re-authentication as a last resort when no root seed is available.
  useEffect(() => {
    if (!client || derivedKeyPair || passwordRecovery) return
    // Encrypted storage requires the password — don't try auto-recovery
    if (encryptedStorageEnabled) return

    let mounted = true

    client.getHomeStream().then(homeStream => {
      if (!homeStream && mounted) {
        const rootSeed = loadPersistedRootSeed(userId)
        if (rootSeed) {
          console.info('[app] No home stream — restoring key pair from persisted root seed')
          const keyPair = nacl.sign.keyPair.fromSeed(rootSeed)
          setDerivedKeyPair(keyPair)
        } else {
          console.warn('[app] No home stream and no persisted root seed — forcing re-authentication')
          logout().then(() => window.location.reload())
        }
      }
    })

    return () => { mounted = false }
  }, [client, derivedKeyPair, passwordRecovery, encryptedStorageEnabled])

  // Show SetPasswordPage during password recovery flow (wait for client to be ready)
  if (passwordRecovery && session && supabaseAuth && client && !bucketMode) {
    return (
      <SetPasswordPage
        supabase={supabaseAuth}
        session={session}
        client={client}
        onComplete={() => setPasswordRecovery(false)}
      />
    )
  }

  // Show the bucket sign-in when the user (or the deployment) chose to store
  // data in their own bucket and no bucket account is connected yet.
  if (bucketMode && !bucketAccount) {
    return (
      <BucketLoginScreen
        onConnect={handleBucketLogin}
        draft={loadBucketDraft()}
        onUseHosted={supabaseAuth && !bucketOnly ? () => setChoseBucket(false) : undefined}
      />
    )
  }

  // Show login screen if auth is configured but user is not signed in
  if (supabaseAuth && authReady && !session) {
    return <LoginScreen onLogin={handleLogin} onUseBucket={() => setChoseBucket(true)} />
  }

  // Show password re-entry screen when encrypted storage is enabled but the
  // password-derived key is not in memory (e.g. page reload).
  if (needsPasswordReentry && bucketAccount) {
    return <BucketUnlockScreen account={bucketAccount} onUnlock={handleBucketLogin} onSignOut={logout} />
  }
  if (needsPasswordReentry && session) {
    return <PasswordReentryScreen email={session.user.email!} onLogin={handleLogin} />
  }

  // Show setup screen during initial account registration (registerHomeKey).
  // This prevents the main app from rendering with an empty DB, which would
  // flash "No libraries yet" before sync completes.
  if (derivedKeyPair) {
    const step = setupStep || (!client ? 'Connecting to Tributary...' : 'Preparing...')
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center py-12 px-4">
        <div className="text-center">
          <div className="mx-auto w-16 h-16 bg-blue-100 rounded-full flex items-center justify-center mb-6 animate-pulse">
            <ShieldCheckIcon className="w-8 h-8 text-blue-600" />
          </div>
          <h2 className="text-2xl font-bold text-gray-900 mb-2">Setting up Scribe</h2>
          <p className="text-gray-600 mb-6">{step}</p>
          <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
        </div>
      </div>
    )
  }

  if (error) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center py-12 px-4">
        <div className="max-w-lg w-full">
          <div className="card p-8 text-center">
            <div className="mx-auto w-16 h-16 bg-red-100 rounded-full flex items-center justify-center mb-6">
              <ExclamationCircleIcon className="w-8 h-8 text-red-600" />
            </div>
            <h1 className="text-2xl font-bold text-gray-900 mb-3">Initialization Error</h1>
            <p className="text-gray-700 mb-6">{error}</p>
            <div className="bg-gray-50 rounded-lg p-4 text-left mb-6">
              <p className="text-xs text-gray-500 font-semibold mb-1">{bucketAccount ? 'Storage bucket' : 'Server URL'}</p>
              <p className="text-sm font-mono text-gray-700 break-all">{storageLocation(bucketAccount)}</p>
            </div>
            <div className="flex flex-col gap-3">
              <button
                onClick={() => window.location.reload()}
                className="inline-flex items-center justify-center px-6 py-3 border border-transparent text-base font-medium rounded-lg shadow-sm text-white bg-blue-600 hover:bg-blue-700 transition-colors"
              >
                <svg className="w-5 h-5 mr-2" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
                </svg>
                Try Again
              </button>
              <button
                onClick={async () => {
                  await clearAccount()
                  window.location.reload()
                }}
                className="inline-flex items-center justify-center px-6 py-3 border border-gray-300 text-base font-medium rounded-lg shadow-sm text-gray-700 bg-white hover:bg-gray-50 transition-colors"
              >
                Clear Local Data &amp; Retry
              </button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  if (!client) {
    return (
      <div className="min-h-screen bg-gray-50 flex items-center justify-center py-12 px-4">
        <div className="text-center">
          <div className="mx-auto w-16 h-16 bg-blue-100 rounded-full flex items-center justify-center mb-6 animate-pulse">
            <ShieldCheckIcon className="w-8 h-8 text-blue-600" />
          </div>
          <h2 className="text-2xl font-bold text-gray-900 mb-2">Connecting to Tributary...</h2>
          <p className="text-gray-600 mb-6">Establishing secure connection</p>
          <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div>
          <p className="text-sm text-gray-500 mt-6 font-mono">{storageLocation(bucketAccount)}</p>
        </div>
      </div>
    )
  }

  return (
    <SyncStatusProvider client={client}>
      <TributaryProvider client={client} server={server} logout={logout} clearAccount={clearAccount} session={signedIn ? { userId, email: accountEmail } : null}>
        <RouterProvider router={router} />
      </TributaryProvider>
    </SyncStatusProvider>
  )
}

export default App
