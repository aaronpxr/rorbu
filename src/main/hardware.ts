import si from 'systeminformation'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { statSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { arch, platform } from 'node:process'
import { totalmem, freemem, cpus, release } from 'node:os'
import { app } from 'electron'
import type { Backend, GpuInfo, HardwareSnapshot } from '@shared/types'
import { settings } from './store/settings'
import { applyShellPath } from './shellEnv'
import { recordedPids } from './engine/serverPids'

const run = promisify(execFile)

/**
 * The machine's own architecture, not the one this build was compiled for.
 *
 * The x64 build on Apple silicon runs under Rosetta, and the x64 portable on a
 * Snapdragon laptop under Prism. `process.arch` says x64 in both, so the
 * runtime installer fetched an x64 llama-server — on a Mac the one upstream
 * builds without Metal — and ran every token through the translator on the CPU.
 * A native runtime starts fine from a translated parent.
 */
export function nativeArch(translated = app.runningUnderARM64Translation): string {
  return translated ? 'arm64' : arch
}

/**
 * Apple silicon: Metal and one unified memory pool. An Intel Mac has neither as
 * far as llama.cpp is concerned — upstream's macos-x64 build has no Metal — so
 * it is a CPU machine, whatever GPU it has.
 */
function appleSilicon(): boolean {
  return platform === 'darwin' && nativeArch() === 'arm64'
}

const MB = 1024 * 1024

/**
 * The full snapshot shells out — `system_profiler` on macOS via si.graphics(),
 * plus si.cpu/osInfo/fsSize — and walks the models directory. The status bar
 * ticks every 2 s, so the cache has to outlive the tick by a wide margin or
 * every other tick pays for all of it.
 */
const SNAPSHOT_TTL_MS = 15_000
const DISK_TTL_MS = 60_000

async function tryRun(cmd: string, args: string[], timeout = 4000): Promise<string | null> {
  // nvidia-smi and friends live wherever the user's PATH says they do.
  await applyShellPath()
  try {
    const { stdout } = await run(cmd, args, { timeout, windowsHide: true })
    return stdout
  } catch {
    return null
  }
}

/**
 * The status bar ticks every two seconds and this shells out, so on a CUDA box
 * it was spawning a process every two seconds for the whole session. VRAM does
 * not move fast enough to be worth that.
 */
const NVIDIA_TTL_MS = 6000
let nvidiaCache: { at: number; gpus: GpuInfo[] } | null = null

async function nvidiaGpusCached(): Promise<GpuInfo[]> {
  if (nvidiaCache && Date.now() - nvidiaCache.at < NVIDIA_TTL_MS) return nvidiaCache.gpus
  const gpus = await nvidiaGpus()
  nvidiaCache = { at: Date.now(), gpus }
  return gpus
}

/** nvidia-smi is far more accurate about live VRAM than the generic probe. */
async function nvidiaGpus(): Promise<GpuInfo[]> {
  const out = await tryRun('nvidia-smi', [
    '--query-gpu=index,name,memory.total,memory.used,driver_version',
    '--format=csv,noheader,nounits'
  ])
  if (!out) return []
  return out
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [index, name, total, used, driver] = line.split(',').map((s) => s.trim())
      return {
        index: Number(index),
        vendor: 'NVIDIA',
        model: name,
        vramTotalBytes: Number(total) * MB,
        vramUsedBytes: Number(used) * MB,
        driver,
        backends: ['cuda', 'vulkan', 'cpu'] as Backend[]
      }
    })
}

/**
 * VRAM that Rorbu's own runtimes hold, per GPU index, from
 * `nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory` and
 * `--query-gpu=index,uuid`. Windows reports `[N/A]` per process; that counts
 * as nothing.
 */
export function ownVram(apps: string | null, ids: string | null, ours: Set<number>): Map<number, number> {
  const indexOf = new Map<string, number>()
  for (const line of (ids ?? '').split('\n')) {
    const [index, uuid] = line.split(',').map((x) => x.trim())
    if (uuid) indexOf.set(uuid, Number(index))
  }
  const held = new Map<number, number>()
  for (const line of (apps ?? '').split('\n')) {
    const [uuid, pid, used] = line.split(',').map((x) => x.trim())
    const index = indexOf.get(uuid)
    const mb = Number(used)
    if (index === undefined || !ours.has(Number(pid)) || !Number.isFinite(mb)) continue
    held.set(index, (held.get(index) ?? 0) + mb * MB)
  }
  return held
}

