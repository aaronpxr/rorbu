import { mkdtempSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

/**
 * What `electron` resolves to inside the self-test.
 *
 * The real package exports the path to the Electron binary rather than the API,
 * and reads it through `__dirname`, which an ESM bundle does not have — so a main
 * process module could not even be imported here.
 *
 * `getPath` hands out a throwaway folder per run, so the settings, chats and run
 * history that the engine and the agent loop write while under test land there,
 * never in the user's own app-data folder.
 */
let scratch: string | null = null

function scratchFor(name: string): string {
  scratch ??= mkdtempSync(join(tmpdir(), 'rorbu-selftest-appdata-'))
  const dir = join(scratch, name)
  mkdirSync(dir, { recursive: true })
  return dir
}

export const app = {
  getVersion: (): string => '0.0.0-selftest',
  getPath: (name: string): string => scratchFor(name),
  isPackaged: false
}

/** Where `getPath` put things, for the self-test to clean up afterwards. */
export function selftestScratch(): string | null {
  return scratch
}
