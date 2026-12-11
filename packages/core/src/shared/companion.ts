/**
 * The companion API: how a phone (or a second computer) talks to Rorbu on
 * the desktop over the local network — checkup section 7.4, step M1.
 *
 * One contract for both ends. The desktop serves it from the main process, the
 * mobile app imports these types as they are, so a field renamed on one side
 * is a type error on the other rather than a silent `undefined` on the phone.
 * Kept free of Node, Electron and React Native imports for that reason.
 *
 * Transport, in short:
 * - HTTPS on a LAN address only, with a self-signed certificate. The phone
 *   learns the certificate's SHA-256 fingerprint from the pairing QR code and
 *   pins it; there is no CA to trust.
 * - Pairing: the desktop shows a QR code with a one-time code (valid for a few
 *   minutes). The phone trades it for a device token at `POST /pair`. Every
 *   other request carries `Authorization: Bearer <token>`. Tokens are stored
 *   hashed and can be revoked one device at a time.
 * - Live updates are one Server-Sent Events stream per device (`GET /events`),
 *   resumable with `Last-Event-ID`: a phone that loses Wi-Fi for a moment
 *   picks up where it left off, and the generation runs on the desktop the
 *   whole time either way. The stream opens with `retry: 3000`
 *   (`COMPANION_SSE_RETRY_MS`) and carries a `: ping` comment line every 15 s
 *   (`COMPANION_HEARTBEAT_MS`), so a client that hears nothing for a few
 *   heartbeats knows the connection is dead even when the socket looks open.
 * - A device unpairs itself with `DELETE /pair`: its token stops working at
 *   once, and the desktop's device list forgets it.
 * - Discovery: mDNS service `_rorbu._tcp`, TXT record `fp` = the first 16 hex
 *   characters of the fingerprint, `v` = `COMPANION_API_VERSION`.
 */

export const COMPANION_API_VERSION = 1

/** Every route lives under this prefix. */
export const COMPANION_PREFIX = '/rorbu/v1'

export const COMPANION_SERVICE_TYPE = 'rorbu'

/** Largest request body the desktop accepts, uploads included. */
export const COMPANION_MAX_BODY_BYTES = 32 * 1024 * 1024

/**
 * How often the desktop writes a `: ping` comment line on `GET /events`.
 * Nothing else is sent on a quiet stream; a client that has heard nothing for
 * three of these should drop the connection and resume.
 */
export const COMPANION_HEARTBEAT_MS = 15_000

/** The `retry:` the event stream opens with: how long to wait before reconnecting. */
export const COMPANION_SSE_RETRY_MS = 3000

/**
 * The header `POST /uploads` takes the file name in. Header values are
 * Latin-1, file names are not: the name goes in percent-encoded
 * (`encodeURIComponent`), and the desktop decodes it.
 */
export const COMPANION_FILENAME_HEADER = 'X-Filename'

/* ---------------------------------------------------------------- pairing */

/**
 * What the pairing QR code encodes, as JSON. `hosts` lists every LAN address
 * the desktop listens on, most likely first; the phone tries them in order.
 */
export interface PairingOffer {
  v: typeof COMPANION_API_VERSION
  /** The desktop's display name, e.g. the computer name. */
  name: string
  hosts: string[]
  port: number
  /** SHA-256 of the certificate (DER), lowercase hex without colons. */
  fp: string
  /** One-time pairing code. */
  code: string
  /** Epoch ms after which `code` is no longer accepted. */
  expires: number
}

/** What a device may do. A token carries one or more. */
export type CompanionScope = 'chat' | 'agent' | 'models'

export interface PairRequest {
  code: string
  /** Shown in the desktop's device list, e.g. "Sam's iPhone". */
  deviceName: string
  platform: 'ios' | 'android' | 'desktop' | 'other'
}

export interface PairResponse {
  deviceId: string
  /** Shown once; the desktop keeps only its hash. */
  token: string
  scopes: CompanionScope[]
  desktop: DesktopInfo
}

/** A paired device, as the desktop's settings list shows it. */
export interface PairedDevice {
  id: string
  name: string
  platform: PairRequest['platform']
  scopes: CompanionScope[]
  pairedAt: number
  lastSeenAt: number | null
  /** The address it last connected from. */
  lastAddress: string | null
}

