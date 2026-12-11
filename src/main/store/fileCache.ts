import { statSync } from 'node:fs'

/**
 * A parsed file, kept until the file changes.
 *
 * The project index re-read and re-parsed its metadata — every chunk's text, tens
 * of megabytes on a large repository — on every `status()` and every search, and
 * the agent asks for the status several times per step. Keyed on modification
 * time and size, so a rebuild is picked up on the next read — and handed over
 * with `set` by the code that wrote it, since those two can miss one. Only the
 * last few files are kept: an index is large, and one project is open at a time.
 */
export class FileCache<T> {
  private entries = new Map<string, { mtimeMs: number; size: number; value: T | null }>()

  constructor(
    private readonly load: (path: string) => T | null,
    private readonly limit = 4
  ) {}

  get(path: string): T | null {
    let mtimeMs: number
    let size: number
    try {
      ;({ mtimeMs, size } = statSync(path))
    } catch {
      this.entries.delete(path)
      return null
    }

    const hit = this.entries.get(path)
    if (hit && hit.mtimeMs === mtimeMs && hit.size === size) {
      // Most recently used last, which is all the eviction below needs.
      this.entries.delete(path)
      this.entries.set(path, hit)
      return hit.value
    }

    const value = this.load(path)
    this.keep(path, { mtimeMs, size, value })
    return value
  }

  /**
   * What a file holds now, from the code that has just written it.
   *
   * `get` cannot always tell on its own. File times move in steps — NTFS takes
   * them from a clock that ticks every 15.6 ms by default, FAT32 rounds them to
   * two seconds — so a file replaced within one step by another of the same
   * size looks unchanged, and `get` would go on answering with the old one.
   */
  set(path: string, value: T): void {
    let mtimeMs: number
    let size: number
    try {
      ;({ mtimeMs, size } = statSync(path))
    } catch {
      this.entries.delete(path)
      return
    }
    this.keep(path, { mtimeMs, size, value })
  }

  private keep(path: string, entry: { mtimeMs: number; size: number; value: T | null }): void {
    this.entries.delete(path)
    this.entries.set(path, entry)
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }
}
