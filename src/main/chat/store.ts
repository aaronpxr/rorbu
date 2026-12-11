import { EventEmitter } from 'node:events'
import { readdirSync, readFileSync, writeFileSync, rmSync, existsSync, renameSync, statSync, mkdirSync } from 'node:fs'
import { readFile, readdir, stat, rm } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute, extname } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Attachment, ChatMessage, Conversation, ConversationMeta } from '@shared/types'
import { paths } from '../paths'
import { assertStoreId, isStoreId } from '../store/jsonStore'

/**
 * The shape a chat file has on disk. Files written before there was a version
 * read as 0 and are brought up to date by `migrate` as they are read.
 *
 * 1 — images are stored by reference to the copy in the attachments folder,
 *     not as a base64 data URL inside the chat.
 */
export const CHAT_SCHEMA_VERSION = 1

function file(id: string): string {
  return join(paths.chats, `${assertStoreId(id, 'conversation')}.json`)
}

function toMeta(c: Conversation): ConversationMeta {
  return {
    id: c.id,
    title: c.title,
    modelId: c.modelId,
    modelName: c.modelName,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    messageCount: c.messages.filter((m) => m.role === 'user' || m.role === 'assistant').length,
    attachmentCount: c.messages.reduce((n, m) => n + (m.attachments?.length ?? 0), 0),
    pinned: c.pinned,
    archived: c.archived
  }
}

const IMAGE_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp'
}

function isImage(a: Attachment): boolean {
  return a.mime.startsWith('image/')
}

/** True for a file inside our own attachments folder — the only ones we may delete or rely on. */
export function isOwnAttachment(path: string | undefined): boolean {
  if (!path) return false
  const rel = relative(resolve(paths.attachments), resolve(path))
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * Brings a chat read from disk up to the current shape. Anything a hand edit or
 * an old build left out gets its default, so the rest of the app can rely on
 * the fields being there. Data URLs from version 0 are left in place here and
 * moved out on the next save.
 */
export function migrate(raw: unknown): Conversation | null {
  if (!raw || typeof raw !== 'object') return null
  const c = raw as Partial<Conversation>
  if (typeof c.id !== 'string' || !isStoreId(c.id)) return null
  const now = Date.now()
  const messages: ChatMessage[] = (Array.isArray(c.messages) ? c.messages : []).filter(
    (m): m is ChatMessage => Boolean(m) && typeof m === 'object' && typeof (m as ChatMessage).role === 'string'
  )
  const conv: Conversation = {
    ...c,
    id: c.id,
    title: typeof c.title === 'string' ? c.title : 'New chat',
    modelId: c.modelId ?? null,
    modelName: c.modelName ?? null,
    createdAt: typeof c.createdAt === 'number' ? c.createdAt : now,
    updatedAt: typeof c.updatedAt === 'number' ? c.updatedAt : now,
    pinned: Boolean(c.pinned),
    archived: Boolean(c.archived),
    messageCount: 0,
    attachmentCount: 0,
    messages: messages.map((m) => ({ ...m, content: typeof m.content === 'string' ? m.content : '' })),
    // A chat from a newer build keeps its number, so saving it here does not
    // claim it is older than it is.
    schemaVersion: Math.max(CHAT_SCHEMA_VERSION, typeof c.schemaVersion === 'number' ? c.schemaVersion : 0)
  }
  return { ...conv, ...toMeta(conv) }
}

/**
 * An image attachment as it is stored: a path to our own copy and no data URL.
 *
 * Images used to be kept in the chat as base64 — up to 16 MB of text each —
 * and the whole conversation was rewritten on every turn and every slider
 * move: ten screenshots made each save write 100 MB and take most of a second
 * on the main thread. The copy in the attachments folder already exists for
 * almost every image; where it does not (a pasted image whose write failed, a
 * chat from an older build), it is written now.
 */
function externalise(a: Attachment): Attachment {
  if (!isImage(a) || !a.dataUrl) return a
  if (isOwnAttachment(a.path) && existsSync(a.path!)) {
    const { dataUrl: _dataUrl, ...rest } = a
    return rest
  }
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(a.dataUrl)
  if (!match) return a
  try {
    const target = join(paths.attachments, `${isStoreId(a.id) ? a.id : randomUUID()}${IMAGE_EXT[match[1]] ?? (extname(a.name) || '.img')}`)
    if (!existsSync(target)) writeFileSync(target, Buffer.from(match[2], 'base64'))
    const { dataUrl: _dataUrl, ...rest } = a
    return { ...rest, path: target }
  } catch {
    // Keeping the data URL beats losing the image.
    return a
  }
}

function externaliseAll(conv: Conversation): Conversation {
  let changed = false
  const messages = conv.messages.map((m) => {
    if (!m.attachments?.some((a) => isImage(a) && a.dataUrl)) return m
    changed = true
    return { ...m, attachments: m.attachments.map(externalise) }
  })
  return changed ? { ...conv, messages } : conv
}

/** Blocks the thread for `ms`; only ever for a few milliseconds while a file is locked. */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Renames over the old file, waiting out the moment a virus scanner or the
 * search indexer has it open. On Windows that moment fails the rename with
 * EPERM, EACCES or EBUSY, and the chat was not saved.
 */
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (attempt >= 3 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw err
      pause(10 * 2 ** attempt)
    }
  }
}