/** The companion server as the desktop's own UI sees it. */
export interface CompanionState {
  enabled: boolean
  running: boolean
  port: number
  /** LAN addresses it listens on. */
  hosts: string[]
  /** Full certificate fingerprint, lowercase hex. */
  fingerprint: string | null
  devices: PairedDevice[]
  /** Devices with an open event stream right now. */
  connected: string[]
  error: string | null
}

/* ------------------------------------------------------------------ info */

export interface DesktopInfo {
  name: string
  appVersion: string
  apiVersion: typeof COMPANION_API_VERSION
  platform: string
}

/** `GET /info` — also the cheap call a phone uses to check a stored address. */
export interface InfoResponse extends DesktopInfo {
  engine: CompanionEngine
}

export interface CompanionEngine {
  status: 'idle' | 'starting' | 'ready' | 'generating' | 'error'
  modelId: string | null
  modelName: string | null
  contextLength: number
}

/* ----------------------------------------------------------------- chats */

export interface CompanionAttachment {
  id: string
  name: string
  kind: 'image' | 'text' | 'pdf'
  sizeBytes: number
}

export interface CompanionMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  reasoning?: string
  createdAt: number
  attachments?: CompanionAttachment[]
  modelId?: string
  error?: string
  finishReason?: string
}

export interface CompanionChatSummary {
  id: string
  title: string
  modelName: string | null
  updatedAt: number
  messageCount: number
  pinned: boolean
}

export interface CompanionChat extends CompanionChatSummary {
  /** Saved messages only: an answer still being written is in `streaming`, not here. */
  messages: CompanionMessage[]
  /**
   * `GET /chats/:id` while an answer is being written: the text as far as it
   * has got. `seq` is the last event this snapshot includes — a
   * `message.delta` or `message.reasoning` for `messageId` with a `seq` at or
   * below it is already in `content` (or `reasoning`) and must be skipped;
   * later ones are appended as usual, and `message.done` replaces the lot.
   * Absent when nothing is being written.
   */
  streaming?: {
    messageId: string
    content: string
    reasoning?: string
    seq: number
  }
}

/** `GET /chats` */
export interface ChatListResponse {
  chats: CompanionChatSummary[]
}

/** `POST /chats` — an empty chat; the first message names it. */
export interface CreateChatRequest {
  modelId?: string | null
}

/**
 * `POST /chats/:id/messages` — answers 202 at once with the ids; the answer
 * itself arrives on the event stream.
 */
export interface SendMessageRequest {
  text: string
  /** Ids from `POST /uploads`. */
  attachmentIds?: string[]
  modelId?: string | null
}

export interface SendMessageResponse {
  userMessageId: string
  assistantMessageId: string
}

/**
 * `POST /uploads` — raw bytes in the body, the type in `Content-Type`, the name
 * percent-encoded in `X-Filename` (`COMPANION_FILENAME_HEADER`).
 */
export interface UploadResponse {
  attachment: CompanionAttachment
}

/* ---------------------------------------------------------------- models */

export interface CompanionModel {
  id: string
  name: string
  sizeBytes: number
  quant: string | null
  contextLength: number
  vision: boolean
}

/** `GET /models` */
export interface ModelListResponse {
  models: CompanionModel[]
  loadedId: string | null
}

/** `POST /models/load` */
export interface LoadModelRequest {
  modelId: string
}

/* ----------------------------------------------------------------- agent */

/** What the code agent is doing, cut down to what a phone shows. */
export interface CompanionAgent {
  runId: string | null
  status: 'idle' | 'planning' | 'running' | 'waiting' | 'paused' | 'done' | 'error' | 'cancelled'
  task: string | null
  projectName: string | null
  /** Percent of the plan done, 0–100. */
  progress: number
  approval: CompanionApproval | null
}

export interface CompanionApproval {
  id: string
  kind: 'command' | 'write' | 'read'
  summary: string
  detail: string
}

/** `POST /agent/approval` */
export interface ApprovalRequest {
  id: string
  approve: boolean
}

/* ---------------------------------------------------------------- events */

/**
 * One event on `GET /events`. The SSE `id:` field is `seq`, the SSE `event:`
 * field is `type`, and `data:` is this whole object as JSON.
 */
