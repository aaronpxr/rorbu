import { platform, arch } from 'node:process'
import type { Backend } from '@shared/types'

/**
 * Matching logic for llama.cpp's published release assets. Kept free of any
 * Electron import so it can be tested directly against a real asset listing —
 * the naming scheme upstream has changed before and will change again.
 */

const API = 'https://api.github.com/repos/ggml-org/llama.cpp/releases'
const RELEASES = `${API}?per_page=20`

/**
 * The last build with a macos-x64 archive. Upstream removed that job on
 * 2026-12-11 (ggml-org/llama.cpp#34402), so an Intel Mac found nothing to
 * install in the recent releases. It stays on this one.
 */
export const LAST_INTEL_MAC_TAG = 'b13171'

export interface Asset {
  name: string
  browser_download_url: string
  size: number
  /** GitHub publishes this as `sha256:…` for newer release assets. */
  digest?: string | null
}

export interface Release {
  tag_name: string
  assets: Asset[]
}

export interface Host {
  platform: NodeJS.Platform
  arch: string
}

export const THIS_HOST: Host = { platform, arch }

/**
 * Assets that are never a llama.cpp binary bundle for a desktop host: the CUDA
 * redistributable, the iOS xcframework, the web UI, and platforms we don't target.
 *
 * `linux-arm64-snapdragon` is a build for Qualcomm's Hexagon NPU. It names no
 * GPU backend, so it scored exactly like the generic `ubuntu-arm64` build and
 * which one an arm64 Linux machine got came down to GitHub's ordering.
 */
function isIrrelevant(name: string): boolean {
  return (
    name.startsWith('cudart-') ||
    /xcframework|-ui\.|android|s390x|riscv|sycl|openvino|opencl|snapdragon|source/.test(name)
  )
}

function isArchive(name: string): boolean {
  return name.endsWith('.zip') || name.endsWith('.tar.gz')
}

/**
 * Scores a release asset for the given host and backend. Returns -1 when the
 * asset cannot serve this host at all.
 *
 * Current llama.cpp naming, for reference:
 *   llama-b10628-bin-macos-arm64.tar.gz
 *   llama-b10628-bin-ubuntu-vulkan-x64.tar.gz
 *   llama-b10628-bin-win-cuda-12.4-x64.zip
 */
export function scoreAsset(name: string, backend: Backend, host: Host = THIS_HOST): number {
  const n = name.toLowerCase()
  if (!isArchive(n) || isIrrelevant(n)) return -1
  if (!n.includes('-bin-')) return -1

  const wantArm = host.arch === 'arm64'
  const isArm = n.includes('arm64')

  if (host.platform === 'darwin') {
    if (!n.includes('macos')) return -1
    if (isArm !== wantArm) return -1
    // Upstream builds macos-x64 without Metal, so an Intel Mac has a CPU
    // runtime and nothing else — calling it "Metal" promised a GPU it never used.
    if (backend === 'metal' && !wantArm) return -1
    if (backend !== 'metal' && backend !== 'cpu') return -1
    return 20
  }

  if (host.platform === 'win32') {
    if (!n.includes('-win-')) return -1
    if (isArm !== wantArm) return -1
    if (backend === 'cuda') return /cuda/.test(n) ? 30 : -1
    if (backend === 'vulkan') return n.includes('vulkan') ? 30 : -1
    if (backend === 'rocm') return /rocm|hip/.test(n) ? 30 : -1
    if (backend === 'cpu') return n.includes('cpu') ? 30 : -1
    return -1
  }

  // Linux
  if (!/ubuntu|linux/.test(n)) return -1
  if (isArm !== wantArm) return -1
  const plain = !/cuda|vulkan|rocm|hip/.test(n)
  if (backend === 'vulkan') return n.includes('vulkan') ? 30 : -1
  if (backend === 'rocm') return /rocm|hip/.test(n) ? 30 : -1
  if (backend === 'cuda') return /cuda/.test(n) ? 30 : -1
  if (backend === 'cpu') return plain ? 30 : -1
  return -1
}