/** Conversations no longer carry their images, but a long one is still worth bounding. */
const CACHE_LIMIT = 16
const RETRY_MS = 5000

/**
 * Emits `saved` (the conversation) after every save and `removed` (its id)
 * after a delete — whoever made the change, so the companion API hears about a
 * rename in the desktop window as well as an answer it started itself.
 */
class ChatStore extends EventEmitter {
  private cache = new Map<string, Conversation>()

  /**
   * Sidebar rows, keyed by the file's mtime. The bounded conversation cache
   * above would otherwise make `list()` re-read and re-parse every chat on a
   * machine with more than a handful of them, and `list()` runs on every change.
   */
  private metaCache = new Map<string, { mtimeMs: number; meta: ConversationMeta }>()

  /**
   * Chats whose latest state is only in memory, because writing it failed.
   * They are retried in the background and never evicted from the cache —
   * evicting one would lose the change for good.
   */
  private dirty = new Set<string>()
  private retryTimer: NodeJS.Timeout | null = null

  /** Map iteration is insertion-ordered, which is all an LRU needs here. */
  private remember(conv: Conversation): void {
    this.cache.delete(conv.id)
    this.cache.set(conv.id, conv)
    for (const id of [...this.cache.keys()]) {
      if (this.cache.size <= CACHE_LIMIT) break
      if (!this.dirty.has(id)) this.cache.delete(id)
    }
  }

