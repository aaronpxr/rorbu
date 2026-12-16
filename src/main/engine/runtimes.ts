import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, chmodSync, createWriteStream } from 'node:fs'
import { join, dirname } from 'node:path'
import { platform } from 'node:process'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { Readable } from 'node:stream'
import { extractZip } from './unzip'
import { extract as untar } from 'tar'
import type { Backend, RuntimeInfo } from '@shared/types'
import { buildReleases, companionAssetFor, installSpaceNeeded, pickRelease, type Asset } from './releaseAssets'
import { clearLeftovers, mergeFlat, replaceDirectory, retireDirectory } from './installDir'
import { chooseRuntime } from './runtimeChoice'
import { parseBuildNumber } from './serverArgs'
import { settings } from '../store/settings'
import { hardwareSnapshot, nativeArch } from '../hardware'
import { applyShellPath } from '../shellEnv'
import { drained, freeBytes, SPACE_MARGIN_BYTES } from '../disk'
import { keepAwake } from '../power'
import { externalFetch } from '../net'

const run = promisify(execFile)

const EXE = platform === 'win32' ? '.exe' : ''
const BACKENDS: Backend[] = ['cuda', 'metal', 'vulkan', 'rocm', 'cpu']
const SERVER_BIN = `llama-server${EXE}`

/**
 * A runtime install downloads an executable and its shared libraries and then
 * runs them as a child process. The app's own hardened runtime and library
 * validation have no say over that process — it is a separate executable with
 * its own (here: no) signature — so nothing but this check stands between a
 * tampered download and running it. Pin the host and check what arrived
 * against the release metadata before anything is extracted.
 */
function isGithubHost(url: string): boolean {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return host === 'github.com' || host.endsWith('.github.com') || host.endsWith('.githubusercontent.com')
  } catch {
    return false
  }
}

function runtimeId(backend: Backend): string {
  return `llamacpp-${backend}-${platform}-${nativeArch()}`
}

function backendLabel(backend: Backend): string {
  return { cuda: 'CUDA', metal: 'Metal', vulkan: 'Vulkan', rocm: 'ROCm', cpu: 'CPU' }[backend]
}

function findBinary(dir: string, depth = 3): string | null {
  if (!existsSync(dir)) return null
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry)
    let st
    try {
      st = statSync(p)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      if (depth > 0) {
        const found = findBinary(p, depth - 1)
        if (found) return found
      }
    } else if (entry === SERVER_BIN) return p
  }
  return null
}

async function whichSystemServer(): Promise<string | null> {
  // `which` is only as good as the PATH it searches.
  await applyShellPath()
  const probe = platform === 'win32' ? 'where' : 'which'
  for (const name of ['llama-server', 'llama.cpp-server']) {
    try {
      const { stdout } = await run(probe, [name], { timeout: 3000, windowsHide: true })
      const first = stdout.split(/\r?\n/).find(Boolean)
      if (first && existsSync(first.trim())) return first.trim()
    } catch {
      /* not on PATH */
    }
  }
  for (const p of [
    '/opt/homebrew/bin/llama-server',
    '/usr/local/bin/llama-server',
    '/usr/bin/llama-server',
    join(process.env.LOCALAPPDATA ?? '', 'llama.cpp', SERVER_BIN)
  ]) {
    if (p && existsSync(p)) return p
  }
  return null
}

/**
 * Stops whatever runs from a runtime folder before it is replaced or removed —
 * or refuses, saying why. Set by the engine, which owns the processes.
 */
export type RuntimeReleaser = (dir: string) => Promise<void>

function isLocked(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
}

class RuntimeManager extends EventEmitter {
  private systemPathCache: string | null | undefined
  private releaser: RuntimeReleaser = async () => undefined

  setReleaser(releaser: RuntimeReleaser): void {
    this.releaser = releaser
  }
  /** The install in flight, so a CUDA build of several gigabytes can be stopped. */
  private installing: AbortController | null = null

  /**
   * Both of these used to live only in memory, so "point Rorbu at a
   * llama-server you already have" lasted until the next launch.
   */
  private get manualPath(): string | null {
    return settings.get().compute.runtimeBinary
  }

  private get selected(): string | null {
    return settings.get().compute.runtimeId
  }

  private dirFor(backend: Backend): string {
    return join(settings.get().storage.runtimesDir, runtimeId(backend))
  }

