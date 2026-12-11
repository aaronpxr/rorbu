/**
 * Boots the real app against a fake OpenAI-compatible backend and drives it
 * through the same preload API the UI uses. Requires `npm run build` first.
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

if (!existsSync(join(root, 'out/main/index.js'))) {
  console.error('Build first: npm run build')
  process.exit(1)
}

// Electron takes the app directory from the entry file, so the entry has to sit
// next to package.json. It is removed again on the way out.
const entry = join(root, '.e2e-entry.mjs')
writeFileSync(entry, "import './scripts/e2e-hook.cjs'\nimport './out/main/index.js'\n", 'utf8')
const userData = mkdtempSync(join(tmpdir(), 'rorbu-e2e-'))

// node_modules/.bin/electron is a shell script, which Windows cannot start
// without a shell. The `electron` package exports the path of the real binary.
const electron = createRequire(import.meta.url)('electron')
let status
try {
  const args = [entry, `--user-data-dir=${userData}`]
  // Chromium refuses to start as root with its sandbox on, which is how
  // containers and CI images often run. Elsewhere the sandbox stays on.
  if (process.getuid?.() === 0) args.push('--no-sandbox')
  const result = spawnSync(electron, args, { stdio: 'inherit' })
  status = result.status ?? 1
} finally {
  // Not process.exit() inside the try: it ends the process on the spot, and
  // this cleanup never ran — the entry stayed in the repo and every run left a
  // profile in the temp folder.
  rmSync(entry, { force: true })
  rmSync(userData, { recursive: true, force: true })
}
process.exit(status)
