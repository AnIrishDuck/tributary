import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))

/** supabase/ directory of the repository. */
export const SUPABASE_DIR = path.resolve(here, '..', '..')
export const SEED_PATH = path.join(SUPABASE_DIR, 'seed.sql')
export const MIGRATIONS_DIR = path.join(SUPABASE_DIR, 'migrations')
