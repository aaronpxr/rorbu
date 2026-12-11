import { EventEmitter } from 'node:events'
import { closeSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, type Dirent } from 'node:fs'
import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import type { IndexStatus, RetrievalHit } from '@shared/types'
import { paths } from '../paths'
import { FileCache } from '../store/fileCache'
import { isSecretPath } from '../agent/permissions'
import { embedder } from './embedder'
import { chunkFile, embeddableText, looksGenerated, normalise, topMatches, type Chunk } from '@core/rag/chunk'
import { keepAwake } from '../power'

/**
 * A searchable index of one project.
 *
 * The catalogue has shipped an embedding model since the first release, with the
 * blurb "Embeddings for file search" — a feature that did not exist. This is it.
 *
 * It matters most for the code agent. Its only ways into a repository were a
 * tree outline capped at 400 lines, three project files read at 4000 characters
 * each, and grep — so on anything large it planned nearly blind and searched by
 * guessing at identifiers. Retrieval lets it ask what a thing *is* rather than
 * what it is spelled.
 *
 * Storage is three files per project: a small JSON with where every chunk is,
 * every vector end to end in one binary blob, and every chunk's text end to end
 * in another. Vectors in JSON would be several times the size and slow to parse,
 * and a native vector database is a compiler on the build machine for a problem
 * that a dot product solves.
 *
 * The texts used to sit in the JSON too, which made it ~22 MB at the chunk limit
 * — parsed synchronously in the main process, freezing the window, whenever the
 * index was looked at. A search wants eight of twenty thousand texts, so they
 * are read by offset when one is asked for, and the JSON stays small enough
 * that `status()`, which the agent calls several times a step, costs nothing.
 */

const IGNORED_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', 'target', '.venv', 'venv',
  '__pycache__', '.cache', '.turbo', '.parcel-cache', 'vendor', '.gradle', 'Pods', '.idea',
  'coverage', '.pytest_cache', '.mypy_cache', 'release'
])

const INDEXABLE = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rb', '.go', '.rs', '.java', '.kt',
  '.swift', '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.sh', '.zsh', '.sql', '.graphql',
  '.vue', '.svelte', '.css', '.scss', '.html', '.md', '.markdown', '.txt', '.json', '.yaml',
  '.yml', '.toml', '.lean', '.ex', '.exs', '.scala', '.clj', '.hs', '.ml', '.r'
])

/** A file past this is generated or data; either way it is not what anyone is looking for. */
const MAX_FILE_BYTES = 400 * 1024

/** Whole-project ceilings, so indexing a monorepo cannot run for an hour. */
const MAX_FILES = 4000
const MAX_CHUNKS = 20_000

/** How deep below the project root the scan goes. */
const MAX_DEPTH = 8

/**
 * How long a look at the project's files counts as current. `status()` answers
 * from the last look and starts a new one in the background once it is older.
 */
const RECHECK_MS = 5000

/**
 * Bumped when the vectors of an older index no longer line up with how this
 * build asks: 2 added the task prefixes and the model's own pooling, so an
 * index from before reads as missing and is built again rather than quietly
 * mismatching every query. 3 moved the texts out of the JSON and cuts long
 * lines instead of skipping their files.
 */
const INDEX_VERSION = 3

/** Path (an index into `paths`), first line, last line, byte offset and byte length in the text file. */
type ChunkRef = [path: number, startLine: number, endLine: number, offset: number, length: number]

interface FileMark {
  mtimeMs: number
  size: number
}

interface IndexMeta {
  version: typeof INDEX_VERSION
  projectPath: string
  modelId: string
  dimensions: number
  builtAt: number
  /**
   * Names the vector and text files of this build. A build writes new ones and
   * switches the JSON over last, so an interrupted write leaves the previous
   * index whole rather than a JSON pointing into the wrong vectors.
   */
  stamp: string
  paths: string[]
  chunks: ChunkRef[]
  textBytes: number
  /** mtime and size of every indexed file: what a rebuild reuses, and what `stale` compares. */
  files: Record<string, FileMark>
  /** Files looked at and left out (too large, generated), so a rebuild need not read them again. */
  skipped: Record<string, FileMark>
  /**
   * Every scanned folder's mtime and how many entries in it the scan took in. A
   * folder's mtime moves when something is added to it, which is how a new file
   * shows up as `stale` without walking the whole tree again.
   */
  dirs: Record<string, { mtimeMs: number; entries: number }>
}

