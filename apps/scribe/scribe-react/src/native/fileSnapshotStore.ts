import type { SnapshotStore } from 'tributary-client'

/**
 * The file operations a FileSnapshotStore needs. Paths are relative to a
 * directory the implementation chooses (the native app's data directory).
 */
export interface NativeFiles {
  readFile(path: string): Promise<Uint8Array>
  writeFile(path: string, data: Uint8Array): Promise<void>
  /** Rename a file, replacing any file already at `to`. */
  rename(from: string, to: string): Promise<void>
  remove(path: string): Promise<void>
  exists(path: string): Promise<boolean>
  /** Create a directory and any missing parents. A no-op if it exists. */
  mkdir(path: string): Promise<void>
}

/**
 * SnapshotStore that keeps each snapshot as a file.
 *
 * Writes go to a temporary file which is then renamed over the real one, so
 * a crash mid-write leaves the previous snapshot intact.
 */
export class FileSnapshotStore implements SnapshotStore {
  constructor(
    private readonly files: NativeFiles,
    private readonly dir: string
  ) {}

  async read(name: string): Promise<Uint8Array | null> {
    const path = this.path(name)
    if (!(await this.files.exists(path))) return null
    return this.files.readFile(path)
  }

  async write(name: string, data: Uint8Array): Promise<void> {
    await this.files.mkdir(this.dir)
    const path = this.path(name)
    const tmp = `${path}.tmp`
    await this.files.writeFile(tmp, data)
    await this.files.rename(tmp, path)
  }

  async remove(name: string): Promise<void> {
    const path = this.path(name)
    for (const candidate of [path, `${path}.tmp`]) {
      if (await this.files.exists(candidate)) {
        await this.files.remove(candidate)
      }
    }
  }

  private path(name: string): string {
    // Snapshot names come from database names; encode them so a name can
    // never address a file outside the snapshot directory.
    return `${this.dir}/${encodeURIComponent(name)}.snapshot`
  }
}
