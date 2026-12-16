import { describe, it, expect } from 'vitest'
import { resolveServerEnv, serverEnvDefines } from '../serverEnv'

const explicit = {
  VITE_API_URL: 'https://prod.supabase.co/functions/v1',
  VITE_API_KEY: 'prod-key',
  VITE_SUPABASE_PROJECT_URL: 'https://prod.supabase.co',
}
const integration = {
  SUPABASE_URL: 'https://branch.supabase.co/',
  SUPABASE_ANON_KEY: 'branch-anon-key',
}
const fromBranch = {
  VITE_SUPABASE_PROJECT_URL: 'https://branch.supabase.co',
  VITE_API_URL: 'https://branch.supabase.co/functions/v1',
  VITE_API_KEY: 'branch-anon-key',
}

describe('resolveServerEnv', () => {
  it('returns nothing when no variables are set, so the app keeps its localhost defaults', () => {
    expect(resolveServerEnv({})).toEqual({})
  })

  it('passes explicit VITE_* values through', () => {
    expect(resolveServerEnv(explicit)).toEqual(explicit)
  })

  it('uses the preview branch on Vercel preview builds even when explicit values exist', () => {
    expect(resolveServerEnv({ ...explicit, ...integration, VERCEL_ENV: 'preview' })).toEqual(fromBranch)
  })

  it('keeps explicit values on production builds', () => {
    expect(resolveServerEnv({ ...explicit, ...integration, VERCEL_ENV: 'production' })).toEqual(explicit)
  })

  it('falls back to integration variables when no explicit values are set', () => {
    expect(resolveServerEnv({ ...integration, VERCEL_ENV: 'production' })).toEqual(fromBranch)
  })

  it('accepts the NEXT_PUBLIC_ and publishable-key variants', () => {
    expect(resolveServerEnv({
      VERCEL_ENV: 'preview',
      NEXT_PUBLIC_SUPABASE_URL: 'https://branch.supabase.co',
      NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_x',
    })).toEqual({ ...fromBranch, VITE_API_KEY: 'sb_publishable_x' })
  })

  it('prefers the anon key over a publishable key from the same integration', () => {
    expect(resolveServerEnv({ ...integration, SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_x', VERCEL_ENV: 'preview' }).VITE_API_KEY)
      .toBe('branch-anon-key')
  })

  it('never mixes a branch URL with a production key', () => {
    // Integration URL without a key: the integration is incomplete, so the explicit set is used whole.
    expect(resolveServerEnv({ ...explicit, SUPABASE_URL: 'https://branch.supabase.co', VERCEL_ENV: 'preview' }))
      .toEqual(explicit)
  })

  it('ignores blank values', () => {
    expect(resolveServerEnv({ VITE_API_URL: '  ', SUPABASE_URL: '', SUPABASE_ANON_KEY: 'k' })).toEqual({})
  })
})

describe('serverEnvDefines', () => {
  it('produces import.meta.env defines with JSON-encoded values', () => {
    expect(serverEnvDefines({ ...integration, VERCEL_ENV: 'preview' })).toEqual({
      'import.meta.env.VITE_SUPABASE_PROJECT_URL': JSON.stringify('https://branch.supabase.co'),
      'import.meta.env.VITE_API_URL': JSON.stringify('https://branch.supabase.co/functions/v1'),
      'import.meta.env.VITE_API_KEY': JSON.stringify('branch-anon-key'),
    })
  })
})