function keyFor(projectPath: string): string {
  return createHash('sha1').update(resolve(projectPath)).digest('hex').slice(0, 16)
}

function metaPath(projectPath: string): string {
  return join(paths.indexes, `${keyFor(projectPath)}.json`)
}

function vectorPath(projectPath: string, stamp: string): string {
  return join(paths.indexes, `${keyFor(projectPath)}.${stamp}.vec`)
}

function textPath(projectPath: string, stamp: string): string {
  return join(paths.indexes, `${keyFor(projectPath)}.${stamp}.txt`)
}

/** Removes every file of a project's index except the ones named in `keep`. */
function sweep(projectPath: string, keep: string[] = []): void {
  const prefix = `${keyFor(projectPath)}.`
  let names: string[]
  try {
    names = readdirSync(paths.indexes)
  } catch {
    return
  }
  for (const name of names) {
    const full = join(paths.indexes, name)
    if (!name.startsWith(prefix) || keep.includes(full)) continue
    try {
      rmSync(full, { force: true })
    } catch {
      /* already gone */
    }
  }
}

function sameMark(a: FileMark | undefined, b: FileMark): boolean {
  return Boolean(a) && a!.mtimeMs === b.mtimeMs && a!.size === b.size
}

/**
 * What in one folder the index takes in, judged by name alone: the files it
 * would read and the folders it would walk into. The build and the staleness
 * check both go through here, so they cannot disagree on what counts.
 */
function admitted(relDir: string, entries: Dirent[], depth: number): { files: string[]; dirs: string[] } {
  const files: string[] = []
  const dirs: string[] = []
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue
    if (entry.name.startsWith('.') && entry.name !== '.github') continue
    const rel = relDir ? `${relDir}/${entry.name}` : entry.name
    // Neither a file nor a directory here means a symlink, which also rules out
    // cycles — the same choice `fileTree` makes.
    if (entry.isDirectory()) {
      if (depth > 0) dirs.push(rel)
      continue
    }
    if (!entry.isFile()) continue
    const dot = entry.name.lastIndexOf('.')
    if (dot === -1 || !INDEXABLE.has(entry.name.slice(dot).toLowerCase())) continue
    // Named for what it is. Since `looksGenerated` goes by the share of long
    // lines, a bundle behind a banner of short comment lines could pass it.
    if (/\.min\.(js|css)$/i.test(entry.name)) continue
    // The agent's own rule: a secrets file is not something to scatter into
    // an index that later gets pasted into a prompt.
    if (isSecretPath(rel)) continue
    files.push(rel)
  }
  return { files, dirs }
}

function depthOf(relDir: string): number {
  return MAX_DEPTH - (relDir ? relDir.split('/').length : 0)
}

/**
 * Every file the index would consider, project-relative with forward slashes.
 *
 * Asynchronous on purpose: the walk used to read up to four thousand files
 * synchronously in the main process, and the window froze for the length of it.
 */
async function scan(projectPath: string): Promise<{ files: string[]; dirs: IndexMeta['dirs'] }> {
  const files: string[] = []
  const dirs: IndexMeta['dirs'] = {}
  const visit = async (relDir: string): Promise<void> => {
    const full = relDir ? join(projectPath, relDir) : projectPath
    let mtimeMs: number
    let entries: Dirent[]
    try {
      // The mtime first: anything added between the two then shows as a change
      // on the next check rather than slipping in unrecorded.
      mtimeMs = (await stat(full)).mtimeMs
      entries = await readdir(full, { withFileTypes: true })
    } catch {
      return
    }
    const found = admitted(relDir, entries, depthOf(relDir))
    dirs[relDir] = { mtimeMs, entries: found.files.length + found.dirs.length }
    files.push(...found.files)
    for (const dir of found.dirs) await visit(dir)
  }
  await visit('')
  return { files, dirs }
}