/** When a backend has no published build, this is what we settle for instead. */
export function fallbackChain(backend: Backend): Backend[] {
  switch (backend) {
    case 'cuda':
      return ['vulkan', 'cpu']
    case 'rocm':
      return ['vulkan', 'cpu']
    case 'vulkan':
      return ['cpu']
    case 'metal':
      return ['cpu']
    default:
      return []
  }
}

/**
 * The CUDA toolkit version baked into an asset name, e.g. 12.4 from
 * `llama-b10631-bin-win-cuda-12.4-x64.zip`. Infinity for anything that names
 * no version, so it sorts last.
 */
export function cudaVersionOf(name: string): number {
  const m = /cuda-(\d+)(?:\.(\d+))?/i.exec(name)
  if (!m) return Number.POSITIVE_INFINITY
  return Number(m[1]) + Number(m[2] ?? 0) / 100
}

/**
 * The CUDA runtime libraries llama.cpp publishes alongside its CUDA builds. The
 * binary archive does not contain them — `llama-server` will not start without
 * a matching cudart/cuBLAS unless the machine already has the CUDA toolkit — so
 * an install has to take both.
 *
 *   llama-b10631-bin-win-cuda-12.4-x64.zip
 *   cudart-llama-bin-win-cuda-12.4-x64.zip
 *   llama-b11960-bin-ubuntu-cuda-12.8-x64.tar.gz
 *   cudart-llama-b11960-bin-ubuntu-cuda-12.8-x64.tar.gz
 *
 * On Linux it is worse than a failed start: release builds load their GPU
 * backend as a plugin and skip one that will not load without a word, so the
 * runtime came up, said "CUDA", and computed everything on the CPU.
 */
export function companionAssetFor(assets: Asset[], asset: Asset): Asset | null {
  const m = /^llama-(b\d+)-(bin-(?:win|ubuntu|linux)-cuda-.*)$/i.exec(asset.name)
  if (!m) return null
  const build = m[1].toLowerCase()
  const tail = m[2].toLowerCase()
  return (
    assets.find((a) => {
      const c = /^cudart-llama-(?:(b\d+)-)?(.*)$/i.exec(a.name)
      // The Windows archive names no build; the Linux one names its own, and
      // it has to be this build's.
      return Boolean(c) && c![2].toLowerCase() === tail && (!c![1] || c![1].toLowerCase() === build)
    }) ?? null
  )
}

export function pickAsset(assets: Asset[], backend: Backend, host: Host = THIS_HOST): Asset | null {
  const ranked = assets
    .map((a) => ({ a, score: scoreAsset(a.name, backend, host) }))
    .filter((x) => x.score > 0)
    .sort((x, y) => {
      if (y.score !== x.score) return y.score - x.score
      // Upstream publishes several CUDA toolkits per build. The oldest one runs
      // on the widest range of drivers, and a newer toolkit against an older
      // driver fails at load with an error nobody can act on. Without this the
      // winner was whichever order GitHub happened to return.
      const cuda = cudaVersionOf(x.a.name) - cudaVersionOf(y.a.name)
      if (cuda) return cuda
      // Anything still level is settled by name, never by listing order.
      return x.a.name < y.a.name ? -1 : x.a.name > y.a.name ? 1 : 0
    })
  return ranked[0]?.a ?? null
}

/** Resolves the backend we can actually install, given what upstream published. */
export function resolveBackend(
  assets: Asset[],
  backend: Backend,
  host: Host = THIS_HOST
): { asset: Asset; backend: Backend } | null {
  const direct = pickAsset(assets, backend, host)
  if (direct) return { asset: direct, backend }
  for (const alt of fallbackChain(backend)) {
    const asset = pickAsset(assets, alt, host)
    if (asset) return { asset, backend: alt }
  }
  return null
}

