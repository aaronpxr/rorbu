// Unit tests for the logic that does not need a phone: pairing, the SSE
// parser, resume and backoff, the event reducer, markdown, fit and download
// planning. Each `*.test.ts` is bundled with esbuild (so `@shared/companion`
// resolves to the shared core's contract exactly as Metro resolves it) and run
// with Node's own test runner.
import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { readdirSync, rmSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const outdir = join(root, 'node_modules', '.cache', 'rorbu-mobile-tests')

function findTests(dir) {
  const found = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) found.push(...findTests(path))
    else if (entry.name.endsWith('.test.ts')) found.push(path)
  }
  return found
}

const entryPoints = findTests(join(root, 'src'))
rmSync(outdir, { recursive: true, force: true })

await build({
  entryPoints,
  outdir,
  outbase: join(root, 'src'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  outExtension: { '.js': '.mjs' },
  alias: { '@shared': join(root, '../../packages/core/src/shared'), '@core': join(root, '../../packages/core/src') },
  logLevel: 'warning'
})

const files = entryPoints.map((p) => join(outdir, relative(join(root, 'src'), p)).replace(/\.ts$/, '.mjs'))
const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' })
rmSync(outdir, { recursive: true, force: true })
process.exit(result.status ?? 1)