async function moved(projectPath: string, rel: string, mark: FileMark | undefined): Promise<boolean> {
  try {
    const now = await stat(join(projectPath, rel))
    return !sameMark(mark, { mtimeMs: now.mtimeMs, size: now.size })
  } catch {
    return true
  }
}

/**
 * How many indexed files have changed or gone since the build, plus how many
 * have been added in folders that changed. A stat per indexed file and per
 * folder, in parallel and off the main thread's critical path; only a folder
 * whose mtime moved is read again.
 */
async function countChanges(projectPath: string, meta: IndexMeta): Promise<number> {
  const inBatches = async <T>(items: T[], each: (item: T) => Promise<number>): Promise<number> => {
    let total = 0
    for (let i = 0; i < items.length; i += 64) {
      const counts = await Promise.all(items.slice(i, i + 64).map(each))
      total += counts.reduce((a, b) => a + b, 0)
    }
    return total
  }
  const changed = await inBatches(Object.entries(meta.files), async ([rel, mark]) =>
    (await moved(projectPath, rel, mark)) ? 1 : 0
  )
  const added = await inBatches(Object.entries(meta.dirs), async ([relDir, was]) => {
    const full = relDir ? join(projectPath, relDir) : projectPath
    try {
      if ((await stat(full)).mtimeMs === was.mtimeMs) return 0
      const found = admitted(relDir, await readdir(full, { withFileTypes: true }), depthOf(relDir))
      return Math.max(0, found.files.length + found.dirs.length - was.entries)
    } catch {
      // A folder that went away took its files with it, and those are counted above.
      return 0
    }
  })
  return changed + added
}

/** The texts of the given chunks, read by offset rather than loading the whole file. */
function readTexts(file: string, refs: ChunkRef[]): string[] {
  let fd: number
  try {
    fd = openSync(file, 'r')
  } catch {
    return refs.map(() => '')
  }
  try {
    return refs.map(([, , , offset, length]) => {
      const buffer = Buffer.alloc(length)
      readSync(fd, buffer, 0, length, offset)
      return buffer.toString('utf8')
    })
  } finally {
    closeSync(fd)
  }
}

/** One chunk on its way into a build: its text as bytes, and where its vector comes from. */
interface Entry {
  path: string
  startLine: number
  endLine: number
  text: Buffer
  /** Its row in the previous build's vectors, or null when it has to be embedded. */
  from: number | null
}

class ProjectIndex extends EventEmitter {
  /** The project currently being indexed, so two runs cannot interleave. */
  private building: string | null = null
  private cancelled = false

  /** The last look at each project's files, per build: how many changed, and when. */
  private freshness = new Map<string, { stamp: string; checkedAt: number; changed: number; running: Promise<number> | null }>()

  /**
   * What the index holds, answered from memory.
   *
   * `stale` says the project has moved on since the build — the agent edited a
   * file, a checkout replaced half the tree, someone added a module — so hits
   * may quote old text at old line numbers. It comes from the last look at the
   * files, at most `RECHECK_MS` old; `refreshStatus` waits for a new one.
   */
  status(projectPath: string): IndexStatus {
    const meta = this.readMeta(projectPath)
    const changed = meta ? this.changedSince(projectPath, meta) : 0
    return {
      projectPath,
      exists: Boolean(meta),
      building: this.building === projectPath,
      chunks: meta?.chunks.length ?? 0,
      files: meta ? Object.keys(meta.files).length : 0,
      builtAt: meta?.builtAt ?? null,
      modelId: meta?.modelId ?? null,
      stale: changed > 0,
      changedFiles: changed
    }
  }

  /** `status()` after a fresh look at the files, for a caller that has just changed some. */
  async refreshStatus(projectPath: string): Promise<IndexStatus> {
    const meta = this.readMeta(projectPath)
    if (meta) {
      this.changedSince(projectPath, meta)
      // A look already under way may have started before the change the caller
      // is asking about, so wait it out and take another.
      await this.freshness.get(projectPath)?.running
      await this.recheck(projectPath, meta)
    }
    return this.status(projectPath)
  }

