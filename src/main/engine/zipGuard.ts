import { isAbsolute, normalize } from 'node:path'
import type { Entry } from 'yauzl'

/**
 * What a zip entry is allowed to be.
 *
 * Runtime archives are downloaded and then executed, inside an app whose
 * hardened runtime has library validation switched off so they can be. These
 * two checks run over the whole archive before a single byte is written, so a
 * bad entry halfway through cannot leave half an install behind.
 *
 * `yauzl` is imported for its type only, which keeps this module free of any
 * runtime dependency — the guards are the part worth testing, and pulling a CJS
 * zip reader in alongside them made that impossible.
 */

const S_IFMT = 0o170000
const S_IFLNK = 0o120000

/**
 * The unix mode of an entry, or null when the archive was not written on a
 * unix-like host — the bits are DOS attributes there and mean something else.
 */
export function unixMode(entry: Entry): number | null {
  if ((entry.versionMadeBy >> 8) !== 3) return null
  return (entry.externalFileAttributes >>> 16) & 0xffff
}

/**
 * Nothing Rorbu unpacks has any business containing a symlink, so rather than
 * resolve them safely the extractor refuses an archive that has one at all.
 */
export function isSymlink(entry: Entry): boolean {
  const mode = unixMode(entry)
  return mode !== null && (mode & S_IFMT) === S_IFLNK
}

/** True when the entry name would land outside the extraction directory. */
export function escapes(name: string): boolean {
  const cleaned = name.split('\\').join('/')
  if (isAbsolute(cleaned) || /^[a-zA-Z]:/.test(cleaned)) return true
  return normalize(cleaned).split(/[\\/]/).includes('..')
}
