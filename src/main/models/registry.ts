import { EventEmitter } from 'node:events'
import { readdirSync, statSync, rmSync, existsSync, mkdirSync, constants, type Dirent } from 'node:fs'
import { copyFile, rename } from 'node:fs/promises'
import { join, basename, relative, dirname, isAbsolute } from 'node:path'
import { createHash } from 'node:crypto'
import type { Capability, InstalledModel } from '@shared/types'
import { paths } from '../paths'
import { settings } from '../store/settings'
import { JsonFile } from '../store/jsonStore'
import { quantFromFilename } from '@core/models/quant'
import { readGgufMeta } from './gguf'
import { isProjectorFile, projectorFor } from '@core/models/projector'
import { freeBytes, SPACE_MARGIN_BYTES } from '../disk'
import { bytes } from '@shared/format'

interface IndexShape {
  models: Record<string, InstalledModel>
}

function idFor(path: string): string {
  return createHash('sha1').update(path).digest('hex').slice(0, 16)
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const SHARD_SUFFIX = /-0*\d+-of-0*\d+\.gguf$/i

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/**
 * Every file of a split model, first shard first, from any one of them; a
 * plain file is a set of one. Throws when shards are missing, because a set
 * with a hole in it loads nowhere.
 */
export function shardSet(file: string): string[] {
  const name = basename(file)
  const m = /^(.*)-0*(\d+)-of-0*(\d+)\.gguf$/i.exec(name)
  if (!m) return [file]
  const [, stem, , totalText] = m
  const total = Number(totalText)
  const dir = dirname(file)
  const pattern = new RegExp(`^${escapeRegExp(stem)}-0*(\\d+)-of-0*${total}\\.gguf$`, 'i')
  const found = new Map<number, string>()
  for (const entry of safeList(dir)) {
    const hit = pattern.exec(entry)
    if (hit) found.set(Number(hit[1]), join(dir, entry))
  }
  const out: string[] = []
  for (let i = 1; i <= total; i++) {
    const shard = found.get(i)
    if (!shard) throw new Error(`${stem} is split into ${total} files, and file ${i} is not next to the others.`)
    out.push(shard)
  }
  return out
}

/** What a model takes on disk: every shard, not just the first. */
function setBytes(file: string): number {
  try {
    return shardSet(file).reduce((n, f) => n + statSync(f).size, 0)
  } catch {
    return statSync(file).size
  }
}

function walkGguf(dir: string, depth = 4, out: string[] = []): string[] {
  let entries: Dirent[]
  try {
    // The entry type comes off the listing, so only real .gguf files get stat-ed.
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const item of entries) {
    const entry = item.name
    if (entry.startsWith('.')) continue
    const p = join(dir, entry)
    if (item.isDirectory()) {
      if (depth > 0) walkGguf(p, depth - 1, out)
    } else if (item.isFile() && /\.gguf$/i.test(entry) && !/\.part$/i.test(entry)) {
      // A vision projector is not a model of its own; it is attached to the
      // weights beside it by `withProjector`.
      if (isProjectorFile(entry)) continue
      // Multi-part GGUFs: only index the first shard.
      const shard = /-0*(\d+)-of-0*(\d+)\.gguf$/i.exec(entry)
      if (shard && Number(shard[1]) !== 1) continue
      out.push(p)
    }
  }
  return out
}

function inferCapabilities(name: string, arch: string, ctx: number): Capability[] {
  const n = `${name} ${arch}`.toLowerCase()
  const caps = new Set<Capability>()
  if (/embed|bge|gte|nomic|e5-/.test(n)) {
    caps.add('embedding')
    return [...caps]
  }
  caps.add('chat')
  if (/coder|code|deepseek|starcoder|codestral|codellama|devstral|granite-code/.test(n)) caps.add('code')
  // No 'vision' from the name: llama.cpp reads images only with a projector
  // loaded, so whether one is on disk is what decides it — see `withProjector`.
  if (/r1|reason|think|qwq|o1|marco/.test(n)) caps.add('reasoning')
  if (/instruct|chat|it\b|qwen|llama|mistral|gemma|phi|hermes|command/.test(n)) caps.add('tools')
  if (ctx >= 100_000) caps.add('tools')
  return [...caps]
}

function prettyName(repo: string, filename: string, metaName: string): string {
  const fromRepo = repo.split('/').pop()
  const candidate = fromRepo && fromRepo !== 'models' ? fromRepo : metaName || basename(filename, '.gguf')
  return candidate
    .replace(/-GGUF$/i, '')
    .replace(/[._]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function paramLabel(count: number, filename: string): string {
  if (count > 0) {
    const b = count / 1e9
    if (b >= 1) return `${b >= 10 ? Math.round(b) : b.toFixed(1).replace(/\.0$/, '')}B`
    return `${Math.round(count / 1e6)}M`
  }
  const m = /(\d+(?:\.\d+)?)\s*[bB](?![a-z])/.exec(filename)
  return m ? `${m[1]}B` : '—'
}

/**
 * Attaches the projector beside the weights, if there is one, and lets that —
 * not the model's name — decide the `vision` capability. Worked out on every
 * scan rather than cached with the metadata: a projector can land after the
 * weights did, and it can be deleted on its own.
 */
export function withProjector(entry: InstalledModel, root: string): InstalledModel {
  if (entry.capabilities.includes('embedding')) return entry
  const dir = dirname(entry.path)
  let siblings: string[] = []
  try {
    siblings = readdirSync(dir).map((name) => join(dir, name))
  } catch {
    /* the folder went away, and any projector with it */
  }
  // A download lands in <owner>/<repo> and has that folder to itself. The
  // models root and the import folder are shared between families.
  const rel = relative(root, dir)
  const segments = rel ? rel.split(/[\\/]/) : []
  const shared = segments.length < 2 || segments[0] === '..' || isAbsolute(rel)
  const projector = projectorFor(entry.path, siblings, { sharedFolder: shared }) ?? undefined
  const capabilities: Capability[] = entry.capabilities.filter((c) => c !== 'vision')
  if (projector) capabilities.push('vision')
  return { ...entry, projector, capabilities }
}

class ModelRegistry extends EventEmitter {
  private index: JsonFile<IndexShape> | null = null
  private scanning = false
  /**
   * Files that are not readable GGUF, by the size they had when we looked.
   * A broken or crafted file is read once per session rather than on every
   * rescan; one that changes size gets another look.
   */
  private rejected = new Map<string, number>()

  private get store(): JsonFile<IndexShape> {
    if (!this.index) this.index = new JsonFile<IndexShape>(paths.modelIndexFile(), () => ({ models: {} }))
    return this.index
  }

  list(): InstalledModel[] {
    return Object.values(this.store.read().models).sort((a, b) => {
      if (a.lastUsedAt && b.lastUsedAt) return b.lastUsedAt - a.lastUsedAt
      if (a.lastUsedAt) return -1
      if (b.lastUsedAt) return 1
      return a.name.localeCompare(b.name)
    })
  }

  get(id: string): InstalledModel | undefined {
    return this.store.read().models[id]
  }

  byPath(path: string): InstalledModel | undefined {
    return this.get(idFor(path))
  }

  /** Reads every .gguf under the models dir, reusing cached metadata where the file is unchanged. */
  async rescan(): Promise<InstalledModel[]> {
    if (this.scanning) return this.list()
    this.scanning = true
    try {
      const dir = settings.get().storage.modelsDir
      const files = walkGguf(dir)
      const current = this.store.read().models

      // An unreachable models directory — an unmounted drive, a path that moved
      // — reads exactly like an empty one. Rebuilding the index from that would
      // throw away every model's history, so treat it as a failed scan instead.
      // Models really removed by hand stay listed until deleted in the UI.
      if (!files.length && Object.keys(current).length > 0) {
        console.warn(`[models] no GGUF files under ${dir}; keeping the existing library rather than clearing it`)
        return this.list()
      }

      const next: Record<string, InstalledModel> = {}
      for (const file of files) {
        const entry = this.entryFor(file, dir, current[idFor(file)])
        if (entry) next[entry.id] = entry
      }

      this.store.write({ models: next })
      this.emit('changed', this.list())
      return this.list()
    } finally {
      this.scanning = false
    }
  }

  /**
   * The index entry for one file. Cached metadata is reused whenever the size
   * is unchanged, so a rescan only pays for what actually moved.
   */
  private entryFor(file: string, root: string, cached?: InstalledModel): InstalledModel | null {
    const entry = this.readEntry(file, root, cached)
    return entry ? withProjector(entry, root) : null
  }

  private readEntry(file: string, root: string, cached?: InstalledModel): InstalledModel | null {
    const id = idFor(file)
    let stat
    try {
      stat = statSync(file)
    } catch {
      return null
    }
    // A split model is all of its shards; counting the first one alone made a
    // 120 GB model look like 40 to the storage budget.
    const size = setBytes(file)
    if (cached && cached.sizeBytes === size) return { ...cached, path: file }
    if (!cached && this.rejected.get(file) === stat.size) return null

    try {
      const meta = readGgufMeta(file)
      // A projector that does not say so in its name still says so here.
      if (meta.architecture === 'clip') return null
      const rel = relative(root, file)
      const repo = rel.includes('/') || rel.includes('\\') ? dirname(rel).replace(/\\/g, '/') : ''
      const filename = basename(file)
      return {
        id,
        name: prettyName(repo, filename, meta.name),
        repo,
        filename,
        path: file,
        quant: meta.quant || quantFromFilename(filename) || 'unknown',
        sizeBytes: size,
        maxContextLength: meta.contextLength,
        params: paramLabel(meta.parameterCount, filename),
        arch: meta.architecture,
        capabilities: inferCapabilities(`${meta.name} ${filename}`, meta.architecture, meta.contextLength),
        chatTemplate: meta.chatTemplate,
        addedAt: cached?.addedAt ?? stat.birthtimeMs ?? Date.now(),
        lastUsedAt: cached?.lastUsedAt,
        measuredTokensPerSec: cached?.measuredTokensPerSec
      }
    } catch (err) {
      console.warn(`[models] skipping ${file}:`, (err as Error).message)
      // A file that is not GGUF stays that way; a read that failed for some
      // other reason — a drive waking up, a file still being copied — may not.
      if (/^(?:gguf:|not a GGUF|unsupported GGUF)/.test((err as Error).message)) this.rejected.set(file, stat.size)
      // A transient read failure should not erase what we already knew.
      return cached ? { ...cached, path: file } : null
    }
  }

  /** Registers a freshly downloaded file without re-walking the whole tree. */
  async add(file: string): Promise<InstalledModel | null> {
    if (!existsSync(file)) return null
    const root = settings.get().storage.modelsDir
    // A projector is not a model; it changes what the models beside it can do.
    if (isProjectorFile(file)) {
      this.store.update((s) => {
        const next = { ...s.models }
        for (const m of Object.values(next)) {
          if (dirname(m.path) === dirname(file)) next[m.id] = withProjector(m, root)
        }
        return { models: next }
      })
      this.emit('changed', this.list())
      return null
    }
    const entry = this.entryFor(file, root, this.byPath(file))
    if (!entry) return null
    this.store.update((s) => ({ models: { ...s.models, [entry.id]: entry } }))
    this.emit('changed', this.list())
    return entry
  }

  update(id: string, patch: Partial<InstalledModel>): InstalledModel | undefined {
    const next = this.store.update((s) => {
      const model = s.models[id]
      if (!model) return s
      return { models: { ...s.models, [id]: { ...model, ...patch } } }
    })
    this.emit('changed', this.list())
    return next.models[id]
  }

  touch(id: string): void {
    this.update(id, { lastUsedAt: Date.now() })
  }

  remove(id: string): boolean {
    const model = this.get(id)
    if (!model) return false
    try {
      // Remove every shard of a split model, not just the one we indexed — but
      // only its own shards. A plain prefix match would take a neighbour like
      // `model-Q4_K_M-v2.gguf` along with `model-Q4_K_M-00001-of-00003.gguf`.
      const dir = dirname(model.path)
      const stem = model.filename.replace(/-0*\d+-of-0*\d+\.gguf$/i, '')
      const shard =
        stem === model.filename ? null : new RegExp(`^${escapeRegExp(stem)}-0*\\d+-of-0*\\d+\\.gguf$`, 'i')
      for (const entry of readdirSync(dir)) {
        if (entry === model.filename || shard?.test(entry)) {
          rmSync(join(dir, entry), { force: true })
        }
      }
      // The projector goes with the last model that used it.
      if (model.projector && !this.list().some((m) => m.id !== id && m.projector === model.projector)) {
        rmSync(model.projector, { force: true })
      }
      const root = settings.get().storage.modelsDir
      if (dir !== root && readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true })
    } catch (err) {
      console.error('[models] delete failed', err)
      return false
    }
    this.store.update((s) => {
      const models = { ...s.models }
      delete models[id]
      return { models }
    })
    // A deleted model is no one's last-used or embedding model any more. Left
    // in place, the next chat after a restart tried to load a file that was
    // gone instead of falling back to one that is there.
    const s = settings.get()
    if (s.lastModelId === id) settings.patch({ lastModelId: null })
    if (s.retrieval.embeddingModelId === id) settings.patch({ retrieval: { embeddingModelId: null } })
    this.emit('changed', this.list())
    return true
  }

  /**
   * Copies an external model into the managed models directory — a real copy
   * where the filesystem cannot clone, so a 20 GB file can land twice on disk.
   * That has to answer to the same storage budget a download does, or the
   * budget only binds half the ways in.
   *
   * A model is more than the file picked. A split model used to arrive as its
   * first shard alone, which then failed to load; and everything went into one
   * shared `imported` folder, where a projector named `mmproj-F16.gguf` could
   * not be told apart from any other model's and was never attached. Each
   * import now gets a folder of its own, with every shard and the projector
   * that belongs to it.
   */
  async import(sourcePath: string, opts: { projector?: string | null } = {}): Promise<InstalledModel | null> {
    if (!existsSync(sourcePath) || !/\.gguf$/i.test(sourcePath)) return null
    if (isProjectorFile(sourcePath)) {
      throw new Error(`${basename(sourcePath)} is a vision projector, not a model. Import it together with the model it belongs to.`)
    }
    const sources = shardSet(sourcePath)
    const projector =
      opts.projector ??
      projectorFor(sourcePath, safeList(dirname(sourcePath)).map((n) => join(dirname(sourcePath), n)), { sharedFolder: true })
    const stem = basename(sources[0]).replace(SHARD_SUFFIX, '').replace(/\.gguf$/i, '')
    const destDir = join(settings.get().storage.modelsDir, 'imported', stem)
    const plan = [...sources, ...(projector ? [projector] : [])].map((from) => ({ from, to: join(destDir, basename(from)) }))
    const missing = plan.filter((p) => !existsSync(p.to))
    const size = missing.reduce((n, p) => n + statSync(p.from).size, 0)

    if (size > 0) {
      const limitGB = settings.get().storage.cacheLimitGB
      const projected = this.totalBytes() + size
      if (limitGB > 0 && projected > limitGB * 1024 ** 3) {
        throw new Error(
          `Importing ${basename(sourcePath)} would take your models folder past the ${limitGB} GB budget. ` +
            'Raise it in Settings → Storage, or remove a model first.'
        )
      }
      mkdirSync(destDir, { recursive: true })
      const free = freeBytes(destDir)
      if (free !== null && free < size + SPACE_MARGIN_BYTES) {
        throw new Error(`Not enough disk space to import ${basename(sourcePath)}: ${bytes(size)} needed, ${bytes(free)} free.`)
      }
    }
    for (const { from, to } of missing) {
      // Off the main thread — a 20 GB copyFileSync froze the window for
      // minutes — and as a clone where the filesystem can make one (APFS,
      // Btrfs), which is instant and takes no extra space. Under a temporary
      // name, so a copy cut short is never indexed as a model.
      const partial = `${to}.part`
      try {
        await copyFile(from, partial, constants.COPYFILE_FICLONE)
        await rename(partial, to)
      } catch (err) {
        rmSync(partial, { force: true })
        throw err
      }
    }
    return this.add(join(destDir, basename(sources[0])))
  }

  /**
   * Writes the library index now. Changes are saved on a short timer, and the
   * last ones before quitting — a measured speed, a rename, `lastUsedAt` —
   * were lost when the app exited inside it. For the quit handler.
   */
  flush(): boolean {
    return this.index ? this.index.writeNow() : true
  }

  totalBytes(): number {
    return this.list().reduce((sum, m) => sum + m.sizeBytes, 0)
  }
}

export const models = new ModelRegistry()