  private changedSince(projectPath: string, meta: IndexMeta): number {
    let fresh = this.freshness.get(projectPath)
    if (!fresh || fresh.stamp !== meta.stamp) {
      fresh = { stamp: meta.stamp, checkedAt: 0, changed: 0, running: null }
      this.freshness.set(projectPath, fresh)
    }
    if (!fresh.running && Date.now() - fresh.checkedAt > RECHECK_MS) void this.recheck(projectPath, meta)
    return fresh.changed
  }

  private recheck(projectPath: string, meta: IndexMeta): Promise<number> {
    const fresh = this.freshness.get(projectPath)
    if (!fresh || fresh.stamp !== meta.stamp) return Promise.resolve(0)
    if (fresh.running) return fresh.running
    const settle = (changed: number): number => {
      fresh.running = null
      fresh.checkedAt = Date.now()
      const before = fresh.changed
      fresh.changed = changed
      // Only for the build it was about: a rebuild in the meantime starts over,
      // and one under way reports for itself when it is done.
      if (before !== changed && this.freshness.get(projectPath) === fresh && this.building !== projectPath) {
        this.emit('changed', this.status(projectPath))
      }
      return changed
    }
    fresh.running = countChanges(projectPath, meta).then(settle, () => settle(fresh.changed))
    return fresh.running
  }

  /** Parsed once per change of the file, not once per call — see `FileCache`. */
  private metas = new FileCache<IndexMeta>((path) => {
    try {
      const meta = JSON.parse(readFileSync(path, 'utf8')) as IndexMeta
      return meta.version === INDEX_VERSION && meta.chunks?.length ? meta : null
    } catch {
      return null
    }
  }, 2)

  private vectorFiles = new FileCache<Float32Array>((path) => {
    try {
      const buffer = readFileSync(path)
      // A Buffer's underlying memory is not guaranteed to be 4-byte aligned, and
      // Float32Array demands it — copy rather than hope.
      const copy = new ArrayBuffer(buffer.byteLength)
      Buffer.from(copy).set(buffer)
      return new Float32Array(copy)
    } catch {
      return null
    }
  }, 2)

  /**
   * The project's index, or null when there is none or its files do not belong
   * together — a vector or text file of the wrong length is a write that never
   * finished, and reading it would pair queries with the wrong passages.
   */
  private readMeta(projectPath: string): IndexMeta | null {
    const meta = this.metas.get(metaPath(projectPath))
    if (!meta) return null
    try {
      if (statSync(vectorPath(projectPath, meta.stamp)).size !== meta.chunks.length * meta.dimensions * 4) return null
      if (statSync(textPath(projectPath, meta.stamp)).size !== meta.textBytes) return null
    } catch {
      return null
    }
    return meta
  }

  private readVectors(projectPath: string, meta: IndexMeta): Float32Array | null {
    const vectors = this.vectorFiles.get(vectorPath(projectPath, meta.stamp))
    return vectors && vectors.length === meta.chunks.length * meta.dimensions ? vectors : null
  }

  cancel(): void {
    if (this.building) this.cancelled = true
  }

  remove(projectPath: string): void {
    sweep(projectPath)
    this.freshness.delete(projectPath)
    this.emit('changed', this.status(projectPath))
  }

  /**
   * The previous build, when its vectors can stand next to new ones: same
   * version (checked on reading), same embedding model, every file present.
   */
  private reusable(projectPath: string): { meta: IndexMeta; vectors: Float32Array; texts: Buffer } | null {
    const meta = this.readMeta(projectPath)
    if (!meta) return null
    const modelId = embedder.modelId ?? embedder.available()?.id ?? null
    if (!modelId || meta.modelId !== modelId) return null
    const vectors = this.readVectors(projectPath, meta)
    if (!vectors) return null
    try {
      const texts = readFileSync(textPath(projectPath, meta.stamp))
      return texts.length === meta.textBytes ? { meta, vectors, texts } : null
    } catch {
      return null
    }
  }

