import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

const RETRY_MS = 5000

/**
 * Tiny atomic JSON file store. No native dependency, which keeps the app
 * buildable for every target without a compiler on the build machine.
 */
export class JsonFile<T> {
  private cache: T | null = null
  private writeTimer: NodeJS.Timeout | null = null

  constructor(
    private readonly file: string,
    private readonly fallback: () => T
  ) {}

  read(): T {
    if (this.cache) return this.cache
    try {
      if (existsSync(this.file)) {
        this.cache = JSON.parse(readFileSync(this.file, 'utf8')) as T
        return this.cache
      }
    } catch (err) {
      console.error(`[store] ${this.file} is corrupt, falling back to defaults`, err)
      // Keep what was there. A settings file broken by one stray comma still
      // holds every choice and the Hugging Face token, and writing the defaults
      // over it threw all of that away for good.
      try {
        renameSync(this.file, `${this.file}.corrupt-${Date.now()}`)
      } catch {
        /* nothing to keep */
      }
    }
    this.cache = this.fallback()
    this.writeNow()
    return this.cache
  }

  write(value: T): void {
    this.cache = value
    if (this.writeTimer) clearTimeout(this.writeTimer)
    this.writeTimer = setTimeout(() => this.writeNow(), 120)
  }

  /**
   * Writes the cached value to disk; false when that failed.
   *
   * A failure — a full disk, a file another program holds open for a moment —
   * is logged and retried, never thrown. Thrown from the 120 ms timer it raised
   * Electron's modal "A JavaScript error occurred in the main process" and
   * stopped the main thread; thrown while quitting it skipped `app.exit`, and on
   * Windows and Linux the app stayed running with no window. The value is still
   * in memory, and the next write or retry saves it.
   */
  writeNow(): boolean {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer)
      this.writeTimer = null
    }
    if (this.cache === null) return true
    try {
      const dir = dirname(this.file)
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, JSON.stringify(this.cache, null, 2), 'utf8')
      renameSync(tmp, this.file)
      return true
    } catch (err) {
      console.error(`[store] could not save ${this.file}: ${(err as Error).message}`)
      this.writeTimer = setTimeout(() => this.writeNow(), RETRY_MS)
      // A retry must not hold a quitting app open.
      this.writeTimer.unref?.()
      return false
    }
  }

  update(fn: (current: T) => T): T {
    const next = fn(this.read())
    this.write(next)
    return next
  }
}

/**
 * Deep merge that keeps arrays replaced rather than concatenated.
 *
 * A `null` in the patch means "nothing here" and leaves the base alone —
 * except where `nullable` (an object of the same shape, for settings the
 * defaults) holds `null` at that key: there `null` is a value like any other.
 * Without that, a patch could never clear `lastModelId` or `runtimeId` again
 * once they were set, while a hand-edited `null` for a string setting would
 * still fall back to its default instead of breaking whatever reads it.
 */
export function deepMerge<T>(base: T, patch: unknown, nullable?: unknown): T {
  if (patch === null || patch === undefined) return base
  if (Array.isArray(patch) || typeof patch !== 'object') return patch as T
  if (typeof base !== 'object' || base === null || Array.isArray(base)) return patch as T
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) }
  const shape = typeof nullable === 'object' && nullable !== null ? (nullable as Record<string, unknown>) : undefined
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    // `JSON.parse` makes `__proto__` an own property, and assigning it here
    // would swap the prototype of the object we are building rather than adding
    // a key. There is no route to Object.prototype from a fresh literal, so
    // this is hygiene rather than a hole — but it is two lines.
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
    if (v === null && shape && Object.hasOwn(shape, k) && shape[k] === null) {
      out[k] = null
      continue
    }
    out[k] = deepMerge((base as Record<string, unknown>)[k], v, shape?.[k])
  }
  return out as T
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Chat and design ids arrive from the renderer and are pasted straight into a
 * filename. They are all `randomUUID()` in practice, so insisting on that shape
 * costs nothing and keeps `../../` out of `join()`.
 */
export function assertStoreId(id: string, what: string): string {
  if (!isStoreId(id)) throw new Error(`Not a valid ${what} id`)
  return id
}

/** The non-throwing form, for walking a directory that may hold anything. */
export function isStoreId(id: string): boolean {
  return typeof id === 'string' && UUID.test(id)
}
