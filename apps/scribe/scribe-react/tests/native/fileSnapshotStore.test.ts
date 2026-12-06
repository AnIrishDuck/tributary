import { describe, it, expect } from 'vitest'
import { FileSnapshotStore, NativeFiles } from '../../src/native/fileSnapshotStore'

/** In-memory NativeFiles that records operations and can fail on demand. */
class MemoryFiles implements NativeFiles {
  readonly files = new Map<string, Uint8Array>()
  readonly dirs = new Set<string>()
  readonly log: string[] = []
  failRename = false

  async readFile(path: string) {
    const data = this.files.get(path)
    if (!data) throw new Error(`no such file: ${path}`)
    return data.slice()
  }

  async writeFile(path: string, data: Uint8Array) {
    const dir = path.slice(0, path.lastIndexOf('/'))
    if (!this.dirs.has(dir)) throw new Error(`no such directory: ${dir}`)
    this.log.push(`write ${path}`)
    this.files.set(path, data.slice())
  }

  async rename(from: string, to: string) {
    if (this.failRename) throw new Error('rename failed')
    const data = this.files.get(from)
    if (!data) throw new Error(`no such file: ${from}`)
    this.log.push(`rename ${from} -> ${to}`)
    this.files.delete(from)
    this.files.set(to, data)
  }

  async remove(path: string) {
    if (!this.files.delete(path)) throw new Error(`no such file: ${path}`)
  }

  async exists(path: string) {
    return this.files.has(path)
  }

  async mkdir(path: string) {
    this.dirs.add(path)
  }
}

const bytes = (...values: number[]) => new Uint8Array(values)

describe('FileSnapshotStore', () => {
  it('returns null when no snapshot has been written', async () => {
    const store = new FileSnapshotStore(new MemoryFiles(), 'snapshots')
    expect(await store.read('db')).toBeNull()
  })

  it('reads back what was written', async () => {
    const store = new FileSnapshotStore(new MemoryFiles(), 'snapshots')
    await store.write('db', bytes(1, 2, 3))
    expect(await store.read('db')).toEqual(bytes(1, 2, 3))
  })

  it('creates the snapshot directory before the first write', async () => {
    const files = new MemoryFiles()
    await new FileSnapshotStore(files, 'snapshots').write('db', bytes(1))
    expect(files.dirs.has('snapshots')).toBe(true)
  })

  it('writes to a temporary file and renames it into place', async () => {
    const files = new MemoryFiles()
    await new FileSnapshotStore(files, 'snapshots').write('db', bytes(1))

    expect(files.log).toEqual([
      'write snapshots/db.snapshot.tmp',
      'rename snapshots/db.snapshot.tmp -> snapshots/db.snapshot',
    ])
    expect([...files.files.keys()]).toEqual(['snapshots/db.snapshot'])
  })

  it('keeps the previous snapshot when a write fails before the rename', async () => {
    const files = new MemoryFiles()
    const store = new FileSnapshotStore(files, 'snapshots')
    await store.write('db', bytes(1, 1, 1))

    files.failRename = true
    await expect(store.write('db', bytes(2, 2, 2))).rejects.toThrow('rename failed')
    expect(await store.read('db')).toEqual(bytes(1, 1, 1))

    // A later write succeeds despite the leftover temporary file.
    files.failRename = false
    await store.write('db', bytes(3, 3, 3))
    expect(await store.read('db')).toEqual(bytes(3, 3, 3))
  })

  it('replaces an existing snapshot', async () => {
    const store = new FileSnapshotStore(new MemoryFiles(), 'snapshots')
    await store.write('db', bytes(1))
    await store.write('db', bytes(2))
    expect(await store.read('db')).toEqual(bytes(2))
  })

  it('keeps snapshots with different names apart', async () => {
    const store = new FileSnapshotStore(new MemoryFiles(), 'snapshots')
    await store.write('a', bytes(1))
    await store.write('b', bytes(2))
    expect(await store.read('a')).toEqual(bytes(1))
    expect(await store.read('b')).toEqual(bytes(2))
  })

  it('removes a snapshot along with any leftover temporary file', async () => {
    const files = new MemoryFiles()
    const store = new FileSnapshotStore(files, 'snapshots')
    await store.write('db', bytes(1))
    files.failRename = true
    await store.write('db', bytes(2)).catch(() => {})

    await store.remove('db')
    expect(files.files.size).toBe(0)
    expect(await store.read('db')).toBeNull()
  })

  it('treats removing a missing snapshot as a no-op', async () => {
    const store = new FileSnapshotStore(new MemoryFiles(), 'snapshots')
    await expect(store.remove('db')).resolves.toBeUndefined()
  })

  it('cannot be made to address files outside its directory', async () => {
    const files = new MemoryFiles()
    const store = new FileSnapshotStore(files, 'snapshots')
    await store.write('../../etc/passwd', bytes(1))

    const [path] = [...files.files.keys()]
    expect(path.startsWith('snapshots/')).toBe(true)
    expect(path.slice('snapshots/'.length)).not.toContain('/')
    expect(await store.read('../../etc/passwd')).toEqual(bytes(1))
  })
})
