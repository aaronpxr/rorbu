/**
 * Checks the runtime installer's asset matching against llama.cpp's real,
 * current release listing — not the frozen one the self-test pins.
 *
 * The self-test proves the matching logic against a snapshot (build b10628).
 * What it cannot see is upstream renaming its assets, dropping a platform or
 * adding one: then the snapshot stays green while the Install button breaks on
 * someone's machine. This runs the app's own `buildReleases()` and
 * `pickRelease()` for every host and backend the self-test covers, prints what
 * each would install, and fails when a pair that upstream does build for would
 * fall back to something else, or when any pair finds nothing at all.
 *
 * GITHUB_TOKEN, when set, is sent to api.github.com only: CI runners share IP
 * addresses, and the unauthenticated rate limit is 60 requests an hour.
 */
import { build } from 'esbuild'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { rmSync } from 'node:fs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, 'node_modules', '.cache', 'rorbu-assets-live.mjs')

await build({
  stdin: {
    contents: "export { buildReleases, pickRelease, companionAssetFor } from './src/main/engine/releaseAssets'",
    resolveDir: root,
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  outfile: out,
  alias: { '@shared': join(root, 'packages/core/src/shared'), '@core': join(root, 'packages/core/src') },
  logLevel: 'warning'
})

const token = process.env.GITHUB_TOKEN
if (token) {
  const realFetch = globalThis.fetch
  globalThis.fetch = (input, init = {}) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (!url.startsWith('https://api.github.com/')) return realFetch(input, init)
    const headers = new Headers(init.headers)
    headers.set('Authorization', `Bearer ${token}`)
    return realFetch(input, { ...init, headers })
  }
}

const { buildReleases, pickRelease, companionAssetFor } = await import(pathToFileURL(out).href)
rmSync(out, { force: true })

/**
 * Every host and backend the self-test's asset matrix names. `native` marks a
 * pair upstream builds for directly, where a fallback means a rename slipped
 * past the matcher; the others are expected to fall back and only have to
 * find something.
 */
const pairs = [
  { host: { platform: 'darwin', arch: 'arm64' }, backend: 'metal', native: true },
  { host: { platform: 'darwin', arch: 'arm64' }, backend: 'cpu' },
  { host: { platform: 'darwin', arch: 'x64' }, backend: 'metal' },
  { host: { platform: 'darwin', arch: 'x64' }, backend: 'cpu' },
  { host: { platform: 'win32', arch: 'x64' }, backend: 'cuda', native: true, companion: true },
  { host: { platform: 'win32', arch: 'x64' }, backend: 'vulkan', native: true },
  { host: { platform: 'win32', arch: 'x64' }, backend: 'cpu', native: true },
  { host: { platform: 'win32', arch: 'x64' }, backend: 'rocm' },
  { host: { platform: 'win32', arch: 'arm64' }, backend: 'cpu', native: true },
  { host: { platform: 'win32', arch: 'arm64' }, backend: 'vulkan' },
  { host: { platform: 'linux', arch: 'x64' }, backend: 'cpu', native: true },
  { host: { platform: 'linux', arch: 'x64' }, backend: 'vulkan', native: true },
  { host: { platform: 'linux', arch: 'x64' }, backend: 'rocm' },
  { host: { platform: 'linux', arch: 'x64' }, backend: 'cuda' },
  { host: { platform: 'linux', arch: 'arm64' }, backend: 'cpu' },
  { host: { platform: 'linux', arch: 'arm64' }, backend: 'vulkan' }
]

let failures = 0
const check = (name, ok, detail) => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures++
}

const releases = await buildReleases()
const intelMac = { platform: 'darwin', arch: 'x64' }
// An Intel Mac gets a listing of its own: upstream no longer builds for it.
const intelMacReleases = await buildReleases(undefined, undefined, intelMac)
console.log(`llama.cpp releases with binaries: ${releases.map((r) => r.tag_name).slice(0, 5).join(', ')}…\n`)

for (const { host, backend, native, companion } of pairs) {
  const label = `${host.platform}-${host.arch} ${backend}`
  const own = host.platform === intelMac.platform && host.arch === intelMac.arch ? intelMacReleases : releases
  const picked = pickRelease(own, backend, host)
  if (!picked) {
    check(label, false, 'nothing to install')
    continue
  }
  const what = `${picked.release.tag_name} ${picked.asset.name}${picked.backend === backend ? '' : ` (as ${picked.backend})`}`
  check(label, !native || picked.backend === backend, what)
  if (companion) {
    const extra = companionAssetFor(picked.release.assets, picked.asset)
    check(`${label} brings its runtime libraries`, Boolean(extra), extra?.name ?? 'no cudart archive')
  }
  check(`${label} downloads from GitHub`, /^https:\/\/github\.com\//.test(picked.asset.browser_download_url), picked.asset.browser_download_url)
}

console.log(failures === 0 ? '\nEvery host finds its runtime.' : `\n${failures} live asset check(s) failed.`)
process.exit(failures === 0 ? 0 : 1)
