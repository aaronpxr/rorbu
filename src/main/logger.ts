import { app } from 'electron'
import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { format } from 'node:util'

/**
 * Log files, under the folder the OS expects them in (`~/Library/Logs/Rorbu`,
 * `%APPDATA%\Rorbu\logs`, `~/.config/Rorbu/logs`).
 *
 * There were none. llama-server's output went to an event nobody listened to,
 * and the main process wrote to a console that a packaged app does not have —
 * so "the model loads but is slow" or "it quit on me" left nothing behind to
 * look at, not even which backend had actually come up.
 *
 * Each file is capped and rotated (`main.log`, `main.1.log`, …), so a chatty
 * runtime left running for weeks costs a few megabytes, not a full disk.
 */

const MAX_BYTES = 5 * 1024 * 1024
const KEEP = 3

export class LogFile {
  private size = -1

  constructor(
    readonly path: string,
    private readonly maxBytes = MAX_BYTES,
    private readonly keep = KEEP
  ) {}

  write(text: string): void {
    try {
      if (this.size < 0) {
        mkdirSync(dirname(this.path), { recursive: true })
        try {
          this.size = statSync(this.path).size
        } catch {
          this.size = 0
        }
      }
      const bytes = Buffer.byteLength(text)
      if (this.size > 0 && this.size + bytes > this.maxBytes) this.rotate()
      appendFileSync(this.path, text)
      this.size += bytes
    } catch {
      // A log that cannot be written (full disk, read-only profile) must never
      // be the thing that takes the app down.
    }
  }

  /** `name.log` → `name.1.log` → … → `name.<keep>.log`, the oldest dropped. */
  private rotate(): void {
    const numbered = (n: number): string => this.path.replace(/\.log$/, `.${n}.log`)
    rmSync(numbered(this.keep), { force: true })
    for (let n = this.keep - 1; n >= 1; n--) {
      try {
        renameSync(numbered(n), numbered(n + 1))
      } catch {
        /* not there yet */
      }
    }
    renameSync(this.path, numbered(1))
    this.size = 0
  }
}

export function logsDir(): string {
  return app.getPath('logs')
}

const files = new Map<string, LogFile>()

/** The log called `<name>.log` in the logs folder. */
export function logFile(name: string): LogFile {
  let file = files.get(name)
  if (!file) {
    file = new LogFile(join(logsDir(), `${name}.log`))
    files.set(name, file)
  }
  return file
}

let installed = false

/**
 * Sends everything the main process writes to the console into `main.log` as
 * well. Every `console.error('[server]', …)` in the code base was written for
 * exactly this file; it just never existed.
 */
export function installConsoleLog(): void {
  if (installed) return
  installed = true
  const main = logFile('main')
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    const original = console[level].bind(console)
    console[level] = (...args: unknown[]): void => {
      original(...args)
      main.write(`${new Date().toISOString()} ${level.padEnd(5)} ${format(...args)}\n`)
    }
  }
}

/**
 * Opens the logs folder in Finder / Explorer / the file manager — for a
 * "Open logs folder" entry in the Help menu.
 *
 * `shell` is fetched when it is needed rather than at the top: this module sits
 * under the engine, which the self-test loads without Electron.
 */
export async function openLogsFolder(): Promise<string> {
  const dir = logsDir()
  mkdirSync(dir, { recursive: true })
  const { shell } = await import('electron')
  return shell.openPath(dir)
}