  async list(): Promise<RuntimeInfo[]> {
    const hw = await hardwareSnapshot()
    const out: RuntimeInfo[] = []

    for (const backend of hw.availableBackends) {
      const dir = this.dirFor(backend)
      const bin = findBinary(dir)
      const id = runtimeId(backend)
      out.push({
        id,
        label: `llama.cpp · ${backendLabel(backend)}`,
        backend,
        version: bin ? await this.versionOf(bin) : '—',
        installed: Boolean(bin),
        path: bin ?? undefined,
        sizeBytes: bin ? this.dirSize(dir) : undefined,
        active: this.activeId() === id,
        source: 'managed'
      })
    }

    if (this.systemPathCache === undefined) this.systemPathCache = await whichSystemServer()
    if (this.systemPathCache) {
      out.push({
        id: 'system',
        label: 'llama.cpp · system install',
        backend: hw.recommendedBackend,
        version: await this.versionOf(this.systemPathCache),
        installed: true,
        path: this.systemPathCache,
        active: this.activeId() === 'system',
        source: 'system'
      })
    }

    if (this.manualPath) {
      out.push({
        id: 'manual',
        label: 'llama.cpp · chosen manually',
        backend: hw.recommendedBackend,
        version: await this.versionOf(this.manualPath),
        installed: existsSync(this.manualPath),
        path: this.manualPath,
        active: this.activeId() === 'manual',
        source: 'manual'
      })
    }

    return out
  }

  private dirSize(dir: string): number {
    let total = 0
    const walk = (d: string, depth = 3): void => {
      for (const e of readdirSync(d)) {
        const p = join(d, e)
        try {
          const st = statSync(p)
          if (st.isDirectory() && depth > 0) walk(p, depth - 1)
          else total += st.size
        } catch {
          /* skip */
        }
      }
    }
    try {
      walk(dir)
    } catch {
      /* dir vanished */
    }
    return total
  }

  private async versionOf(bin: string): Promise<string> {
    const text = await this.versionText(bin)
    if (text === null) return 'installed'
    // The build number is what people actually compare, so prefer it.
    const build = parseBuildNumber(text)
    if (build) return `b${build}`
    const version = /version[:\s]+(\S+)/i.exec(text)
    return version ? version[1] : 'installed'
  }

  private versionCache = new Map<string, { mtimeMs: number; text: string | null }>()

  /** `--version` output, asked once per binary (and again when it changes on disk). */
  private async versionText(bin: string): Promise<string | null> {
    let mtimeMs: number
    try {
      mtimeMs = statSync(bin).mtimeMs
    } catch {
      return null
    }
    const cached = this.versionCache.get(bin)
    if (cached && cached.mtimeMs === mtimeMs) return cached.text
    let text: string | null
    try {
      // A CUDA build probes its devices before it answers; give it the time.
      const { stdout, stderr } = await run(bin, ['--version'], { timeout: 15_000, killSignal: 'SIGKILL', windowsHide: true })
      text = `${stdout}${stderr}`
    } catch (err) {
      // llama-server prints its version and exits non-zero on some builds.
      const e = err as { stdout?: string; stderr?: string }
      text = e.stdout || e.stderr ? `${e.stdout ?? ''}${e.stderr ?? ''}` : null
    }
    this.versionCache.set(bin, { mtimeMs, text })
    return text
  }

  /**
   * The llama.cpp build of a runtime binary, or null when it does not say.
   * The command line depends on it: `--fit` and the `--flash-attn on` spelling
   * are both newer than some binaries people point Rorbu at.
   */
  async buildOf(bin: string): Promise<number | null> {
    const text = await this.versionText(bin)
    return text === null ? null : parseBuildNumber(text)
  }

  activeId(): string | null {
    return this.selected
  }

  select(id: string): void {
    settings.patch({ compute: { runtimeId: id } })
    this.emit('changed')
  }

  setManual(path: string): void {
    settings.patch({ compute: { runtimeBinary: path, runtimeId: 'manual' } })
    this.emit('changed')
  }

  /** The binary the engine should actually launch — see `chooseRuntime` for the order. */
  async resolveBinary(): Promise<{ path: string; backend: Backend } | null> {
    const hw = await hardwareSnapshot()
    const configured = settings.get().compute.backend
    if (this.systemPathCache === undefined) this.systemPathCache = await whichSystemServer()

    const managed: Partial<Record<Backend, string>> = {}
    for (const backend of BACKENDS) {
      const bin = findBinary(this.dirFor(backend))
      if (bin) managed[backend] = bin
    }

    return chooseRuntime({
      selected: this.selected,
      manual: this.manualPath && existsSync(this.manualPath) ? this.manualPath : null,
      system: this.systemPathCache,
      backend: configured === 'auto' ? hw.recommendedBackend : configured,
      managed,
      available: hw.availableBackends,
      idFor: runtimeId
    })
  }

