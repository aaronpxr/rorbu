import { execFile } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { platform } from 'node:process'
import { promisify } from 'node:util'
import { paths } from '../paths'

const run = promisify(execFile)

/**
 * Every llama-server Rorbu starts is written down until it exits. One that
 * outlived the app — the embedding server was never stopped on quit, and a
 * crash or a force-quit leaves the chat one too — kept gigabytes of RAM or VRAM
 * until the next reboot, one more with every launch. The next start ends them.
 */
interface PidRecord {
  pid: number
  bin: string
  startedAt: number
}

/** The pids of the runtimes that are running, as far as this record knows. */
export function recordedPids(): number[] {
  return readPids().map((r) => r.pid)
}

function readPids(): PidRecord[] {
  try {
    const list = JSON.parse(readFileSync(paths.serverPidsFile(), 'utf8')) as PidRecord[]
    return Array.isArray(list) ? list.filter((r) => Number.isInteger(r?.pid) && typeof r.bin === 'string') : []
  } catch {
    return []
  }
}

function writePids(list: PidRecord[]): void {
  try {
    writeFileSync(paths.serverPidsFile(), JSON.stringify(list))
  } catch (err) {
    console.warn('[runtime] could not record server pids:', (err as Error).message)
  }
}

export function notePid(pid: number, bin: string): void {
  writePids([...readPids().filter((r) => r.pid !== pid), { pid, bin, startedAt: Date.now() }])
}

export function forgetPid(pid: number): void {
  const list = readPids()
  if (list.some((r) => r.pid === pid)) writePids(list.filter((r) => r.pid !== pid))
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Whether `pid` is still the runtime we recorded, and not a process that inherited its number. */
async function isOurServer(record: PidRecord): Promise<boolean> {
  try {
    if (platform === 'win32') {
      const { stdout } = await run('tasklist', ['/FI', `PID eq ${record.pid}`, '/FO', 'CSV', '/NH'], { timeout: 5000, windowsHide: true })
      return stdout.toLowerCase().includes(`"${basename(record.bin).toLowerCase()}"`)
    }
    const { stdout } = await run('ps', ['-ww', '-p', String(record.pid), '-o', 'args='], { timeout: 5000 })
    return stdout.includes(record.bin)
  } catch {
    return false
  }
}

/** Ends the runtimes an earlier run left behind. Returns how many it ended. */
export async function reapOrphanServers(): Promise<number> {
  const recorded = readPids()
  let ended = 0
  for (const record of recorded) {
    if (!alive(record.pid) || !(await isOurServer(record))) continue
    try {
      if (platform === 'win32') await run('taskkill', ['/pid', String(record.pid), '/T', '/F'], { timeout: 5000, windowsHide: true })
      else process.kill(record.pid, 'SIGKILL')
      ended++
      console.log('[runtime] ended a llama-server left over from an earlier run:', record.pid, record.bin)
    } catch (err) {
      console.warn('[runtime] could not end leftover llama-server', record.pid, (err as Error).message)
    }
  }
  // Only what was read here: a server started meanwhile has written itself in.
  const handled = new Set(recorded.map((r) => r.pid))
  writePids(readPids().filter((r) => !handled.has(r.pid)))
  return ended
}