async function ownVramByIndex(): Promise<Map<number, number>> {
  const ours = new Set(recordedPids())
  if (!ours.size) return new Map()
  const [apps, ids] = await Promise.all([
    tryRun('nvidia-smi', ['--query-compute-apps=gpu_uuid,pid,used_memory', '--format=csv,noheader,nounits']),
    tryRun('nvidia-smi', ['--query-gpu=index,uuid', '--format=csv,noheader'])
  ])
  return ownVram(apps, ids, ours)
}

/**
 * What a model can use on a discrete GPU: what is free, plus what Rorbu's own
 * runtime holds (it is unloaded before the next model starts). The whole card
 * used to count, so a browser, a game or a second app holding VRAM still made a
 * model "fit" that then failed to load.
 */
export function vramBudget(gpu: { vramTotalBytes: number; vramUsedBytes: number }, ownBytes: number): number {
  if (!gpu.vramUsedBytes) return gpu.vramTotalBytes
  return Math.min(gpu.vramTotalBytes, Math.max(0, gpu.vramTotalBytes - gpu.vramUsedBytes + ownBytes))
}

/**
 * Memory in use the way Activity Monitor counts it, from `vm_stat`: app memory
 * (anonymous minus purgeable) plus wired plus compressed. `os.freemem()` on
 * macOS is only the never-touched pages, so the gauge sat near 100 % on any Mac
 * that had been up for an hour — file cache and inactive pages are free to take.
 */
export function parseVmStat(text: string): number | null {
  const page = Number(/page size of (\d+) bytes/.exec(text)?.[1] ?? 4096)
  const pages = (label: string): number | null => {
    const m = new RegExp(`${label}:\\s+(\\d+)`).exec(text)
    return m ? Number(m[1]) : null
  }
  const anonymous = pages('Anonymous pages')
  const wired = pages('Pages wired down')
  if (anonymous === null || wired === null) return null
  const used = anonymous - (pages('Pages purgeable') ?? 0) + wired + (pages('Pages occupied by compressor') ?? 0)
  return Math.max(0, used) * page
}

const VM_STAT_TTL_MS = 5000
let vmStatCache: { at: number; used: number | null } | null = null

/** Bytes of memory in use; see `parseVmStat` for why macOS needs its own count. */
async function usedMemory(): Promise<number> {
  if (platform !== 'darwin') return totalmem() - freemem()
  if (!vmStatCache || Date.now() - vmStatCache.at > VM_STAT_TTL_MS) {
    const out = await tryRun('vm_stat', [], 3000)
    vmStatCache = { at: Date.now(), used: out ? parseVmStat(out) : null }
  }
  const used = vmStatCache.used
  return used === null ? totalmem() - freemem() : Math.min(totalmem(), used)
}

async function memoryNow(): Promise<HardwareSnapshot['memory']> {
  const total = totalmem()
  const used = await usedMemory()
  return { totalBytes: total, usedBytes: used, freeBytes: Math.max(0, total - used) }
}

/**
 * Whether ROCm is actually installed. Every AMD GPU on Linux used to be offered
 * ROCm on its vendor name alone; without the ROCm libraries llama.cpp skips its
 * HIP backend without a word, and the "ROCm" runtime computed on the CPU.
 */
async function hasRocm(): Promise<boolean> {
  return platform === 'linux' && Boolean(await tryRun('rocminfo', []))
}

async function genericGpus(rocm: boolean): Promise<GpuInfo[]> {
  try {
    const g = await si.graphics()
    return g.controllers.map((c, i) => {
      const vendor = (c.vendor || '').toLowerCase()
      const backends: Backend[] = ['cpu']
      if (platform === 'darwin') {
        if (appleSilicon()) backends.unshift('metal')
      } else if (vendor.includes('nvidia')) backends.unshift('cuda', 'vulkan')
      else if (vendor.includes('amd') || vendor.includes('advanced micro')) {
        backends.unshift(...(rocm ? (['rocm', 'vulkan'] as Backend[]) : (['vulkan'] as Backend[])))
      } else backends.unshift('vulkan')
      const totalMb = c.vram ?? 0
      return {
        index: i,
        vendor: c.vendor || 'Unknown',
        model: c.model || c.name || 'GPU',
        vramTotalBytes: totalMb * MB,
        vramUsedBytes: (c.memoryUsed ?? 0) * MB,
        driver: c.driverVersion,
        backends
      }
    })
  } catch {
    return []
  }
}

