import { createWriteStream, mkdirSync, chmodSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, relative } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { platform } from 'node:process'
import { open, type Entry, type ZipFile } from 'yauzl'
import { escapes, isSymlink, unixMode } from './zipGuard'

/**
 * A small zip extractor, used for llama.cpp's Windows and macOS release
 * archives.
 *
 * This replaces `extract-zip`, which does not validate what a symlink entry
 * points at and has no fixed release — an archive could still write through a
 * symlink to somewhere outside the target directory. The entry rules live in
 * `zipGuard.ts`, which has no runtime dependencies and is tested directly.
 */
function readEntries(path: string): Promise<{ zip: ZipFile; entries: Entry[] }> {
  return new Promise((resolvePromise, reject) => {
    // autoClose would shut the file the moment the entry walk reaches the end,
    // and every openReadStream after that fails with "closed". We close it
    // ourselves once the extraction is done.
    open(path, { lazyEntries: true, autoClose: false }, (err: Error | null, zip?: ZipFile) => {
      if (err || !zip) return reject(err ?? new Error(`Could not read ${path}`))
      const entries: Entry[] = []
      zip.on('entry', (entry: Entry) => {
        entries.push(entry)
        zip.readEntry()
      })
      zip.on('end', () => resolvePromise({ zip, entries }))
      zip.on('error', (e: Error) => reject(e))
      zip.readEntry()
    })
  })
}

function openEntry(zip: ZipFile, entry: Entry): Promise<NodeJS.ReadableStream> {
  return new Promise((resolvePromise, reject) => {
    zip.openReadStream(entry, (err: Error | null, stream?: NodeJS.ReadableStream) => {
      if (err || !stream) return reject(err ?? new Error(`Could not read ${entry.fileName}`))
      resolvePromise(stream)
    })
  })
}

/**
 * Unpacks `path` into `dir`. The whole archive is screened before anything is
 * written, so a bad entry halfway through cannot leave half an install behind.
 */
export async function extractZip(path: string, dir: string): Promise<void> {
  const { zip, entries } = await readEntries(path)
  const root = resolve(dir)

  try {
    for (const entry of entries) {
      if (isSymlink(entry)) {
        throw new Error(`${path} contains a symlink (${entry.fileName}); refusing to extract it.`)
      }
      if (escapes(entry.fileName)) {
        throw new Error(`${path} writes outside its own folder (${entry.fileName}); refusing to extract it.`)
      }
      // Belt and braces against anything the name check did not model.
      const target = resolve(root, entry.fileName)
      const rel = relative(root, target)
      if (rel && (rel.startsWith('..') || isAbsolute(rel))) {
        throw new Error(`${path} writes outside its own folder (${entry.fileName}); refusing to extract it.`)
      }
    }

    for (const entry of entries) {
      const target = join(root, entry.fileName)
      if (entry.fileName.endsWith('/')) {
        mkdirSync(target, { recursive: true })
        continue
      }
      mkdirSync(dirname(target), { recursive: true })
      await pipeline(await openEntry(zip, entry), createWriteStream(target))

      // Keep the executable bit; llama-server is useless without it. Windows
      // has no such bit and the archives carry no unix mode there anyway.
      const mode = unixMode(entry)
      if (platform !== 'win32' && mode && mode & 0o111) {
        try {
          chmodSync(target, 0o755)
        } catch {
          /* best effort */
        }
      }
    }
  } finally {
    zip.close()
  }
}
