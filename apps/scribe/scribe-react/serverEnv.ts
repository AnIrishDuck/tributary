// Decides which Supabase project a build of scribe-react talks to.
//
// Two possible sources, always taken as a unit so a URL and key from different
// projects are never mixed:
//  - explicit: VITE_API_URL / VITE_API_KEY / VITE_SUPABASE_PROJECT_URL, set by hand
//    (e.g. on the Vercel project for Production);
//  - integration: the variables the Supabase <-> Vercel integration writes for
//    each preview branch (SUPABASE_URL, SUPABASE_ANON_KEY, and the NEXT_PUBLIC_ /
//    publishable-key variants).
//
// Vercel preview builds prefer the integration, so a PR whose Supabase preview
// branch exists gets its own database; every other build prefers explicit values.

export interface ServerEnv {
  VITE_API_URL?: string
  VITE_API_KEY?: string
  VITE_SUPABASE_PROJECT_URL?: string
}

type Env = Record<string, string | undefined>

const INTEGRATION_URL_VARS = ['SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL']
// Legacy JWT anon keys first: they work whether or not a function verifies JWTs.
const INTEGRATION_KEY_VARS = [
  'SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'SUPABASE_PUBLISHABLE_KEY',
  'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
]

function firstSet(env: Env, names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name]?.trim()
    if (value) return value
  }
  return undefined
}

function fromIntegration(env: Env): ServerEnv | null {
  const url = firstSet(env, INTEGRATION_URL_VARS)
  const key = firstSet(env, INTEGRATION_KEY_VARS)
  if (!url || !key) return null
  const projectUrl = url.replace(/\/+$/, '')
  return { VITE_SUPABASE_PROJECT_URL: projectUrl, VITE_API_URL: `${projectUrl}/functions/v1`, VITE_API_KEY: key }
}

function fromExplicit(env: Env): ServerEnv | null {
  const explicit: ServerEnv = {}
  for (const name of ['VITE_API_URL', 'VITE_API_KEY', 'VITE_SUPABASE_PROJECT_URL'] as const) {
    const value = env[name]?.trim()
    if (value) explicit[name] = value
  }
  return Object.keys(explicit).length > 0 ? explicit : null
}

/** Resolve the server settings for a build; {} means "use the app's localhost defaults". */
export function resolveServerEnv(env: Env): ServerEnv {
  const integration = fromIntegration(env)
  const explicit = fromExplicit(env)
  if (env.VERCEL_ENV === 'preview' && integration) return integration
  return explicit ?? integration ?? {}
}

/** Vite `define` entries that bake the resolved settings into import.meta.env. */
export function serverEnvDefines(env: Env): Record<string, string> {
  const defines: Record<string, string> = {}
  for (const [name, value] of Object.entries(resolveServerEnv(env))) {
    defines[`import.meta.env.${name}`] = JSON.stringify(value)
  }
  return defines
}