  /**
   * Builds or rebuilds the index for a project.
   *
   * Incremental by file: a file whose mtime and size match the previous build
   * keeps its chunks and vectors and is not even read, and only what changed is
   * embedded. That was promised here before but never done — every rebuild
   * re-embedded the whole project, so nobody rebuilt, and the agent searched an
   * index that no longer matched the files. Vectors are reused per file, not per
   * chunk: a file that gained a line shifts every chunk boundary below it, so a
   * changed file is chunked and embedded whole again.
   */
  async build(projectPath: string): Promise<IndexStatus> {
    if (this.building) throw new Error('Es wird bereits ein Projekt indiziert')
    this.building = projectPath
    this.cancelled = false
    const report = (phase: string, done: number, total: number): void => {
      this.emit('progress', { projectPath, phase, done, total })
    }

    const awake = keepAwake('indexing a project')
    try {
      report('scanning', 0, 0)
      const previous = this.reusable(projectPath)
      const reuse = new Map<string, number[]>()
      if (previous) {
        previous.meta.chunks.forEach(([path], i) => {
          const name = previous.meta.paths[path]
          const rows = reuse.get(name)
          if (rows) rows.push(i)
          else reuse.set(name, [i])
        })
      }

      const scanned = await scan(projectPath)
      const entries: Entry[] = []
      const fresh: { entry: number; chunk: Chunk }[] = []
      const files: IndexMeta['files'] = {}
      const skipped: IndexMeta['skipped'] = {}
      let seen = 0

      for (const rel of scanned.files) {
        if (this.cancelled) throw new Error('Indizierung abgebrochen')
        if (seen >= MAX_FILES || entries.length >= MAX_CHUNKS) break
        const full = join(projectPath, rel)
        let mark: FileMark
        try {
          const info = await stat(full)
          mark = { mtimeMs: info.mtimeMs, size: info.size }
        } catch {
          continue
        }

        if (previous && sameMark(previous.meta.files[rel], mark)) {
          seen++
          files[rel] = mark
          for (const row of reuse.get(rel) ?? []) {
            if (entries.length >= MAX_CHUNKS) break
            const [, startLine, endLine, offset, length] = previous.meta.chunks[row]
            entries.push({ path: rel, startLine, endLine, text: previous.texts.subarray(offset, offset + length), from: row })
          }
          continue
        }
        if (previous && sameMark(previous.meta.skipped[rel], mark)) {
          skipped[rel] = mark
          continue
        }
        if (mark.size > MAX_FILE_BYTES) {
          skipped[rel] = mark
          continue
        }

        let text: string
        try {
          text = await readFile(full, 'utf8')
        } catch {
          continue
        }
        if (text.includes('\0') || looksGenerated(text)) {
          skipped[rel] = mark
          continue
        }

        seen++
        files[rel] = mark
        for (const chunk of chunkFile(rel, text)) {
          if (entries.length >= MAX_CHUNKS) break
          fresh.push({ entry: entries.length, chunk })
          entries.push({ path: rel, startLine: chunk.startLine, endLine: chunk.endLine, text: Buffer.from(chunk.text, 'utf8'), from: null })
        }
      }

      if (!entries.length) throw new Error('In diesem Projekt ist nichts zu indizieren')

      let added: Float32Array = new Float32Array(0)
      if (fresh.length) {
        report('embedding', 0, fresh.length)
        const prefix = embedder.prefixes().document
        added = await embedder.embedAll(
          fresh.map(({ chunk }) => embeddableText(chunk, prefix)),
          (done) => {
            report('embedding', done, fresh.length)
            return !this.cancelled
          }
        )
      }
      if (this.cancelled) throw new Error('Indizierung abgebrochen')

      const dimensions = fresh.length ? added.length / fresh.length : previous!.meta.dimensions
      if (!Number.isInteger(dimensions) || dimensions < 8) {
        throw new Error('Das Embedding-Modell hat unerwartete Vektoren geliefert')
      }
      if (previous && entries.some((e) => e.from !== null) && dimensions !== previous.meta.dimensions) {
        throw new Error('The embedding model changed its vector size since the last build. Delete the index and build it again.')
      }

      report('writing', entries.length, entries.length)
      // Normalised at build time, so every later search is a dot product.
      const vectors = new Float32Array(entries.length * dimensions)
      fresh.forEach(({ entry }, i) => {
        vectors.set(normalise(added.subarray(i * dimensions, (i + 1) * dimensions)), entry * dimensions)
      })
      const pathIndex = new Map<string, number>()
      const chunks: ChunkRef[] = []
      let offset = 0
      entries.forEach((entry, i) => {
        if (entry.from !== null) {
          vectors.set(previous!.vectors.subarray(entry.from * dimensions, (entry.from + 1) * dimensions), i * dimensions)
        }
        if (!pathIndex.has(entry.path)) pathIndex.set(entry.path, pathIndex.size)
        chunks.push([pathIndex.get(entry.path)!, entry.startLine, entry.endLine, offset, entry.text.length])
        offset += entry.text.length
      })
      const texts = Buffer.concat(entries.map((e) => e.text))

      const stamp = randomBytes(6).toString('hex')
      const meta: IndexMeta = {
        version: INDEX_VERSION,
        projectPath,
        modelId: embedder.modelId ?? previous?.meta.modelId ?? 'unknown',
        dimensions,
        builtAt: Date.now(),
        stamp,
        paths: [...pathIndex.keys()],
        chunks,
        textBytes: texts.length,
        files,
        skipped,
        dirs: scanned.dirs
      }
      const vecFile = vectorPath(projectPath, stamp)
      const textFile = textPath(projectPath, stamp)
      await writeFile(`${vecFile}.tmp`, Buffer.from(vectors.buffer, vectors.byteOffset, vectors.byteLength))
      await writeFile(`${textFile}.tmp`, texts)
      await writeFile(`${metaPath(projectPath)}.tmp`, JSON.stringify(meta), 'utf8')
      renameSync(`${vecFile}.tmp`, vecFile)
      renameSync(`${textFile}.tmp`, textFile)
      // The JSON last: until it moves, the previous build is the one in use.
      renameSync(`${metaPath(projectPath)}.tmp`, metaPath(projectPath))
      // And the cache is told rather than left to notice. With nothing changed the
      // JSON is as long as the last one, and a rebuild that embeds nothing can write
      // it within the same step of the file clock (15.6 ms on NTFS): mtime and size
      // both the same. Every read then went on answering with the previous build,
      // whose files the sweep below deletes, so the index read as missing and the
      // next build embedded everything again — seen on Windows on ARM. The vectors
      // need no such word: each build writes its own file under its own stamp and
      // never touches it again, so their cache is never asked about a rewritten one.
      this.metas.set(metaPath(projectPath), meta)
      sweep(projectPath, [metaPath(projectPath), vecFile, textFile])

      // Just looked at every file, so the build is fresh by definition.
      this.freshness.set(projectPath, { stamp, checkedAt: Date.now(), changed: 0, running: null })
      const status = this.status(projectPath)
      this.emit('changed', status)
      return status
    } finally {
      awake()
      this.building = null
      this.cancelled = false
      report('done', 0, 0)
    }
  }