let lastCpuTimes: { idle: number; total: number } | null = null

/**
 * CPU load from os.cpus() deltas. si.currentLoad() was called twice a second
 * and does considerably more work than this for the same one number.
 */
function cpuLoad(): number {
  let idle = 0
  let total = 0
  for (const c of cpus()) {
    idle += c.times.idle
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq
  }
  const previous = lastCpuTimes
  lastCpuTimes = { idle, total }
  if (!previous) return 0
  const totalDelta = total - previous.total
  if (totalDelta <= 0) return 0
  return Math.min(1, Math.max(0, 1 - (idle - previous.idle) / totalDelta))
}

function dirSizeBytes(dir: string, depth = 3): number {
  let total = 0
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return 0
  }
  for (const entry of entries) {
    const p = join(dir, entry)
    try {
      const st = statSync(p)
      if (st.isDirectory()) {
        if (depth > 0) total += dirSizeBytes(p, depth - 1)
      } else total += st.size
    } catch {
      /* file vanished mid-scan */
    }
  }
  return total
}

async function detectBackends(gpus: GpuInfo[], rocm: boolean): Promise<Backend[]> {
  const found = new Set<Backend>(['cpu'])
  if (appleSilicon()) found.add('metal')
  for (const g of gpus) g.backends.forEach((b) => found.add(b))
  if (platform !== 'darwin') {
    if (await tryRun('nvidia-smi', ['-L'])) found.add('cuda')
    if (await tryRun('vulkaninfo', ['--summary'])) found.add('vulkan')
    if (rocm) found.add('rocm')
  }
  return [...found]
}

let cached: HardwareSnapshot | null = null
let cachedAt = 0
let diskCache: { dir: string; bytes: number; at: number } | null = null

/** The models directory walk is the expensive half of the snapshot; age it separately. */
function modelsDirBytes(dir: string, force: boolean): number {
  const now = Date.now()
  if (!force && diskCache && diskCache.dir === dir && now - diskCache.at < DISK_TTL_MS) return diskCache.bytes
  const bytes = dirSizeBytes(dir)
  diskCache = { dir, bytes, at: now }
  return bytes
}

let snapshotting: Promise<HardwareSnapshot> | null = null
let powerShellStarted = false

/**
 * At startup the status bar, the catalog, the runtime list and the engine all
 * asked for a snapshot at once, and each one shelled out for all of it — on
 * Windows a dozen PowerShell processes. Callers now share the one in flight, and
 * on Windows systeminformation keeps a single PowerShell open for its queries.
 */
export function hardwareSnapshot(force = false): Promise<HardwareSnapshot> {
  if (!force && cached && Date.now() - cachedAt < SNAPSHOT_TTL_MS) return Promise.resolve(cached)
  if (snapshotting) return snapshotting
  if (platform === 'win32' && !powerShellStarted) {
    powerShellStarted = true
    try {
      si.powerShellStart()
    } catch {
      /* one PowerShell per query, as before */
    }
  }
  snapshotting = takeSnapshot(force).finally(() => {
    snapshotting = null
  })
  return snapshotting
}

/** Closes the PowerShell kept open for systeminformation. Called on quit. */
export function releaseHardwareProbes(): void {
  if (!powerShellStarted) return
  try {
    si.powerShellRelease()
  } catch {
    /* already gone */
  }
}

