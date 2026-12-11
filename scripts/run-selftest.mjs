// Bundles the self-test with esbuild (already present via Vite) and runs it.
import { build } from 'esbuild'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, 'node_modules', '.cache', 'rorbu-selftest.mjs')

await build({
  entryPoints: [join(root, 'scripts/selftest.ts')],
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  outfile: out,
  alias: { '@shared': join(root, 'packages/core/src/shared'), '@core': join(root, 'packages/core/src'), electron: join(root, 'scripts/selftest-electron.ts') },
  // External as in the app's own main bundle: pdfjs starts its worker from
  // pdf.worker.mjs beside its own file, which a bundle does not have.
  external: ['pdfjs-dist'],
  // CommonJS dependencies (systeminformation, via the engine) call require()
  // for Node's own modules, which an ESM bundle does not have on its own.
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  logLevel: 'warning'
})

// The self-test runs with a home folder of its own. Rorbu keeps models and
// runtimes in ~/.rorbu (src/main/paths.ts), and every run used to create that
// folder in the real home, with whatever the tests put in it. The app is not
// touched by this: only the test process sees the other home. Node reads HOME
// on macOS and Linux and USERPROFILE on Windows. The real path, so a test that
// compares a path under home with a resolved one is not thrown by macOS's
// /private prefix or a Windows short name.
const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'rorbu-selftest-home-')))
const result = spawnSync(process.execPath, [out], {
  stdio: 'inherit',
  env: { ...process.env, HOME: home, USERPROFILE: home, RORBU_SELFTEST_HOME: home }
})
rmSync(out, { force: true })
rmSync(home, { recursive: true, force: true })
process.exit(result.status ?? 1)
