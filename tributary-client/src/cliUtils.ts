import { createClient as createSupabaseClient } from '@supabase/supabase-js';
import { Server } from './server.js';
import { TributaryServer } from './tributaryServer.js';
import { deriveAuthKey } from './kdf.js';
import { logger } from './logger.js';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { PGlite } from '@electric-sql/pglite';

const AUTH_DIR = path.join(os.homedir(), '.tributary');
const AUTH_FILE = path.join(AUTH_DIR, 'auth.json');

interface StoredAuth {
  access_token: string;
  refresh_token: string;
  expires_at: number;
}

function getCliEnv() {
  const cliUrl = process.env.TRIBUTARY_CLI_URL;
  const cliKey = process.env.TRIBUTARY_CLI_KEY;
  if (!cliUrl) {
    throw new Error('TRIBUTARY_CLI_URL environment variable must be set');
  }
  if (!cliKey) {
    throw new Error('TRIBUTARY_CLI_KEY environment variable must be set');
  }
  return { cliUrl, cliKey };
}

function createSupabase() {
  const { cliUrl, cliKey } = getCliEnv();
  const supabaseUrl = new URL(cliUrl).origin;
  return createSupabaseClient(supabaseUrl, cliKey, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
  });
}

function readAuthFile(): StoredAuth | null {
  try {
    const data = fs.readFileSync(AUTH_FILE, 'utf8');
    return JSON.parse(data) as StoredAuth;
  } catch {
    return null;
  }
}

function writeAuthFile(auth: StoredAuth) {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  fs.writeFileSync(AUTH_FILE, JSON.stringify(auth, null, 2), { mode: 0o600 });
}

export async function cliLogin(email: string, password: string): Promise<void> {
  const supabase = createSupabase();
  const authKey = await deriveAuthKey(password, email);
  const { data, error } = await supabase.auth.signInWithPassword({ email, password: authKey });
  if (error) {
    throw new Error(`Login failed: ${error.message}`);
  }
  const session = data.session;
  if (!session) {
    throw new Error('Login failed: no session returned');
  }
  writeAuthFile({
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_at: session.expires_at ?? 0,
  });
  supabase.auth.stopAutoRefresh();
}

export async function cliLogout(): Promise<void> {
  try {
    fs.unlinkSync(AUTH_FILE);
  } catch {
    // Already logged out
  }
}

export async function getCliAuthToken(): Promise<string | null> {
  const auth = readAuthFile();
  if (!auth) {
    return null;
  }

  // If token is still valid (with 60s buffer), return it
  const now = Math.floor(Date.now() / 1000);
  if (auth.expires_at > now + 60) {
    return auth.access_token;
  }

  // Token expired — refresh it
  const supabase = createSupabase();
  const { data, error } = await supabase.auth.setSession({
    access_token: auth.access_token,
    refresh_token: auth.refresh_token,
  });
  if (error || !data.session) {
    logger.warn('Token refresh failed. Please run login again.');
    await supabase.auth.signOut({ scope: 'local' });
    return null;
  }
  writeAuthFile({
    access_token: data.session.access_token,
    refresh_token: data.session.refresh_token,
    expires_at: data.session.expires_at ?? 0,
  });
  await supabase.auth.signOut({ scope: 'local' });
  return data.session.access_token;
}

export async function createCliServer(): Promise<Server> {
  const { cliUrl, cliKey } = getCliEnv();
  const server = new TributaryServer(cliUrl, cliKey);
  const authToken = await getCliAuthToken();
  if (authToken) {
    server.setWriteAuthToken(authToken);
  }
  return server;
}

/** Postgres major version embedded in the PGlite release this package uses. */
export const PGLITE_POSTGRES_MAJOR = '19';

/**
 * Thrown when a local database directory was written by a different Postgres
 * major version than the one PGlite embeds. Postgres cannot open such a
 * directory, and PGlite has no pg_upgrade.
 */
export class IncompatibleDataDirectoryError extends Error {
  constructor(
    public readonly dbPath: string,
    public readonly foundVersion: string,
  ) {
    super(
      `The local database at ${dbPath} was created by Postgres ${foundVersion}, ` +
        `but this version of the tools runs Postgres ${PGLITE_POSTGRES_MAJOR} and cannot open it.\n` +
        `The local database is a cache of data stored on the server. To continue, move the ` +
        `directory aside (do not delete it until you have confirmed your data is back), ` +
        `then log in again and sync:\n` +
        `  mv ${dbPath} ${dbPath}.pg${foundVersion}`,
    );
    this.name = 'IncompatibleDataDirectoryError';
  }
}

/**
 * Throw IncompatibleDataDirectoryError if dbPath holds a data directory from a
 * different Postgres major version. A missing or empty directory is fine.
 */
export function assertCompatibleDataDirectory(dbPath: string): void {
  let found: string;
  try {
    found = fs.readFileSync(path.join(dbPath, 'PG_VERSION'), 'utf8').trim();
  } catch {
    return;
  }
  if (found !== PGLITE_POSTGRES_MAJOR) {
    throw new IncompatibleDataDirectoryError(dbPath, found);
  }
}

/**
 * Open (creating if necessary) an on-disk PGlite database for a CLI tool,
 * refusing early, with instructions, when the directory cannot be opened by
 * this Postgres version.
 */
export async function openCliDatabase(dbPath: string): Promise<PGlite> {
  assertCompatibleDataDirectory(dbPath);
  fs.mkdirSync(dbPath, { recursive: true });
  const db = new PGlite(dbPath);
  await db.waitReady;
  return db;
}