export type CompanionEvent =
  | { seq: number; type: 'hello'; desktop: DesktopInfo; engine: CompanionEngine; agent: CompanionAgent }
  | { seq: number; type: 'engine'; engine: CompanionEngine }
  | { seq: number; type: 'chat.updated'; chat: CompanionChatSummary }
  | { seq: number; type: 'chat.deleted'; chatId: string }
  /**
   * A user turn was added, on this device, another one or the desktop
   * window — so every device shows it without reloading the chat. Sent
   * before the answer's `message.start`. An id the chat already has is a turn
   * edited on the desktop: it replaces that message, and every message after
   * it is gone (the desktop answers it again).
   */
  | { seq: number; type: 'message.user'; chatId: string; message: CompanionMessage }
  | { seq: number; type: 'message.start'; chatId: string; messageId: string }
  | { seq: number; type: 'message.reasoning'; chatId: string; messageId: string; delta: string }
  | { seq: number; type: 'message.delta'; chatId: string; messageId: string; delta: string }
  | { seq: number; type: 'message.done'; chatId: string; message: CompanionMessage }
  | { seq: number; type: 'message.error'; chatId: string; messageId: string; error: string }
  | { seq: number; type: 'agent'; agent: CompanionAgent }
  /**
   * The stream could not be resumed from `Last-Event-ID` (too old, or the
   * desktop restarted): reload chats and state, then carry on from here.
   */
  | { seq: number; type: 'reset' }

export type CompanionEventType = CompanionEvent['type']

/* ---------------------------------------------------------------- errors */

export type CompanionErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'bad_request'
  | 'too_large'
  | 'rate_limited'
  | 'pairing_expired'
  | 'busy'
  | 'no_model'
  | 'internal'

/** The body of every non-2xx answer. */
export interface CompanionError {
  error: {
    code: CompanionErrorCode
    message: string
  }
}

/**
 * The HTTP status each error code comes with — one table for both ends, so
 * the desktop cannot answer `no_model` with 409 on one route and 503 on
 * another, and a phone that gets a status without a readable body still
 * knows the code. `rate_limited` carries `Retry-After` in seconds.
 */
export const COMPANION_ERROR_STATUS: { readonly [K in CompanionErrorCode]: number } = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  busy: 409,
  no_model: 409,
  pairing_expired: 410,
  too_large: 413,
  rate_limited: 429,
  internal: 500
}

/** The code for a status that came without a readable body: the first one the table gives it. */
export function companionErrorCodeFor(status: number): CompanionErrorCode {
  const known = (Object.keys(COMPANION_ERROR_STATUS) as CompanionErrorCode[]).find((code) => COMPANION_ERROR_STATUS[code] === status)
  if (known) return known
  return status >= 500 ? 'internal' : 'bad_request'
}

/* ---------------------------------------------------------------- routes */

/**
 * Every route, its method, and what goes in and out — for a typed client on
 * the phone and a checked router on the desktop. `scope` is what the token
 * must carry: `none` needs no token at all (only pairing), `any` needs a valid
 * token of whatever scope.
 */
export interface CompanionRoutes {
  'POST /pair': { body: PairRequest; response: PairResponse; scope: 'none' }
  /** Unpairs the calling device: its own token, no other. */
  'DELETE /pair': { body: null; response: { ok: true }; scope: 'any' }
  'GET /info': { body: null; response: InfoResponse; scope: 'any' }
  'GET /chats': { body: null; response: ChatListResponse; scope: 'chat' }
  'POST /chats': { body: CreateChatRequest; response: CompanionChat; scope: 'chat' }
  'GET /chats/:id': { body: null; response: CompanionChat; scope: 'chat' }
  'DELETE /chats/:id': { body: null; response: { ok: true }; scope: 'chat' }
  'POST /chats/:id/messages': { body: SendMessageRequest; response: SendMessageResponse; scope: 'chat' }
  'POST /chats/:id/stop': { body: null; response: { ok: true }; scope: 'chat' }
  'POST /uploads': { body: ArrayBuffer; response: UploadResponse; scope: 'chat' }
  'GET /models': { body: null; response: ModelListResponse; scope: 'models' }
  'POST /models/load': { body: LoadModelRequest; response: { ok: true }; scope: 'models' }
  'GET /agent': { body: null; response: CompanionAgent; scope: 'agent' }
  'POST /agent/approval': { body: ApprovalRequest; response: { ok: true }; scope: 'agent' }
  'GET /events': { body: null; response: never; scope: 'any' }
}

export type CompanionRoute = keyof CompanionRoutes
