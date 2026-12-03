import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  assertCompatibleDataDirectory,
  IncompatibleDataDirectoryError,
  openCliDatabase,
  PGLITE_POSTGRES_MAJOR,
} from '../src/cliUtils.js';

describe('CLI data directory guard', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tributary-cli-db-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('creates and reopens a database, and the version constant matches PGlite', async () => {
    const dbPath = path.join(dir, 'nested', 'db');
    const db = await openCliDatabase(dbPath);
    await db.exec(`CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('kept')`);
    await db.close();

    // If this fails after a PGlite upgrade, update PGLITE_POSTGRES_MAJOR.
    expect(fs.readFileSync(path.join(dbPath, 'PG_VERSION'), 'utf8').trim()).toBe(PGLITE_POSTGRES_MAJOR);

    const reopened = await openCliDatabase(dbPath);
    const { rows } = await reopened.query<{ v: string }>('SELECT v FROM t');
    expect(rows).toEqual([{ v: 'kept' }]);
    await reopened.close();
  });

  it('accepts a missing or empty directory', () => {
    expect(() => assertCompatibleDataDirectory(path.join(dir, 'missing'))).not.toThrow();
    expect(() => assertCompatibleDataDirectory(dir)).not.toThrow();
  });

  it('refuses a data directory from another Postgres major version without touching it', async () => {
    fs.writeFileSync(path.join(dir, 'PG_VERSION'), '17\n');
    fs.writeFileSync(path.join(dir, 'marker'), 'old data');

    await expect(openCliDatabase(dir)).rejects.toBeInstanceOf(IncompatibleDataDirectoryError);
    await expect(openCliDatabase(dir)).rejects.toThrow(/Postgres 17/);

    expect(fs.readdirSync(dir).sort()).toEqual(['PG_VERSION', 'marker']);
    expect(fs.readFileSync(path.join(dir, 'marker'), 'utf8')).toBe('old data');
  });
});
