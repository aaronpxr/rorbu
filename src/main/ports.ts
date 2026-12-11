import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { platform } from 'node:process'
import type { FileSystem, HttpClient, Platform } from '@core/ports'
import { hardwareSnapshot } from './hardware'
import { externalFetch } from './net'
import { paths } from './paths'

/**
 * The desktop's side of the core's ports (packages/core/src/ports.ts), where
 * it is a few lines over Node. Nothing calls through these yet; the services
 * move over one at a time.
 */

export const nodeFileSystem: FileSystem = {
  async stat(path) {
    try {
      const s = await stat(path)
      return { size: s.size, mtimeMs: s.mtimeMs, isDirectory: s.isDirectory() }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw err
    }
  },
  list: (dir) => readdir(dir),
  async openRandomAccess(path) {
    const handle = await open(path, 'r')
    try {
      const { size } = await handle.stat()
      return {
        size,
        async read(position, length) {
          const buffer = new Uint8Array(Math.max(0, Math.min(length, size - position)))
          let filled = 0
          while (filled < buffer.length) {
            const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, position + filled)
            if (bytesRead === 0) break
            filled += bytesRead
          }
          return filled === buffer.length ? buffer : buffer.subarray(0, filled)
        },
        close: () => handle.close()
      }
    } catch (err) {
      await handle.close()
      throw err
    }
  },
  readStream(path, range = {}) {
    // createReadStream's `end` is inclusive; the port's is not.
    return createReadStream(path, { start: range.start, end: range.end === undefined ? undefined : range.end - 1 })
  },
  async writeStream(path, opts = {}) {
    const handle = await open(path, opts.append ? 'a' : 'w')
    return {
      async write(chunk) {
        let written = 0
        while (written < chunk.length) {
          const { bytesWritten } = await handle.write(chunk, written, chunk.length - written)
          written += bytesWritten
        }
      },
      close: () => handle.close()
    }
  },
  readText: (path) => readFile(path, 'utf8'),
  writeText: (path, text) => writeFile(path, text, 'utf8'),
  rename: (from, to) => rename(from, to),
  remove: (path) => rm(path, { recursive: true, force: true }),
  mkdir: async (path) => {
    await mkdir(path, { recursive: true })
  }
}

/** llama-server, Ollama, LM Studio: on this machine, so past any proxy. */
export const localHttp: HttpClient = { fetch: (url, init) => fetch(url, init) }

/** Hugging Face and the rest of the outside world, with the system's proxy and certificates. */
export const externalHttp: HttpClient = { fetch: externalFetch }

export const desktopPlatform: Platform = {
  os: platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : 'linux',
  paths: {
    get data() {
      return paths.userData
    },
    get models() {
      return paths.models
    }
  },
  memoryBudgetBytes: async () => (await hardwareSnapshot()).inferenceBudgetBytes,
  sha256: async (data) => createHash('sha256').update(data).digest('hex'),
  randomUUID: () => randomUUID(),
  // console reaches main.log once installConsoleLog has run.
  log: console
}
