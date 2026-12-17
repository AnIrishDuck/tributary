/**
 * The control record store: one small record per database name, kept in its
 * own IndexedDB database so that it can be read without opening — and
 * survives the deletion of — the database it describes. See "Generations" in
 * protocol.ts. Its name, store and field names are part of the frozen core.
 *
 * Every operation opens the control database, runs one transaction and closes
 * it again, so it is never what blocks anything else.
 */
import type { ControlRecord, ControlStoreLike } from './protocol.js';

const CONTROL_DB = 'tributary-control';
const STORE = 'databases';

function normalise(value: unknown): ControlRecord {
  const record = (value ?? {}) as Partial<ControlRecord>;
  return {
    generation: typeof record.generation === 'number' ? record.generation : 0,
    destroyPending: record.destroyPending === true,
  };
}

function open(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(CONTROL_DB, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Could not open the Tributary control database'));
    request.onblocked = () => reject(new Error('The Tributary control database is blocked'));
  });
}

async function transact(
  factory: IDBFactory,
  mode: IDBTransactionMode,
  name: string,
  change?: (current: ControlRecord) => ControlRecord,
): Promise<ControlRecord> {
  const db = await open(factory);
  try {
    return await new Promise<ControlRecord>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const store = tx.objectStore(STORE);
      let result: ControlRecord = normalise(undefined);
      const get = store.get(name);
      get.onsuccess = () => {
        result = normalise(get.result);
        if (change) {
          try {
            result = normalise(change(result));
            store.put(result, name);
          } catch (e) {
            reject(e);
            tx.abort();
          }
        }
      };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error ?? new Error('Tributary control transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('Tributary control transaction aborted'));
    });
  } finally {
    db.close();
  }
}

/** Control records in IndexedDB. `factory` defaults to the global `indexedDB`. */
export function idbControlStore(factory: IDBFactory = indexedDB): ControlStoreLike {
  return {
    read: (name) => transact(factory, 'readonly', name),
    update: (name, change) => transact(factory, 'readwrite', name, change),
  };
}

/**
 * Delete an IndexedDB database, for use in a `destroy` callback.
 *
 * Unlike a bare `deleteDatabase`, being blocked counts as failure: if another
 * connection still has the database open after `timeoutMs` the promise
 * rejects, so a deletion that did not happen is never reported as done. (The
 * browser still carries the request out if the connection closes later.)
 * Deleting a database that does not exist succeeds.
 */
export function deleteIndexedDatabase(
  name: string,
  options: { timeoutMs?: number; factory?: IDBFactory } = {},
): Promise<void> {
  const factory = options.factory ?? indexedDB;
  const timeoutMs = options.timeoutMs ?? 5000;
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const done = (error?: unknown) => {
      if (timer) clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const request = factory.deleteDatabase(name);
    request.onsuccess = () => done();
    request.onerror = () => done(request.error ?? new Error(`Could not delete IndexedDB database "${name}"`));
    request.onblocked = () => {
      timer ??= setTimeout(
        () => done(new Error(`IndexedDB database "${name}" is still open elsewhere and could not be deleted`)),
        timeoutMs,
      );
    };
  });
}