  /**
   * Downloads one release asset, checks it against the metadata GitHub
   * published, and unpacks it into `dir`. Pulled out of `install` so the CUDA
   * runtime archive goes through exactly the same checks as the binary one.
   */
  private async fetchAndExtract(asset: Asset, dir: string, id: string): Promise<void> {
    const archivePath = join(dir, asset.name)

    if (!isGithubHost(asset.browser_download_url)) {
      throw new Error(`Refusing to download a runtime from ${asset.browser_download_url} — only GitHub is trusted here.`)
    }

    const res = await externalFetch(asset.browser_download_url, { redirect: 'follow', signal: this.installing?.signal })
    if (!res.ok || !res.body) throw new Error(`Download failed: HTTP ${res.status}`)
    // GitHub redirects release downloads to its asset host; follow it, but not off GitHub.
    if (res.url && !isGithubHost(res.url)) {
      throw new Error(`The runtime download redirected off GitHub to ${new URL(res.url).hostname} — refusing it.`)
    }

    const total = Number(res.headers.get('content-length') ?? asset.size ?? 0)
    let received = 0
    const digest = createHash('sha256')
    const out = createWriteStream(archivePath)
    // Without a listener, a write error (a full disk) was an uncaught exception
    // in the main process, and the install hung on a 'drain' that never came.
    let writeError: Error | null = null
    out.on('error', (err: Error) => {
      writeError = err
    })
    let lastEmit = 0
    try {
      for await (const chunk of Readable.fromWeb(res.body as never)) {
        const buf = chunk as Buffer
        digest.update(buf)
        if (writeError) throw writeError
        if (!out.write(buf)) await drained(out, this.installing?.signal)
        received += buf.length
        if (Date.now() - lastEmit > 500) {
          this.emit('progress', { id, phase: 'downloading', received, total })
          lastEmit = Date.now()
        }
      }
    } catch (err) {
      await new Promise<void>((resolve) => out.end(() => resolve()))
      rmSync(archivePath, { force: true })
      throw err
    } finally {
      await new Promise<void>((resolve) => out.end(() => resolve()))
    }
    if (writeError) {
      rmSync(archivePath, { force: true })
      throw writeError
    }

    this.emit('progress', { id, phase: 'verifying', received, total })
    const expected = (asset.digest ?? '').trim().replace(/^sha256:/i, '').toLowerCase()
    const actual = digest.digest('hex')
    if (expected && expected !== actual) {
      rmSync(archivePath, { force: true })
      throw new Error(`${asset.name} does not match the checksum GitHub published for it. Nothing was installed.`)
    }
    if (asset.size && received !== asset.size) {
      rmSync(archivePath, { force: true })
      throw new Error(
        `${asset.name} arrived as ${received} bytes but GitHub lists ${asset.size}. The download was incomplete, so nothing was installed.`
      )
    }

    this.emit('progress', { id, phase: 'extracting', received: total, total })
    try {
      if (asset.name.endsWith('.zip')) {
        await extractZip(archivePath, dir)
      } else {
        // tar strips absolute paths and `..` segments by default (unless preservePaths).
        await untar({ file: archivePath, cwd: dir })
      }
    } finally {
      rmSync(archivePath, { force: true })
    }
  }

  /** Whether an install is in flight. */
  get installingNow(): boolean {
    return this.installing !== null
  }

  /** Stops an install in flight; the partial archive is cleaned up by its own finally. */
  cancelInstall(): void {
    this.installing?.abort()
  }

  async install(backend: Backend): Promise<RuntimeInfo> {
    if (settings.get().privacy.offlineMode) {
      throw new Error('Offline mode is on — install a runtime manually instead')
    }
    this.installing?.abort()
    const controller = new AbortController()
    this.installing = controller
    // A CUDA install is a gigabyte or more; idle sleep cut it off half way.
    const release = keepAwake(`installing the ${backendLabel(backend)} runtime`)
    try {
      return await this.doInstall(backend)
    } catch (err) {
      if (controller.signal.aborted) throw new Error('Installation abgebrochen', { cause: err })
      throw err
    } finally {
      release()
      if (this.installing === controller) this.installing = null
    }
  }