/** CUDA builds need their `cudart-` archive from the same release. */
function needsCompanion(asset: Asset): boolean {
  return /^llama-b\d+-bin-(?:win|ubuntu|linux)-cuda-/i.test(asset.name)
}

/** The build for one backend in one release, counted only when it can actually run. */
function usableAsset(release: Release, backend: Backend, host: Host): Asset | null {
  const assets = release.assets ?? []
  const asset = pickAsset(assets, backend, host)
  if (!asset) return null
  return needsCompanion(asset) && !companionAssetFor(assets, asset) ? null : asset
}

/**
 * The release to install from: the newest one that has a build for this
 * backend, not merely the newest one with any binaries.
 *
 * Upstream uploads a release's assets one CI job at a time. For a while the
 * newest release has the CPU build and not yet the CUDA one — and taking it then
 * settled for a fallback backend without a word, on a machine with a perfectly
 * good GPU. Only when no recent release has the backend itself does a fallback
 * count. A CUDA build only counts with its runtime libraries beside it — and
 * one without them falls back to Vulkan in the same release, rather than taking
 * the whole release out of the running.
 */
export function pickRelease(
  releases: Release[],
  backend: Backend,
  host: Host = THIS_HOST
): { release: Release; asset: Asset; backend: Backend } | null {
  for (const candidate of [backend, ...fallbackChain(backend)]) {
    for (const release of releases) {
      const asset = usableAsset(release, candidate, host)
      if (asset) return { release, asset, backend: candidate }
    }
  }
  return null
}

/**
 * Disk space an install needs: each archive lands whole, is unpacked beside
 * itself (a CUDA build unpacks to two to three times its download), and only
 * then deleted — plus the usual head room.
 */
export function installSpaceNeeded(assets: Asset[], marginBytes: number): number {
  return assets.reduce((n, a) => n + (a.size || 0) * 3, 0) + marginBytes
}

/**
 * Releases that carry binaries, newest first.
 *
 * GitHub's "latest release" for llama.cpp is a tag with no binaries — the real
 * builds are tagged bNNNN and published as prereleases.
 *
 * For an Intel Mac the last release that still had its build comes at the end,
 * unless a recent one has it.
 *
 * `get` is handed in rather than imported: the app passes `externalFetch`
 * (system proxy and certificates, see net.ts), and this file stays free of
 * Electron.
 */
export async function buildReleases(
  timeoutMs = 15_000,
  get: Get = fetch,
  host: Host = THIS_HOST
): Promise<Release[]> {
  const releases = (await askGitHub(RELEASES, timeoutMs, get)) as Release[]
  if (!Array.isArray(releases)) throw new Error('GitHub returned an unexpected release listing')

  const builds = releases.filter((r) => (r.assets ?? []).some((a) => /^llama-b\d+-bin-/.test(a.name)))
  if (!builds.length) throw new Error('No llama.cpp build releases found on GitHub')
  if (host.platform === 'darwin' && host.arch === 'x64' && !pickRelease(builds, 'cpu', host)) {
    builds.push((await askGitHub(`${API}/tags/${LAST_INTEL_MAC_TAG}`, timeoutMs, get)) as Release)
  }
  return builds
}

type Get = (url: string, init?: RequestInit) => Promise<Response>

async function askGitHub(url: string, timeoutMs: number, get: Get): Promise<unknown> {
  let res: Response
  try {
    // Without a timeout a network that swallows packets left the Install
    // button spinning for good.
    res = await get(url, { headers: { 'User-Agent': 'Rorbu' }, signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    if ((err as Error).name === 'TimeoutError') {
      throw new Error('GitHub did not answer in time while looking for llama.cpp builds. Check the connection and try again.', {
        cause: err
      })
    }
    throw err
  }
  if (!res.ok) {
    throw new Error(
      res.status === 403
        ? 'GitHub is rate-limiting this machine. Wait a few minutes, or install a runtime manually.'
        : `GitHub returned ${res.status} while looking for llama.cpp builds`
    )
  }
  return res.json()
}
