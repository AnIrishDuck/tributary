// The control record store and the IndexedDB delete helper, against fake-indexeddb.
import { describe, it, expect } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { deleteIndexedDatabase, idbControlStore } from '../src/index';

function openDatabase(factory: IDBFactory, name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(name, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('files');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

const names = async (factory: IDBFactory) => (await factory.databases()).map((db) => db.name);

describe('the control record store', () => {
  it('reports generation 0 and nothing pending for a name it has never seen', async () => {
    const store = idbControlStore(new IDBFactory());
    expect(await store.read('db')).toEqual({ generation: 0, destroyPending: false });
  });

  it('keeps a record per name, across separate store objects', async () => {
    const factory = new IDBFactory();
    const updated = await idbControlStore(factory).update('a', (r) => ({ generation: r.generation + 1, destroyPending: true }));
    expect(updated).toEqual({ generation: 1, destroyPending: true });
    const other = idbControlStore(factory);
    expect(await other.read('a')).toEqual({ generation: 1, destroyPending: true });
    expect(await other.read('b')).toEqual({ generation: 0, destroyPending: false });
  });

  it('applies concurrent updates one after another, losing none', async () => {
    const factory = new IDBFactory();
    const stores = [idbControlStore(factory), idbControlStore(factory), idbControlStore(factory)];
    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        stores[i % 3].update('db', (r) => ({ ...r, generation: r.generation + 1 }))),
    );
    expect((await stores[0].read('db')).generation).toBe(12);
  });

  it('changes nothing when the change function throws', async () => {
    const store = idbControlStore(new IDBFactory());
    await store.update('db', () => ({ generation: 3, destroyPending: false }));
    await expect(store.update('db', () => { throw new Error('no'); })).rejects.toThrow();
    expect(await store.read('db')).toEqual({ generation: 3, destroyPending: false });
  });

  it('does not leave a connection open that would block deleting its own database', async () => {
    const factory = new IDBFactory();
    await idbControlStore(factory).update('db', (r) => ({ ...r, generation: 1 }));
    await deleteIndexedDatabase('tributary-control', { factory, timeoutMs: 50 });
    expect(await names(factory)).toEqual([]);
  });
});

describe('deleteIndexedDatabase', () => {
  it('deletes a database nobody has open', async () => {
    const factory = new IDBFactory();
    (await openDatabase(factory, 'data')).close();
    expect(await names(factory)).toEqual(['data']);
    await deleteIndexedDatabase('data', { factory });
    expect(await names(factory)).toEqual([]);
  });

  it('succeeds for a database that does not exist', async () => {
    await deleteIndexedDatabase('never-created', { factory: new IDBFactory() });
  });

  it('rejects, and leaves the data, while another connection keeps the database open', async () => {
    const factory = new IDBFactory();
    const connection = await openDatabase(factory, 'data');
    await expect(deleteIndexedDatabase('data', { factory, timeoutMs: 50 })).rejects.toThrow(/still open/);
    expect(await names(factory)).toEqual(['data']);
    connection.close();
  });

  it('succeeds if the blocking connection closes before the timeout', async () => {
    const factory = new IDBFactory();
    const connection = await openDatabase(factory, 'data');
    const deleted = deleteIndexedDatabase('data', { factory, timeoutMs: 2000 });
    setTimeout(() => connection.close(), 30);
    await deleted;
    expect(await names(factory)).toEqual([]);
  });
});
