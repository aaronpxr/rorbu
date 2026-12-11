/**
 * The seams between the shared core and the platform it runs on (section 8 of
 * the October 2026 checkup). The core never imports Node, Electron or React
 * Native; what it needs from them comes in through one of these.
 *
 * Only the shapes for now. The desktop services (chat, models, downloads,
 * design) still call Node directly and move behind these one at a time; the
 * desktop implementations that are a few lines each are in
 * `src/main/ports.ts`, and `engine/openaiBackend.ts` is the first backend.
 */

import type { ChatEvent, ChatParams } from './engine/openaiClient'
import type { Conversation, ConversationMeta, DesignProject, InstalledModel, Settings } from './shared/types'

// ── Storage ─────────────────────────────────────────────────────────────────

/**
 * Records with an id. The desktop keeps them as JSON files today; the phone
 * will keep them in SQLite. Asynchronous throughout, because SQLite on the
 * phone is, even where the desktop's JSON files are not.
 */
export interface Repository<T, Summary = T> {
  list(): Promise<Summary[]>
  get(id: string): Promise<T | null>
  put(item: T): Promise<void>
  remove(id: string): Promise<boolean>
}

/** A single document: the settings, the model index. */
export interface Document<T> {
  read(): Promise<T>
  write(value: T): Promise<void>
}

export interface Storage {
  chats: Repository<Conversation, ConversationMeta>
  settings: Document<Settings>
  models: Repository<InstalledModel>
  designs: Repository<DesignProject>
}

// ── File system ─────────────────────────────────────────────────────────────

export interface FileStat {
  size: number
  mtimeMs: number
  isDirectory: boolean
}

/**
 * A file opened for reading at any offset. The GGUF header reader needs this:
 * it reads a few megabytes from the front of a 20 GB file, a field at a time,
 * and must not load the rest.
 */
export interface RandomAccessFile {
  readonly size: number
  /** Up to `length` bytes from `position`; fewer only at the end of the file. */
  read(position: number, length: number): Promise<Uint8Array>
  close(): Promise<void>
}

export interface WritableFile {
  write(chunk: Uint8Array): Promise<void>
  close(): Promise<void>
}

export interface FileSystem {
  /** null when nothing is there. */
  stat(path: string): Promise<FileStat | null>
  /** Entry names (not paths) in `dir`. */
  list(dir: string): Promise<string[]>
  openRandomAccess(path: string): Promise<RandomAccessFile>
  /** The bytes of `path` from `start` (inclusive) to `end` (exclusive), in chunks. */
  readStream(path: string, range?: { start?: number; end?: number }): AsyncIterable<Uint8Array>
  /** `append` continues a partial download instead of starting over. */
  writeStream(path: string, opts?: { append?: boolean }): Promise<WritableFile>
  readText(path: string): Promise<string>
  writeText(path: string, text: string): Promise<void>
  /** Replaces `to` if it exists. */
  rename(from: string, to: string): Promise<void>
  /** Files and folders alike; nothing there is not an error. */
  remove(path: string): Promise<void>
  mkdir(path: string): Promise<void>
}

// ── Inference ───────────────────────────────────────────────────────────────

/** A chat request without the transport: where it goes is the backend's business. */
export type ChatRequest = Omit<ChatParams, 'endpoint' | 'apiKey' | 'signal'>

export interface InferenceCapabilities {
  /** Takes images with a message. */
  vision: boolean
  /** Native tool calls (the agents fall back to a JSON protocol without). */
  tools: boolean
  /** Can pin a reply to a JSON schema. */
  structuredOutput: boolean
}

/**
 * Whatever runs the model: llama-server on the desktop, llama.rn on the phone,
 * the desktop seen from the phone, or Ollama and LM Studio. `ChatEvent` is the
 * stream the desktop already speaks.
 */
export interface InferenceBackend {
  readonly kind: 'llama-server' | 'llama-rn' | 'remote' | 'openai-compatible'
  capabilities(): InferenceCapabilities
  /** Backends that hold one model in memory at a time load and unload it. */
  load?(modelId: string, opts?: { contextLength?: number; signal?: AbortSignal }): Promise<void>
  unload?(): Promise<void>
  /** Streams one answer. Aborting the signal stops generation where it runs. */
  chat(request: ChatRequest, signal?: AbortSignal): AsyncIterable<ChatEvent>
}

// ── HTTP ────────────────────────────────────────────────────────────────────

/**
 * The Fetch API, and no more of it than the core uses: a streaming body
 * (`res.body.getReader()`) and cancellation through `init.signal`. Node and
 * Electron have it built in; React Native gets the streaming body from
 * `expo/fetch`.
 */
export interface HttpClient {
  fetch(url: string, init?: RequestInit): Promise<Response>
}

// ── Platform ────────────────────────────────────────────────────────────────

export interface Logger {
  info(message: string, ...rest: unknown[]): void
  warn(message: string, ...rest: unknown[]): void
  error(message: string, ...rest: unknown[]): void
}

/**
 * The rest of what differs per platform. Not here on purpose: timers. The core
 * uses plain `setTimeout`, which every platform has, and never `.unref()`,
 * which only Node has.
 */
export interface Platform {
  readonly os: 'macos' | 'windows' | 'linux' | 'ios' | 'android'
  /** Folders the core may write to, all of them existing. */
  readonly paths: { readonly data: string; readonly models: string }
  /** How much memory a model may take on this machine right now. */
  memoryBudgetBytes(): Promise<number>
  /** Lowercase hex. A download is checked against what Hugging Face publishes. */
  sha256(data: Uint8Array | string): Promise<string>
  /**
   * Hermes has no `crypto.randomUUID` (no `globalThis.crypto` at all without
   * a polyfill), so ids come from here rather than from the global.
   */
  randomUUID(): string
  readonly log: Logger
}