  list(includeArchived = true): ConversationMeta[] {
    const out: ConversationMeta[] = []
    const seen = new Set<string>()
    let names: string[] = []
    try {
      names = readdirSync(paths.chats)
    } catch {
      /* the folder is unreadable; what is in memory is all there is */
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const id = name.replace(/\.json$/, '')
      // Anything else in this folder is not ours; walking past it beats
      // throwing the whole sidebar away over one stray file.
      if (!isStoreId(id)) continue
      const meta = this.dirty.has(id) ? this.metaOfCached(id) : this.metaFor(id)
      if (!meta) continue
      seen.add(id)
      if (!includeArchived && meta.archived) continue
      out.push(meta)
    }
    // A chat whose very first write failed has no file yet, and is still a chat.
    for (const id of this.dirty) {
      if (seen.has(id)) continue
      const meta = this.metaOfCached(id)
      if (meta && (includeArchived || !meta.archived)) out.push(meta)
    }
    return out.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      return b.updatedAt - a.updatedAt
    })
  }

  private metaOfCached(id: string): ConversationMeta | null {
    const conv = this.cache.get(id)
    return conv ? toMeta(conv) : null
  }

  /** Re-reads a conversation only when its file has actually changed. */
  private metaFor(id: string): ConversationMeta | null {
    let mtimeMs: number
    try {
      mtimeMs = statSync(file(id)).mtimeMs
    } catch {
      return null
    }
    const hit = this.metaCache.get(id)
    if (hit && hit.mtimeMs === mtimeMs) return hit.meta

    const conv = this.get(id)
    if (!conv) return null
    const meta = toMeta(conv)
    this.metaCache.set(id, { mtimeMs, meta })
    return meta
  }

  get(id: string): Conversation | null {
    const cached = this.cache.get(id)
    if (cached) {
      this.remember(cached)
      return cached
    }
    const path = file(id)
    if (!existsSync(path)) return null
    try {
      const conv = migrate(JSON.parse(readFileSync(path, 'utf8')))
      if (!conv || conv.id !== id) return null
      this.remember(conv)
      return conv
    } catch {
      return null
    }
  }

  /**
   * The conversation with its images as data URLs again, for the renderer to
   * show and the runtime to read. Read asynchronously and only on demand —
   * never kept in the cache, never written back.
   */
  async withImages(conv: Conversation): Promise<Conversation> {
    if (!conv.messages.some((m) => m.attachments?.some((a) => isImage(a) && !a.dataUrl && a.path))) return conv
    const messages = await Promise.all(
      conv.messages.map(async (m) => {
        if (!m.attachments?.some((a) => isImage(a) && !a.dataUrl && a.path)) return m
        const attachments = await Promise.all(
          m.attachments.map(async (a) => {
            if (!isImage(a) || a.dataUrl || !a.path) return a
            try {
              return { ...a, dataUrl: `data:${a.mime};base64,${(await readFile(a.path)).toString('base64')}` }
            } catch {
              // The copy is gone; the attachment still says what it was.
              return a
            }
          })
        )
        return { ...m, attachments }
      })
    )
    return { ...conv, messages }
  }

  create(input: { title?: string; modelId?: string | null; modelName?: string | null }): Conversation {
    const now = Date.now()
    const conv: Conversation = {
      id: randomUUID(),
      title: input.title ?? 'New chat',
      modelId: input.modelId ?? null,
      modelName: input.modelName ?? null,
      createdAt: now,
      updatedAt: now,
      messageCount: 0,
      attachmentCount: 0,
      pinned: false,
      archived: false,
      messages: [],
      schemaVersion: CHAT_SCHEMA_VERSION
    }
    return this.save(conv)
  }

  /**
   * Saves a conversation, and never throws.
   *
   * A failed write — a full disk, a file another program holds — used to
   * throw out of the middle of a finished generation, which then reported
   * "Generation failed" for an answer that had arrived in full. The change is
   * kept in memory, retried in the background and on `flush`.
   */
  save(conv: Conversation): Conversation {
    const next = externaliseAll({
      ...conv,
      updatedAt: Date.now(),
      schemaVersion: Math.max(CHAT_SCHEMA_VERSION, conv.schemaVersion ?? 0)
    })
    Object.assign(next, toMeta(next))
    this.dirty.add(next.id)
    this.remember(next)
    this.write(next.id)
    this.emit('saved', next)
    return next
  }

  /** Writes one chat from memory; false when that failed and a retry is scheduled. */
  private write(id: string): boolean {
    const conv = this.cache.get(id)
    if (!conv) {
      this.dirty.delete(id)
      return true
    }
    try {
      mkdirSync(paths.chats, { recursive: true })
      const tmp = `${file(id)}.tmp`
      writeFileSync(tmp, JSON.stringify(conv, null, 2), 'utf8')
      renameWithRetry(tmp, file(id))
      this.dirty.delete(id)
      this.metaCache.delete(id)
      return true
    } catch (err) {
      console.error(`[chats] could not save ${id}: ${(err as Error).message}`)
      this.scheduleRetry()
      return false
    }
  }

  private scheduleRetry(): void {
    if (this.retryTimer) return
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.flush()
    }, RETRY_MS)
    // A retry must not hold a quitting app open.
    this.retryTimer.unref?.()
  }

  /** Writes every chat whose last save failed. True when nothing is left unsaved. */
  flush(): boolean {
    let ok = true
    for (const id of [...this.dirty]) ok = this.write(id) && ok
    return ok
  }

  /** True while some chat's latest state has not reached the disk. */
  hasUnsaved(): boolean {
    return this.dirty.size > 0
  }

  update(id: string, fn: (c: Conversation) => Conversation): Conversation | null {
    const conv = this.get(id)
    if (!conv) return null
    return this.save(fn(conv))
  }

  /**
   * Deleting the conversation used to leave its attachment copies behind for
   * good — a folder that only ever grew. Take them with it, but only the ones
   * that actually live in our own attachments folder: `ingest` falls back to
   * the user's original path when the copy fails, and that file is not ours.
   */
  private removeAttachments(conv: Conversation): void {
    for (const message of conv.messages) {
      for (const attachment of message.attachments ?? []) {
        if (!isOwnAttachment(attachment.path)) continue
        try {
          rmSync(resolve(attachment.path!), { force: true })
        } catch {
          /* already gone */
        }
      }
    }
  }

  /**
   * Deletes copies in the attachments folder that no chat refers to.
   *
   * Every file attached to the composer is copied there straight away, before
   * it is sent — and one removed from the composer again, attached as a design
   * reference, or left behind when the app quit was never collected. Only files
   * older than `minAgeMs` go, so nothing a composer is holding right now is
   * touched. Returns how many were removed.
   */
  async sweepOrphans(minAgeMs = 60 * 60_000): Promise<number> {
    const referenced = new Set<string>()
    for (const meta of this.list()) {
      const conv = this.get(meta.id)
      for (const m of conv?.messages ?? []) {
        for (const a of m.attachments ?? []) if (a.path) referenced.add(resolve(a.path))
      }
    }
    let names: string[]
    try {
      names = await readdir(paths.attachments)
    } catch {
      return 0
    }
    let removed = 0
    const cutoff = Date.now() - minAgeMs
    for (const name of names) {
      const full = resolve(join(paths.attachments, name))
      if (referenced.has(full)) continue
      try {
        const st = await stat(full)
        // ctime, not just mtime: a copy can carry the original's mtime from
        // a year ago (macOS copies it), while ctime is when it landed here.
        if (!st.isFile() || Math.max(st.mtimeMs, st.ctimeMs) > cutoff) continue
        await rm(full, { force: true })
        removed++
      } catch {
        /* gone already, or not ours to touch */
      }
    }
    return removed
  }

  remove(id: string): boolean {
    const conv = this.get(id)
    this.cache.delete(id)
    this.metaCache.delete(id)
    this.dirty.delete(id)
    try {
      rmSync(file(id), { force: true })
      if (conv) this.removeAttachments(conv)
      this.emit('removed', id)
      return true
    } catch {
      return false
    }
  }
}

export const chats = new ChatStore()
