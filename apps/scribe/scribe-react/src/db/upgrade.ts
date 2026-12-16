import type { RemoteTributary, Versions } from 'tributary-client'

/**
 * Getting this tab onto a newer build of Scribe once its Tributary worker has
 * retired.
 *
 * A worker retires when newer code is using the database: either a newer tab
 * is open, or a newer build has opened the database on this device before and
 * left its version mark there. From then on every call fails with
 * UpgradeRequiredError, and the only way out is to load the newer build.
 *
 * A plain reload is not enough: the service worker serves the build it has
 * precached, which can be the very build that was just refused. So the
 * service worker is asked to update first, and the reload waits for the new
 * one to take over. Attempts are counted per tab so that a device that cannot
 * get a newer build (offline, or the deployed build is older than the
 * database after a rollback) stops reloading and says so instead.
 */

/** sessionStorage key counting automatic reloads since the app last worked. */
export const UPGRADE_ATTEMPTS_KEY = 'scribe-upgrade-attempts'

/** Automatic reloads before giving up and asking the user. */
export const MAX_UPGRADE_ATTEMPTS = 2

/** How long to wait for a new service worker to take over before reloading anyway. */
const ACTIVATION_TIMEOUT_MS = 10_000

/** The parts of a ServiceWorker this needs. */
export interface ServiceWorkerLike {
  readonly state: string
  addEventListener(type: 'statechange', listener: () => void): void
  removeEventListener(type: 'statechange', listener: () => void): void
}

/** The parts of a ServiceWorkerRegistration this needs. */
export interface ServiceWorkerRegistrationLike {
  readonly installing: ServiceWorkerLike | null
  readonly waiting: ServiceWorkerLike | null
  update(): Promise<unknown>
}

/** What the upgrade path touches outside this module; the browser's by default. */
export interface UpgradeEnvironment {
  /** Survives reloads of this tab only (sessionStorage). */
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  /** Absent when service workers are not supported. */
  serviceWorker?: { getRegistration(): Promise<ServiceWorkerRegistrationLike | undefined> }
  reload(): void
  activationTimeoutMs?: number
}

export function browserUpgradeEnvironment(): UpgradeEnvironment {
  return {
    storage: window.sessionStorage,
    serviceWorker: 'serviceWorker' in navigator ? navigator.serviceWorker : undefined,
    reload: () => window.location.reload(),
  }
}

/**
 * What the tab should show while it cannot use the database:
 * - `reloading`: the newer build is being fetched and the page will reload.
 * - `stuck`: automatic reloads did not help; the user has to act.
 */
export type UpgradeState =
  | { kind: 'reloading'; required: Versions }
  | { kind: 'stuck'; required: Versions }

/** How each connection's retirement was handled, so it is handled only once. */
const handled = new WeakMap<object, UpgradeState>()

/**
 * React to `remote` retiring by loading the newer build, at most
 * MAX_UPGRADE_ATTEMPTS times in a row, then report `stuck`.
 *
 * Also clears the attempt count once the worker has answered a call, which
 * proves this build is allowed to use the database. A load that is refused
 * never gets that far, so refusals keep counting across reloads.
 *
 * Watching the same connection again (React runs effects twice in
 * development) reports the same state without counting or reloading again.
 *
 * @returns a function that stops watching.
 */
export function watchForUpgrade(
  remote: Pick<RemoteTributary, 'onUpgradeRequired' | 'client'>,
  env: UpgradeEnvironment,
  onState: (state: UpgradeState) => void,
): () => void {
  let stopped = false

  remote.client.getHomeStream().then(
    () => { if (!handled.has(remote)) env.storage.removeItem(UPGRADE_ATTEMPTS_KEY) },
    () => { /* Refused or failed: nothing proven, keep the count. */ },
  )

  const off = remote.onUpgradeRequired((required) => {
    if (stopped) return
    let state = handled.get(remote)
    if (!state) {
      const attempts = Number(env.storage.getItem(UPGRADE_ATTEMPTS_KEY) ?? 0) || 0
      if (attempts >= MAX_UPGRADE_ATTEMPTS) {
        state = { kind: 'stuck', required }
      } else {
        env.storage.setItem(UPGRADE_ATTEMPTS_KEY, String(attempts + 1))
        state = { kind: 'reloading', required }
        void loadNewestBuild(env)
      }
      handled.set(remote, state)
    }
    onState(state)
  })

  return () => {
    stopped = true
    off()
  }
}

/**
 * Ask the service worker for the newest build, wait for it to take over, and
 * reload. Never rejects: if the update cannot be fetched the page reloads
 * anyway, and is then served whatever the service worker has.
 */
export async function loadNewestBuild(env: UpgradeEnvironment): Promise<void> {
  try {
    const registration = await env.serviceWorker?.getRegistration()
    if (registration) {
      await registration.update().catch((err) => {
        console.warn('[upgrade] Service worker update failed:', err)
      })
      const incoming = registration.installing ?? registration.waiting
      if (incoming) await settled(incoming, env.activationTimeoutMs ?? ACTIVATION_TIMEOUT_MS)
    }
  } catch (err) {
    console.warn('[upgrade] Could not check for a newer build:', err)
  }
  env.reload()
}

/**
 * Resolve once `worker` has activated, has failed to install (redundant), or
 * `timeoutMs` has passed. Scribe's service worker skips waiting, so it
 * activates even while older tabs are open.
 */
function settled(worker: ServiceWorkerLike, timeoutMs: number): Promise<void> {
  const done = () => worker.state === 'activated' || worker.state === 'redundant'
  if (done()) return Promise.resolve()
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      worker.removeEventListener('statechange', onChange)
      resolve()
    }
    const onChange = () => { if (done()) finish() }
    const timer = setTimeout(finish, timeoutMs)
    worker.addEventListener('statechange', onChange)
  })
}
