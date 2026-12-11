import { existsSync, lstatSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { platform } from 'node:process'

export interface RenameOptions {
  rename?: (from: string, to: string) => void
  sleep?: (ms: number) => Promise<void>
  /** How long to keep trying, in total. */
  budgetMs?: number
  /** Whether a lock is worth waiting out at all — only Windows has that kind. */
  retry?: boolean
}

const LOCKED = new Set(['EPERM', 'EBUSY', 'EACCES'])

/**
 * A rename that waits out a passing lock.
 *
 * On Windows, Defender (and other scanners, and the search indexer) open a
 * freshly unpacked .exe or .dll for a moment, and a folder with an open file in
 * it cannot be renamed. The install failed there and threw away a CUDA
 * download of a gigabyte. Waiting a few seconds is all it takes.
 */
export async function renameWithRetry(from: string, to: string, opts: RenameOptions = {}): Promise<void> {
  const rename = opts.rename ?? renameSync
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const budget = opts.budgetMs ?? 10_000
  const retry = opts.retry ?? platform === 'win32'
  let waited = 0
  let delay = 100
  for (;;) {
    try {
      rename(from, to)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? ''
      if (!retry || !LOCKED.has(code) || waited >= budget) throw err
      const wait = Math.min(delay, budget - waited)
      await sleep(wait)
      waited += wait
      delay = Math.min(delay * 2, 2000)
    }
  }
}

/**
 * Puts a freshly unpacked runtime in place of the installed one.
 *
 * An update used to unpack straight over the installed runtime — truncating the
 * very binary and libraries a loaded model was running from, which on macOS and
 * Linux takes the running llama-server down with a bus error, and leaving
 * neither version whole if the unpack failed half way. Now the new one is
 * unpacked beside it and swapped in by renaming: a running process keeps the
 * files it has open, and a failed install leaves the old runtime as it was.
 *
 * On Windows a folder with a running executable in it cannot be renamed; that
 * fails before anything has changed, and the caller says to unload first. A
 * scanner's passing lock is waited out instead (see `renameWithRetry`).
 */
export async function replaceDirectory(staging: string, target: string, opts: RenameOptions = {}): Promise<void> {
  const retired = `${target}.old-${Date.now()}`
  const hadOld = existsSync(target)
  if (hadOld) await renameWithRetry(target, retired, opts)
  try {
    await renameWithRetry(staging, target, opts)
  } catch (err) {
    if (hadOld) await renameWithRetry(retired, target, opts)
    throw err
  }
  if (hadOld) removeQuietly(retired)
}

/**
 * Takes a runtime folder out of service: renamed aside first, so that a file
 * something still holds cannot leave half a runtime under the real name, then
 * deleted. What cannot be deleted yet goes with the next `clearLeftovers`.
 */
export async function retireDirectory(target: string, opts: RenameOptions = {}): Promise<void> {
  if (!existsSync(target)) return
  const retired = `${target}.old-${Date.now()}`
  await renameWithRetry(target, retired, opts)
  removeQuietly(retired)
}

function removeQuietly(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* still held open; clearLeftovers takes it next time */
  }
}

/** Leftovers of earlier installs that were interrupted: `<dir>.incoming-*` and `<dir>.old-*`. */
export function clearLeftovers(target: string): void {
  const prefix = basename(target)
  let siblings: string[]
  try {
    siblings = readdirSync(dirname(target))
  } catch {
    return
  }
  for (const name of siblings) {
    if (name.startsWith(`${prefix}.incoming-`) || name.startsWith(`${prefix}.old-`)) {
      try {
        rmSync(join(dirname(target), name), { recursive: true, force: true })
      } catch {
        /* still in use; next time */
      }
    }
  }
}

/**
 * Moves every file under `from` into `into`, flat, keeping whatever is already
 * there. The CUDA runtime archive is unpacked on its own and its libraries put
 * beside llama-server, which is where the loader looks (with LD_LIBRARY_PATH,
 * or Windows' own DLL search) — wherever upstream nests them inside the archive.
 * Symlinks move as links: the `libcudart.so.12 -> libcudart.so.12.8.90` chain
 * points within one folder, and stays valid in the new one.
 */
export function mergeFlat(from: string, into: string, depth = 4): string[] {
  const moved: string[] = []
  let entries: string[]
  try {
    entries = readdirSync(from)
  } catch {
    return moved
  }
  for (const entry of entries) {
    const src = join(from, entry)
    const st = lstatSync(src)
    if (st.isDirectory()) {
      if (depth > 0) moved.push(...mergeFlat(src, into, depth - 1))
      continue
    }
    const dest = join(into, entry)
    if (existsSync(dest) || isLink(dest)) continue
    renameSync(src, dest)
    moved.push(entry)
  }
  return moved
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink()
  } catch {
    return false
  }
}