  /**
   * The best matching chunks for a plain-language query.
   *
   * A hit from a file that changed since the build says so: its text is what
   * the file said then, and its line numbers may have moved.
   */
  async search(projectPath: string, query: string, limit = 8): Promise<RetrievalHit[]> {
    const meta = this.readMeta(projectPath)
    const vectors = meta && this.readVectors(projectPath, meta)
    if (!meta || !vectors) return []

    // One text in, so what comes back *is* the query vector — asked the way
    // the model was trained to be asked, as the passages were when indexed.
    const queryVector = await embedder.embedAll([`${embedder.prefixes().query}${query}`])
    if (queryVector.length !== meta.dimensions) return []
    normalise(queryVector)

    // A low floor rather than none: below it the "best" match is just the least
    // unrelated chunk in the project, and handing that to a model is worse than
    // handing it nothing.
    const best = topMatches(queryVector, vectors, meta.chunks.length, limit, 0.2)
    const refs = best.map(({ index }) => meta.chunks[index])
    const texts = readTexts(textPath(projectPath, meta.stamp), refs)
    const stale = await Promise.all(refs.map(([path]) => moved(projectPath, meta.paths[path], meta.files[meta.paths[path]])))
    return best.map(({ score }, i) => ({
      path: meta.paths[refs[i][0]],
      startLine: refs[i][1],
      endLine: refs[i][2],
      text: texts[i],
      score: Math.round(score * 1000) / 1000,
      ...(stale[i] ? { stale: true } : {})
    }))
  }
}

export const projectIndex = new ProjectIndex()