async function takeSnapshot(force: boolean): Promise<HardwareSnapshot> {

  const rocm = await hasRocm()
  const nvidia = platform === 'darwin' ? [] : await nvidiaGpusCached()
  let gpus = nvidia.length ? nvidia : await genericGpus(rocm)

  const memory = await memoryNow()
  if (appleSilicon() && gpus.length) {
    // Apple silicon shares one memory pool; report it as the GPU budget. The
    // vendor stays what the system says: this used to rename the Intel and
    // AMD GPUs of Intel Macs to "Apple" as well.
    const unified = totalmem()
    gpus = gpus.map((g) => ({
      ...g,
      vramTotalBytes: g.vramTotalBytes || unified,
      vramUsedBytes: g.vramUsedBytes || memory.usedBytes,
      backends: ['metal', 'cpu'] as Backend[]
    }))
  }

  const cpuList = cpus()
  let cpuInfo = { brand: cpuList[0]?.model ?? 'CPU', physicalCores: cpuList.length, cores: cpuList.length, speedGHz: (cpuList[0]?.speed ?? 0) / 1000 }
  const load = cpuLoad()
  try {
    const c = await si.cpu()
    cpuInfo = {
      brand: `${c.manufacturer} ${c.brand}`.trim(),
      physicalCores: c.physicalCores || cpuList.length,
      cores: c.cores || cpuList.length,
      speedGHz: Number(c.speed) || cpuInfo.speedGHz
    }
  } catch {
    /* si can fail inside restricted sandboxes; the os fallback is fine */
  }

  let distro = release()
  try {
    const o = await si.osInfo()
    distro = platform === 'darwin' ? `macOS ${o.release}` : platform === 'win32' ? o.distro : `${o.distro} ${o.release}`
  } catch {
    /* keep the os.release() fallback */
  }

  const modelsDir = settings.get().storage.modelsDir
  const modelsBytes = modelsDirBytes(modelsDir, force)
  let diskTotalBytes = 0
  let diskFreeBytes = 0
  try {
    const fsList = await si.fsSize()
    const mount = fsList
      .filter((f) => modelsDir.startsWith(f.mount))
      .sort((a, b) => b.mount.length - a.mount.length)[0] ?? fsList[0]
    if (mount) {
      diskTotalBytes = mount.size
      diskFreeBytes = mount.available
    }
  } catch {
    /* disk stats are cosmetic */
  }

  const availableBackends = await detectBackends(gpus, rocm)
  const activeGpuIndex = Math.min(settings.get().compute.gpuIndex, Math.max(0, gpus.length - 1))
  const active = gpus[activeGpuIndex]

  const recommendedBackend: Backend =
    platform === 'darwin'
      ? appleSilicon()
        ? 'metal'
        : 'cpu'
      : availableBackends.includes('cuda')
        ? 'cuda'
        : availableBackends.includes('rocm')
          ? 'rocm'
          : availableBackends.includes('vulkan')
            ? 'vulkan'
            : 'cpu'

  // Only nvidia-smi's used figure is live; the generic probe's is a guess at best.
  const own = nvidia.length ? await ownVramByIndex() : new Map<number, number>()
  const inferenceBudgetBytes =
    appleSilicon()
      ? Math.floor(totalmem() * 0.72) // macOS caps GPU working set well below total RAM
      : recommendedBackend !== 'cpu' && active?.vramTotalBytes && active.vramTotalBytes > 512 * MB
        ? nvidia.length
          ? vramBudget(active, own.get(active.index) ?? 0)
          : active.vramTotalBytes
        : Math.floor(totalmem() * 0.6)

  cached = {
    os: { platform, release: release(), arch: nativeArch(), distro },
    cpu: { ...cpuInfo, load },
    memory,
    gpus,
    activeGpuIndex,
    storage: { modelsDir, modelsBytes, diskTotalBytes, diskFreeBytes },
    availableBackends,
    recommendedBackend,
    inferenceBudgetBytes,
    capturedAt: Date.now()
  }
  cachedAt = Date.now()
  return cached
}

/**
 * The 2 s status-bar refresh. It must never fall through to the full snapshot:
 * that is the path that shells out and walks the disk, and paying for it twice
 * a minute in the background was most of what the app cost while idle.
 */
export async function hardwareTick(): Promise<HardwareSnapshot> {
  const base = cached ?? (await hardwareSnapshot())

  let gpus = base.gpus
  const memory = await memoryNow()
  if (appleSilicon()) {
    // Unified memory, so the GPU figure is simply what the machine is using.
    gpus = base.gpus.map((g) => ({ ...g, vramUsedBytes: memory.usedBytes }))
  } else if (platform !== 'darwin') {
    const nvidia = await nvidiaGpusCached()
    if (nvidia.length) gpus = nvidia
  }

  return {
    ...base,
    cpu: { ...base.cpu, load: cpuLoad() },
    gpus,
    memory,
    capturedAt: Date.now()
  }
}

export function invalidateHardwareCache(): void {
  cached = null
  vmStatCache = null
  diskCache = null
  nvidiaCache = null
}