  private async doInstall(backend: Backend): Promise<RuntimeInfo> {
    const id = runtimeId(backend)
    this.emit('progress', { id, phase: 'resolving', received: 0, total: 0 })

    const host = { platform, arch: nativeArch() }
    const releases = await buildReleases(undefined, externalFetch, host)

    // The newest release that has this backend, else one that has a fallback —
    // rather than failing outright, and rather than settling for a fallback
    // because the newest release was still being uploaded.
    // The machine's own architecture: under Rosetta or Prism, a native runtime.
    const picked = pickRelease(releases, backend, host)
    if (!picked) {
      throw new Error(
        `llama.cpp ${releases[0]?.tag_name ?? ''} has no ${backendLabel(backend)} build for ${platform}/${nativeArch()}. ` +
          'Build llama.cpp yourself and point Rorbu at the binary.'
      )
    }
    const { release, asset, backend: effective } = picked

    // Unpacked beside the installed runtime and swapped in at the end, never
    // over it: a loaded model is running from those files.
    const dir = this.dirFor(effective)
    clearLeftovers(dir)

    // A full disk used to show up only as a failed write a gigabyte in.
    const companionAsset = companionAssetFor(release.assets, asset)
    const needed = installSpaceNeeded(companionAsset ? [asset, companionAsset] : [asset], SPACE_MARGIN_BYTES)
    mkdirSync(dirname(dir), { recursive: true })
    const free = freeBytes(dirname(dir))
    if (free !== null && free < needed) {
      const gb = (n: number): string => `${(n / 1024 ** 3).toFixed(1)} GB`
      throw new Error(`Not enough disk space to install this runtime: it needs about ${gb(needed)}, ${gb(free)} is free.`)
    }
    const staging = `${dir}.incoming-${Date.now()}`
    mkdirSync(staging, { recursive: true })
    try {
      await this.fetchAndExtract(asset, staging, id)

      const staged = findBinary(staging)
      if (!staged) throw new Error(`${asset.name} did not contain ${SERVER_BIN}`)

      // A CUDA archive holds llama-server but none of the CUDA runtime
      // libraries it links against — upstream ships those as a separate
      // `cudart-` archive. Without it the binary dies on a missing
      // cudart64_*.dll on Windows, and on Linux the CUDA backend is skipped in
      // silence and the model runs on the CPU. The libraries go beside the
      // binary, wherever the archive nests them.
      const companion = companionAsset
      if (companion) {
        this.emit('progress', { id, phase: 'downloading-runtime-libraries', received: 0, total: companion.size ?? 0 })
        const libs = join(staging, '.cudart')
        mkdirSync(libs, { recursive: true })
        await this.fetchAndExtract(companion, libs, id)
        mergeFlat(libs, dirname(staged))
        rmSync(libs, { recursive: true, force: true })
      }
      if (platform !== 'win32') {
        // The shared libraries sit beside the binary, and all of it needs the bit.
        const binDir = dirname(staged)
        for (const entry of readdirSync(binDir)) {
          try {
            chmodSync(join(binDir, entry), 0o755)
          } catch {
            /* directories and read-only files are fine to skip */
          }
        }
      }

      // Windows will not rename a folder a running llama-server sits in. The
      // embedding server is stopped for it; a loaded chat model is not, and
      // the releaser says so — rather than "unload the model" when the model
      // that held it was the invisible embedding one.
      if (platform === 'win32') await this.releaser(dir)
      try {
        await replaceDirectory(staging, dir)
      } catch (err) {
        if (isLocked(err)) {
          throw new Error('The installed runtime is still in use. Unload the model, then install again.', { cause: err })
        }
        throw err
      }
    } catch (err) {
      rmSync(staging, { recursive: true, force: true })
      throw err
    }

    const bin = findBinary(dir)
    if (!bin) throw new Error(`${asset.name} did not contain ${SERVER_BIN}`)

    settings.patch({ compute: { runtimeId: runtimeId(effective) } })
    // What actually landed, rather than the size of the last archive fetched —
    // a CUDA install unpacks two of them.
    const installedBytes = this.dirSize(dir)
    this.emit('progress', {
      id,
      phase: 'done',
      received: installedBytes,
      total: installedBytes,
      backend: effective,
      fellBack: effective !== backend
    })
    this.emit('changed')

    return {
      id: runtimeId(effective),
      label: `llama.cpp · ${backendLabel(effective)}`,
      backend: effective,
      version: release.tag_name,
      installed: true,
      path: bin,
      sizeBytes: installedBytes,
      active: true,
      source: 'managed'
    }
  }

  /**
   * Removes an installed runtime. It used to be deleted in place, with whatever
   * ran from it still running: on Windows that stopped at the first locked file
   * and left half a runtime behind under its real name.
   */
  async remove(backend: Backend): Promise<void> {
    const dir = this.dirFor(backend)
    await this.releaser(dir)
    try {
      await retireDirectory(dir)
    } catch (err) {
      if (isLocked(err)) throw new Error('The runtime is still in use. Unload the model, then remove it again.', { cause: err })
      throw err
    }
    if (this.selected === runtimeId(backend)) settings.patch({ compute: { runtimeId: null } })
    this.emit('changed')
  }
}

export const runtimes = new RuntimeManager()
export { SERVER_BIN }
