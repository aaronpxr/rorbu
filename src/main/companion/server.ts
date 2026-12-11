import { createServer, type Server } from 'node:https'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { EventEmitter } from 'node:events'
import type { Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, networkInterfaces } from 'node:os'
import { extname, join } from 'node:path'
import { app } from 'electron'
import {
  COMPANION_API_VERSION,
  COMPANION_ERROR_STATUS,
  COMPANION_FILENAME_HEADER,
  COMPANION_HEARTBEAT_MS,
  COMPANION_MAX_BODY_BYTES,
  COMPANION_PREFIX,
  COMPANION_SSE_RETRY_MS,
  type CompanionChat,
  type CompanionError,
  type CompanionEvent,
  type CompanionRoute,
  type CompanionRoutes,
  type CompanionState,
  type DesktopInfo,
  type PairedDevice,
  type PairingOffer,
  type PairRequest
} from '@shared/companion'
import type { AgentRun, Attachment, ChatMessage, Conversation, EngineState, StreamEvent } from '@shared/types'
import { paths } from '../paths'
import { settings } from '../store/settings'
import { isStoreId } from '../store/jsonStore'
import { chats, isOwnAttachment } from '../chat/store'
import { chatService } from '../chat/service'
import { ingest } from '../chat/attachments'
import { engine } from '../engine/manager'
import { models } from '../models/registry'
import { agent } from '../agent/loop'
import { friendlyMessage, statusOf } from '@core/errors'
import { loadOrCreateCertificate, type CompanionCertificate } from './cert'
import { isAllowedPeer, lanHosts, normaliseAddress } from './net'
import {
  bearerToken,
  codesMatch,
  DEFAULT_BUCKET,
  DEFAULT_THROTTLE,
  FailureThrottle,
  newPairingCode,
  RateLimiter,
  type BucketOptions,
  type ThrottleOptions
} from './auth'
import { ALL_SCOPES, DeviceStore } from './devices'
import { DEFAULT_EVENT_LOG, EventLog, formatSse, parseLastEventId, type CompanionEventInput, type EventLogOptions } from './events'
import {
  toChatSummary,
  toCompanionAgent,
  toCompanionAttachment,
  toCompanionChat,
  toCompanionEngine,
  toCompanionMessage,
  toCompanionModel
} from './mapping'
import { advertise, type Advertisement } from './mdns'

/**
 * The companion API (checkup 7.4, step M1): what a paired phone talks to.
 *
 * HTTPS with a self-signed certificate the phone pins, a bearer token per
 * device, and only peers on the local network (or Tailscale). The contract is
 * `shared/companion.ts`; this is the desktop end of it. Answers are generated
 * here, by the same `chatService` the window uses — a reply started on the
 * phone streams into the desktop window too, and keeps going when the phone
 * loses its connection.
 */

type ErrorCode = CompanionError['error']['code']

/** An answer in the contract's error shape; the status comes from the contract's table. */
class CompanionHttpError extends Error {
  readonly status: number
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly retryAfterMs = 0
  ) {
    super(message)
    this.status = COMPANION_ERROR_STATUS[code]
  }
}

const PAIRING_TTL_MS = 5 * 60_000
/** Wrong codes one offer survives before it is withdrawn. */
const MAX_CODE_FAILURES = 10
const JSON_BODY_BYTES = 1024 * 1024
const MAX_MESSAGE_CHARS = 200_000
const MAX_ATTACHMENTS = 20
/** Uploads not sent with a message within this long are thrown away. */
const UPLOAD_TTL_MS = 30 * 60_000
const MAX_PENDING_UPLOADS = 50
/** A stream this far behind belongs to a phone that is not reading; it can resume. */
const MAX_STREAM_BACKLOG = 4 * 1024 * 1024
/** How long an oversized body is read and thrown away so its 413 arrives in one piece. */
const DRAIN_MS = 10_000

const SENT = Symbol('sent')

/**
 * What each route's token has to carry. Typed against the contract, so a route
 * added there and forgotten here does not compile.
 */
const ROUTE_SCOPES: { [K in CompanionRoute]: CompanionRoutes[K]['scope'] } = {
  'POST /pair': 'none',
  'DELETE /pair': 'any',
  'GET /info': 'any',
  'GET /chats': 'chat',
  'POST /chats': 'chat',
  'GET /chats/:id': 'chat',
  'DELETE /chats/:id': 'chat',
  'POST /chats/:id/messages': 'chat',
  'POST /chats/:id/stop': 'chat',
  'POST /uploads': 'chat',
  'GET /models': 'models',
  'POST /models/load': 'models',
  'GET /agent': 'agent',
  'POST /agent/approval': 'agent',
  'GET /events': 'any'
}

const STATUS: Partial<Record<CompanionRoute, number>> = {
  'POST /chats': 201,
  'POST /uploads': 201,
  'POST /chats/:id/messages': 202
}

const PATTERNS = (Object.keys(ROUTE_SCOPES) as CompanionRoute[]).map((route) => {
  const [method, path] = route.split(' ')
  const names: string[] = []
  const source = path.replace(/:([a-z]+)/g, (_m, name: string) => {
    names.push(name)
    return '([^/]+)'
  })
  return { route, method, re: new RegExp(`^${source}$`), names }
})

export function matchRoute(method: string, path: string): { route: CompanionRoute; params: Record<string, string> } | null {
  for (const p of PATTERNS) {
    if (p.method !== method) continue
    const m = p.re.exec(path)
    if (!m) continue
    const params: Record<string, string> = {}
    p.names.forEach((name, i) => {
      try {
        params[name] = decodeURIComponent(m[i + 1])
      } catch {
        params[name] = m[i + 1]
      }
    })
    return { route: p.route, params }
  }
  return null
}

interface Context {
  req: IncomingMessage
  res: ServerResponse
  params: Record<string, string>
  device: PairedDevice | null
  address: string
  now: number
}

type Handlers = {
  [K in CompanionRoute]: (
    ctx: Context
  ) => Promise<CompanionRoutes[K]['response'] | typeof SENT> | CompanionRoutes[K]['response'] | typeof SENT
}

/* ------------------------------------------------------------- helpers */

const bad = (message: string): CompanionHttpError => new CompanionHttpError('bad_request', message)
const notFound = (message: string): CompanionHttpError => new CompanionHttpError('not_found', message)
const tooLarge = (): CompanionHttpError =>
  new CompanionHttpError('too_large', `That is more than ${Math.round(COMPANION_MAX_BODY_BYTES / (1024 * 1024))} MB.`)

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(data)
}

/**
 * The request body, at most `limit` bytes. A declared length over the limit is
 * refused before a byte is read; a body that only turns out too long is read
 * on and thrown away for a moment, so the client gets to read its 413 instead
 * of a reset connection in the middle of its upload.
 */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > limit) {
      reject(tooLarge())
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    let over = false
    let drainTimer: NodeJS.Timeout | null = null
    req.on('data', (chunk: Buffer) => {
      if (over) return
      size += chunk.length
      if (size <= limit) {
        chunks.push(chunk)
        return
      }
      over = true
      chunks.length = 0
      drainTimer = setTimeout(() => reject(tooLarge()), DRAIN_MS)
    })
    req.on('end', () => {
      if (drainTimer) clearTimeout(drainTimer)
      if (over) reject(tooLarge())
      else resolve(Buffer.concat(chunks))
    })
    req.on('error', (err) => {
      if (drainTimer) clearTimeout(drainTimer)
      reject(err)
    })
  })
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req, JSON_BODY_BYTES)
  if (!raw.length) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch {
    throw bad('The request body is not valid JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw bad('The request body must be a JSON object.')
  return parsed as Record<string, unknown>
}

function optionalString(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw bad(`${field} must be a string.`)
  if (value.length > max) throw bad(`${field} is too long.`)
  return value
}

function requiredString(value: unknown, field: string, max: number): string {
  const s = optionalString(value, field, max)
  if (s === undefined) throw bad(`${field} is missing.`)
  return s
}

const PLATFORMS: PairRequest['platform'][] = ['ios', 'android', 'desktop', 'other']

/** A name for the device list: printable, short, never empty. */
function deviceName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
  return cleaned || 'Unnamed device'
}

const EXT_FOR_TYPE: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/bmp': '.bmp',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/json': '.json'
}

/**
 * The file name an upload is stored and shown under. `X-Filename` may be
 * percent-encoded (headers are Latin-1, names are not); whatever it says, only
 * a bare name survives — no directories, no leading dots, nothing Windows
 * refuses — with an extension from `Content-Type` when it has none.
 */
export function uploadName(header: string | string[] | undefined, contentType: string | undefined): string {
  let raw = Array.isArray(header) ? (header[0] ?? '') : (header ?? '')
  try {
    raw = decodeURIComponent(raw)
  } catch {
    /* not encoded after all */
  }
  let name = (raw.split(/[/\\]/).pop() ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f:*?"<>|]/g, '')
    .replace(/^[.\s]+/, '')
    .trim()
  if (name.length > 120) {
    const ext = extname(name).slice(0, 12)
    name = name.slice(0, 120 - ext.length) + ext
  }
  if (!name) name = 'upload'
  if (!extname(name)) {
    const type = (contentType ?? '').split(';')[0].trim().toLowerCase()
    name += EXT_FOR_TYPE[type] ?? ''
  }
  return name
}

function desktopName(): string {
  return hostname().replace(/\.local$/i, '') || 'Rorbu'
}

/* -------------------------------------------------------------- server */

export interface CompanionOptions {
  /** Where the certificate and the device list live; `userData/companion` by default. */
  dir?: string
  now?: () => number
  throttle?: ThrottleOptions
  bucket?: BucketOptions
  events?: EventLogOptions
  /** Announce over mDNS while running. Off in the self-test, which has no network. */
  advertise?: boolean
  heartbeatMs?: number
}

export class CompanionServer extends EventEmitter {
  private server: Server | null = null
  private port = 0
  private cert: CompanionCertificate | null = null
  private store: DeviceStore | null = null
  private offer: { code: string; expires: number; failures: number } | null = null
  private streams = new Map<string, ServerResponse>()
  private uploads = new Map<string, { attachment: Attachment; deviceId: string; at: number }>()
  private readonly log: EventLog
  private readonly throttle: FailureThrottle
  private readonly limiter: RateLimiter
  private readonly now: () => number
  private detach: (() => void)[] = []
  private timers: NodeJS.Timeout[] = []
  private ad: Advertisement | null = null
  private error: string | null = null
  private queue: Promise<unknown> = Promise.resolve()
  /** The settings the last reconcile acted on, so an unrelated settings change does not retry a failed start. */
  private applied: { enabled: boolean; port: number } | null = null
  private lastEngine = ''
  private lastAgent = ''

  constructor(private readonly opts: CompanionOptions = {}) {
    super()
    this.now = opts.now ?? Date.now
    this.log = new EventLog(opts.events ?? DEFAULT_EVENT_LOG, this.now)
    this.throttle = new FailureThrottle(opts.throttle ?? DEFAULT_THROTTLE)
    this.limiter = new RateLimiter(opts.bucket ?? DEFAULT_BUCKET)
  }

  private get dir(): string {
    return this.opts.dir ?? join(paths.userData, 'companion')
  }

  private get devices(): DeviceStore {
    this.store ??= new DeviceStore(this.dir)
    return this.store
  }

  get running(): boolean {
    return this.server !== null
  }

  state(): CompanionState {
    const cfg = settings.get().companion
    return {
      enabled: cfg.enabled,
      running: this.server !== null,
      port: this.server ? this.port : cfg.port,
      hosts: this.server ? lanHosts(networkInterfaces()) : [],
      fingerprint: this.cert?.fingerprint ?? null,
      devices: this.devices.list(),
      connected: [...this.streams.keys()],
      error: this.error
    }
  }

  private changed(): void {
    this.emit('changed', this.state())
  }

  /**
   * Brings the server in line with `settings.companion`. `force` retries even
   * when the settings have not changed since the last attempt — the switch
   * in the settings, and the launch; a temperature nudge only reaches here
   * without it.
   */
  sync(force = false): Promise<CompanionState> {
    const run = this.queue.then(() => this.reconcile(force))
    this.queue = run.catch(() => undefined)
    return run
  }

  private async reconcile(force: boolean): Promise<CompanionState> {
    const cfg = settings.get().companion
    const wanted = { enabled: Boolean(cfg.enabled), port: cfg.port }
    if (!force && this.applied && this.applied.enabled === wanted.enabled && this.applied.port === wanted.port) {
      return this.state()
    }
    this.applied = wanted
    if (!wanted.enabled) {
      if (this.server) await this.stop()
      this.error = null
      this.changed()
      return this.state()
    }
    if (this.server && this.port === wanted.port) return this.state()
    try {
      await this.start(wanted.port)
    } catch {
      /* recorded in `error`, which the settings show */
    }
    return this.state()
  }

  async start(port: number): Promise<CompanionState> {
    await this.stop()
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      this.error = `${port} is not a port. Pick one between 1024 and 65535.`
      this.changed()
      throw new Error(this.error)
    }
    try {
      this.cert = loadOrCreateCertificate(this.dir)
    } catch (err) {
      this.error = `Could not create the companion certificate: ${(err as Error).message}`
      this.changed()
      throw new Error(this.error, { cause: err })
    }

    const server = createServer({ key: this.cert.key, cert: this.cert.cert, minVersion: 'TLSv1.2' }, (req, res) => {
      void this.handle(req, res)
    })
    // Before the TLS handshake: an address outside the local network gets
    // nothing at all, not even the certificate.
    server.on('connection', (socket: Socket) => {
      if (!isAllowedPeer(socket.remoteAddress)) socket.destroy()
    })
    server.on('tlsClientError', () => undefined)

    try {
      await this.listen(server, port)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      this.error =
        code === 'EADDRINUSE'
          ? `Port ${port} is already in use — pick another one for the companion app.`
          : code === 'EACCES'
            ? `Rorbu may not listen on port ${port}. Pick one above 1024.`
            : (err as Error).message
      this.changed()
      throw new Error(this.error, { cause: err })
    }

    const address = server.address()
    this.port = typeof address === 'object' && address ? address.port : port
    this.server = server
    this.error = null
    this.log.restart()
    this.attach()

    const heartbeat = setInterval(() => {
      for (const res of this.streams.values()) res.write(': ping\n\n')
    }, this.opts.heartbeatMs ?? COMPANION_HEARTBEAT_MS)
    const sweep = setInterval(() => this.sweepUploads(), 60_000)
    heartbeat.unref()
    sweep.unref()
    this.timers = [heartbeat, sweep]

    if (this.opts.advertise !== false) {
      try {
        this.ad = await advertise(`Rorbu (${desktopName()})`, this.port, this.cert.fingerprint)
      } catch (err) {
        console.warn('[companion] could not announce over mDNS:', (err as Error).message)
      }
    }

    console.log(`[companion] listening on port ${this.port}`)
    this.changed()
    return this.state()
  }

  /** Every interface, IPv6 and IPv4 alike; falls back to IPv4 where IPv6 is switched off. */
  private listen(server: Server, port: number): Promise<void> {
    const attempt = (host: string): Promise<void> =>
      new Promise((resolve, reject) => {
        const onError = (err: Error): void => reject(err)
        server.once('error', onError)
        server.listen(port, host, () => {
          server.off('error', onError)
          resolve()
        })
      })
    return attempt('::').catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'EAFNOSUPPORT' && err.code !== 'EADDRNOTAVAIL') throw err
      return attempt('0.0.0.0')
    })
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    for (const d of this.detach) d()
    this.detach = []
    for (const t of this.timers) clearInterval(t)
    this.timers = []
    this.offer = null
    const ad = this.ad
    this.ad = null
    if (server) {
      for (const res of this.streams.values()) res.end()
      this.streams.clear()
      // close() waits for open connections, and an event stream never ends on its own.
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      console.log('[companion] stopped')
    }
    await ad?.stop().catch(() => undefined)
    for (const id of [...this.uploads.keys()]) this.dropUpload(id)
    this.store?.flush()
    if (server) this.changed()
  }

  /* ------------------------------------------------------------ pairing */

  /** A fresh one-time code for the QR code; any earlier one stops working. */
  createOffer(): PairingOffer {
    if (!this.server || !this.cert) throw new Error('Turn the companion app on first.')
    const code = newPairingCode()
    const expires = this.now() + PAIRING_TTL_MS
    this.offer = { code, expires, failures: 0 }
    return {
      v: COMPANION_API_VERSION,
      name: desktopName(),
      hosts: lanHosts(networkInterfaces()),
      port: this.port,
      fp: this.cert.fingerprint,
      code,
      expires
    }
  }

  /** The QR code was closed: its code is no longer good for anything. */
  cancelOffer(): void {
    this.offer = null
  }

  /** Forgets a device: its token stops working at once and its event stream closes. */
  revoke(deviceId: string): CompanionState {
    const removed = this.devices.remove(deviceId)
    this.streams.get(deviceId)?.end()
    this.streams.delete(deviceId)
    this.limiter.forget(deviceId)
    for (const [id, u] of this.uploads) if (u.deviceId === deviceId) this.dropUpload(id)
    if (removed) this.devices.flush()
    this.changed()
    return this.state()
  }

  /* ------------------------------------------------------------- events */

  private publish(input: CompanionEventInput): void {
    this.log.publish(input)
  }

  /** Hooks the event stream to the services; undone by `stop`. */
  private attach(): void {
    this.lastEngine = JSON.stringify(toCompanionEngine(engine.state))
    this.lastAgent = JSON.stringify(toCompanionAgent(agent.state))

    const onStream = (chatId: string, e: StreamEvent): void => this.onStream(chatId, e)
    // Typed on the desktop or on any phone, every device sees the question
    // without reloading the chat.
    const onUser = (chatId: string, m: ChatMessage): void => {
      const message = toCompanionMessage(m)
      if (message) this.publish({ type: 'message.user', chatId, message })
    }
    // An archived chat leaves the phone's list the way a deleted one does.
    const onSaved = (c: Conversation): void =>
      c.archived ? this.publish({ type: 'chat.deleted', chatId: c.id }) : this.publish({ type: 'chat.updated', chat: toChatSummary(c) })
    const onRemoved = (id: string): void => this.publish({ type: 'chat.deleted', chatId: id })
    // The engine publishes on every token (context used, speed); the phone
    // only hears when what it shows changes.
    const onEngine = (s: EngineState): void => {
      const mapped = toCompanionEngine(s)
      const key = JSON.stringify(mapped)
      if (key === this.lastEngine) return
      this.lastEngine = key
      this.publish({ type: 'engine', engine: mapped })
    }
    const onAgent = (run: AgentRun | null): void => {
      const mapped = toCompanionAgent(run)
      const key = JSON.stringify(mapped)
      if (key === this.lastAgent) return
      this.lastAgent = key
      this.publish({ type: 'agent', agent: mapped })
    }

    chatService.on('stream', onStream)
    chatService.on('user', onUser)
    chats.on('saved', onSaved)
    chats.on('removed', onRemoved)
    engine.on('changed', onEngine)
    agent.on('changed', onAgent)
    this.detach = [
      () => chatService.off('stream', onStream),
      () => chatService.off('user', onUser),
      () => chats.off('saved', onSaved),
      () => chats.off('removed', onRemoved),
      () => engine.off('changed', onEngine),
      () => agent.off('changed', onAgent)
    ]
  }

  private onStream(chatId: string, e: StreamEvent): void {
    if (e.type === 'start') this.publish({ type: 'message.start', chatId, messageId: e.messageId })
    else if (e.type === 'reasoning') this.publish({ type: 'message.reasoning', chatId, messageId: e.messageId, delta: e.delta })
    else if (e.type === 'delta') this.publish({ type: 'message.delta', chatId, messageId: e.messageId, delta: e.delta })
    else if (e.type === 'error') this.publish({ type: 'message.error', chatId, messageId: e.messageId, error: e.error })
    else if (e.type === 'done') {
      // Saved by now, when there was anything to save; a stop before the
      // first token saves nothing, and the phone still needs to hear it ended.
      const saved = chats.get(chatId)?.messages.find((m) => m.id === e.messageId)
      const message = (saved && toCompanionMessage(saved)) ?? {
        id: e.messageId,
        role: 'assistant' as const,
        content: e.content,
        createdAt: this.now()
      }
      this.publish({ type: 'message.done', chatId, message })
    }
  }

  private hello(): CompanionEvent {
    return {
      seq: this.log.lastSeq,
      type: 'hello',
      desktop: this.desktop(),
      engine: toCompanionEngine(engine.state),
      agent: toCompanionAgent(agent.state)
    }
  }

  private desktop(): DesktopInfo {
    return { name: desktopName(), appVersion: app.getVersion(), apiVersion: COMPANION_API_VERSION, platform: process.platform }
  }

  /* ------------------------------------------------------------ requests */

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const now = this.now()
    const address = normaliseAddress(req.socket.remoteAddress)
    try {
      // The connection filter already did this; a second lock costs nothing.
      if (!isAllowedPeer(address)) {
        req.socket.destroy()
        return
      }
      const url = new URL(req.url ?? '/', 'https://companion.invalid')
      if (!url.pathname.startsWith(`${COMPANION_PREFIX}/`)) throw notFound('There is nothing here.')
      const match = matchRoute(req.method ?? 'GET', url.pathname.slice(COMPANION_PREFIX.length))
      if (!match) throw notFound('There is nothing here.')

      const scope = ROUTE_SCOPES[match.route]
      let device: PairedDevice | null = null
      if (scope !== 'none') {
        device = this.authenticate(req, address, now)
        if (scope !== 'any' && !device.scopes.includes(scope)) {
          throw new CompanionHttpError('forbidden', `This device may not use ${scope}.`)
        }
        const wait = this.limiter.take(device.id, now)
        if (wait) throw new CompanionHttpError('rate_limited', 'Too many requests. Slow down a little.', wait)
        this.devices.seen(device.id, address, now)
      }

      const handler = this.handlers[match.route] as (ctx: Context) => unknown
      const result = await handler({ req, res, params: match.params, device, address, now })
      if (result === SENT) return
      sendJson(res, STATUS[match.route] ?? 200, result)
    } catch (err) {
      this.fail(req, res, err)
    }
  }

  private authenticate(req: IncomingMessage, address: string, now: number): PairedDevice {
    const wait = this.throttle.waitFor(address, now)
    if (wait) throw new CompanionHttpError('rate_limited', 'Too many failed attempts. Wait a moment.', wait)
    const token = bearerToken(req.headers.authorization)
    const device = token ? this.devices.byToken(token) : null
    if (!device) {
      this.throttle.fail(address, now)
      throw new CompanionHttpError('unauthorized', 'This device is not paired, or was removed on the desktop. Pair it again.')
    }
    return device
  }

  private fail(req: IncomingMessage, res: ServerResponse, err: unknown): void {
    if (res.headersSent) {
      res.destroy()
      return
    }
    let e: CompanionHttpError
    if (err instanceof CompanionHttpError) e = err
    else {
      const status = statusOf(err)
      const code = (err as { code?: unknown } | null)?.code
      const mapped: ErrorCode =
        code === 'no_model' ? 'no_model' : status === 409 ? 'busy' : status === 404 ? 'not_found' : status === 400 ? 'bad_request' : 'internal'
      if (mapped === 'internal') console.error('[companion]', req.method, req.url, (err as Error)?.message ?? err)
      // The status from the table, not the one the error came with: the
      // engine's "no model" is a 503 inside the app and a 409 in the contract.
      e = new CompanionHttpError(mapped, friendlyMessage(err))
    }
    if (e.retryAfterMs) res.setHeader('Retry-After', String(Math.max(1, Math.ceil(e.retryAfterMs / 1000))))
    // An unread body would otherwise be taken for the next request on this connection.
    if (!req.complete) res.setHeader('Connection', 'close')
    const body: CompanionError = { error: { code: e.code, message: e.message } }
    sendJson(res, e.status, body)
  }

  private chatOr404(id: string): Conversation {
    const conv = isStoreId(id) ? chats.get(id) : null
    if (!conv) throw notFound('That chat does not exist (any more).')
    return conv
  }

  private readonly handlers: Handlers = {
    'POST /pair': async ({ req, address, now }) => {
      const wait = this.throttle.waitFor(address, now)
      if (wait) throw new CompanionHttpError('rate_limited', 'Too many failed attempts. Wait a moment.', wait)
      const body = await readJson(req)
      const code = requiredString(body.code, 'code', 64)
      const name = deviceName(requiredString(body.deviceName, 'deviceName', 200))
      const platform = PLATFORMS.includes(body.platform as PairRequest['platform']) ? (body.platform as PairRequest['platform']) : 'other'

      const offer = this.offer
      if (!offer || now > offer.expires) {
        this.offer = null
        this.throttle.fail(address, now)
        throw new CompanionHttpError('pairing_expired', 'That pairing code has expired or was already used. Show a new one on the desktop.')
      }
      if (!codesMatch(code, offer.code)) {
        this.throttle.fail(address, now)
        if (++offer.failures >= MAX_CODE_FAILURES) this.offer = null
        throw new CompanionHttpError('unauthorized', 'That pairing code is not the one on the desktop.')
      }
      this.offer = null
      this.throttle.succeed(address)
      const { device, token } = this.devices.add({ name, platform }, now, ALL_SCOPES)
      this.devices.seen(device.id, address, now)
      this.devices.flush()
      console.log(`[companion] paired ${device.name} (${device.platform}) from ${address}`)
      this.changed()
      return { deviceId: device.id, token, scopes: device.scopes, desktop: this.desktop() }
    },

    'DELETE /pair': ({ device }) => {
      // The phone's "Disconnect": it could only forget the desktop on its
      // side, and stayed listed — with a working token — until someone removed
      // it here as well.
      this.revoke(device!.id)
      console.log(`[companion] ${device!.name} unpaired itself`)
      return { ok: true as const }
    },

    'GET /info': () => ({ ...this.desktop(), engine: toCompanionEngine(engine.state) }),

    'GET /chats': () => ({ chats: chats.list(false).map(toChatSummary) }),

    'POST /chats': async ({ req }) => {
      const body = await readJson(req)
      const modelId = optionalString(body.modelId, 'modelId', 500)
      const conv = chats.create({
        modelId: modelId ?? engine.state.modelId ?? settings.get().lastModelId,
        modelName: engine.state.modelName
      })
      // The desktop's sidebar follows `changed`, as it does for its own chats.
      chatService.emit('changed', conv.id)
      return toCompanionChat(conv)
    },

    'GET /chats/:id': ({ params }) => {
      const conv = this.chatOr404(params.id)
      const chat: CompanionChat = toCompanionChat(conv)
      // Read in the same tick as the event number: the text is exactly what
      // the events up to `seq` carried (see `CompanionChat.streaming`).
      const live = chatService.streaming(conv.id)
      if (live && !conv.messages.some((m) => m.id === live.messageId)) {
        chat.streaming = {
          messageId: live.messageId,
          content: live.content,
          ...(live.reasoning ? { reasoning: live.reasoning } : {}),
          seq: this.log.lastSeq
        }
      }
      return chat
    },

    'DELETE /chats/:id': ({ params }) => {
      const conv = this.chatOr404(params.id)
      chatService.stop(conv.id)
      chats.remove(conv.id)
      chatService.emit('changed', conv.id)
      return { ok: true as const }
    },

    'POST /chats/:id/messages': async ({ req, params, device, now }) => {
      const conv = this.chatOr404(params.id)
      const body = await readJson(req)
      const text = requiredString(body.text, 'text', MAX_MESSAGE_CHARS)
      const modelId = optionalString(body.modelId, 'modelId', 500)
      const ids = body.attachmentIds ?? []
      if (!Array.isArray(ids) || ids.length > MAX_ATTACHMENTS || ids.some((x) => typeof x !== 'string')) {
        throw bad(`attachmentIds must be a list of at most ${MAX_ATTACHMENTS} upload ids.`)
      }
      const attachments: Attachment[] = []
      for (const id of ids as string[]) {
        const upload = this.uploads.get(id)
        if (!upload || upload.deviceId !== device!.id || now - upload.at > UPLOAD_TTL_MS) {
          throw bad('An attachment is no longer there. Upload it again.')
        }
        attachments.push(upload.attachment)
      }
      if (!text.trim() && !attachments.length) throw bad('There is nothing to send.')
      if (chatService.isRunning(conv.id)) {
        throw new CompanionHttpError('busy', 'This chat is still answering. Stop it or wait for it to finish.')
      }
      if (!modelId && !engine.state.modelId && !settings.get().lastModelId && !models.list().length) {
        throw new CompanionHttpError('no_model', 'No model is installed on the desktop yet.')
      }
      for (const id of ids as string[]) this.uploads.delete(id)

      const userMessageId = randomUUID()
      const assistantMessageId = randomUUID()
      // Answered at once; the reply comes over the event stream, and keeps
      // being written on the desktop whatever happens to this connection.
      void chatService
        .send({ conversationId: conv.id, text, attachments, modelId, userMessageId, assistantMessageId })
        .catch((err: Error) => console.warn('[companion] send failed:', err.message))
      return { userMessageId, assistantMessageId }
    },

    'POST /chats/:id/stop': ({ params }) => {
      const conv = this.chatOr404(params.id)
      chatService.stop(conv.id)
      return { ok: true as const }
    },

    'POST /uploads': async ({ req, device, now }) => {
      const mine = [...this.uploads.values()].filter((u) => u.deviceId === device!.id).length
      if (mine >= MAX_PENDING_UPLOADS) throw new CompanionHttpError('rate_limited', 'Too many uploads waiting to be sent.')
      const name = uploadName(req.headers[COMPANION_FILENAME_HEADER.toLowerCase()], req.headers['content-type'])
      const bytes = await readBody(req, COMPANION_MAX_BODY_BYTES)
      if (!bytes.length) throw bad('The upload is empty.')

      // Through `ingest`, as a file dropped on the desktop's composer goes:
      // the same limits, the same text extraction, the same copy in the
      // attachments folder. It reads a file, so the bytes become one first,
      // under the name they arrived with.
      const stage = join(this.dir, 'uploads', randomUUID())
      const staged = join(stage, name)
      try {
        mkdirSync(stage, { recursive: true })
        writeFileSync(staged, bytes)
        let attachment: Attachment
        try {
          attachment = await ingest(staged)
        } catch (err) {
          throw bad((err as Error).message)
        }
        // Too large for `ingest` to copy (a long PDF): the staged file itself
        // becomes the copy, rather than a path that is about to be deleted.
        if (attachment.path === staged) {
          const target = join(paths.attachments, `${attachment.id}${extname(name).toLowerCase()}`)
          renameSync(staged, target)
          attachment = { ...attachment, path: target }
        }
        this.uploads.set(attachment.id, { attachment, deviceId: device!.id, at: now })
        return { attachment: toCompanionAttachment(attachment) }
      } finally {
        rmSync(stage, { recursive: true, force: true })
      }
    },

    'GET /models': () => ({ models: models.list().map(toCompanionModel), loadedId: engine.state.modelId }),

    'POST /models/load': async ({ req }) => {
      const body = await readJson(req)
      const modelId = requiredString(body.modelId, 'modelId', 500)
      if (!models.get(modelId)) throw notFound('That model is not installed on the desktop.')
      if (engine.state.status === 'generating' && engine.state.modelId !== modelId) {
        throw new CompanionHttpError('busy', `${engine.state.modelName ?? 'The loaded model'} is still answering.`)
      }
      // Loading takes a while; how it goes arrives as `engine` events.
      void engine.load(modelId).catch((err: Error) => console.warn('[companion] load failed:', err.message))
      return { ok: true as const }
    },

    'GET /agent': () => toCompanionAgent(agent.state),

    'POST /agent/approval': async ({ req }) => {
      const body = await readJson(req)
      const id = requiredString(body.id, 'id', 200)
      if (typeof body.approve !== 'boolean') throw bad('approve must be true or false.')
      const pending = agent.state?.approval
      if (!pending || pending.id !== id) throw notFound('That approval is no longer waiting — it was answered or the run ended.')
      agent.answerApproval(body.approve)
      return { ok: true as const }
    },

    'GET /events': ({ req, res, device }) => {
      const header = req.headers['last-event-id']
      let backlog: CompanionEvent[] | null = []
      if (header !== undefined) {
        const lastId = parseLastEventId(header)
        backlog = lastId === null ? null : this.log.since(lastId)
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      })
      res.write(`retry: ${COMPANION_SSE_RETRY_MS}\n\n`)

      const send = (e: CompanionEvent): void => {
        // A phone that stopped reading would have the whole stream pile up
        // here; cut it off, and it resumes from its last id when it is back.
        if (res.writableLength > MAX_STREAM_BACKLOG) {
          res.destroy()
          return
        }
        res.write(formatSse(e))
      }

      if (backlog === null) {
        send({ seq: this.log.lastSeq, type: 'reset' })
        send(this.hello())
      } else if (header === undefined) {
        send(this.hello())
      } else {
        for (const e of backlog) send(e)
      }

      // One stream per device: a phone that reconnects before the old
      // connection timed out replaces it.
      const id = device!.id
      this.streams.get(id)?.end()
      this.streams.set(id, res)
      const unsubscribe = this.log.subscribe(send)
      res.on('close', () => {
        unsubscribe()
        if (this.streams.get(id) === res) {
          this.streams.delete(id)
          this.changed()
        }
      })
      this.changed()
      return SENT
    }
  }

  /* ------------------------------------------------------------- uploads */

  private dropUpload(id: string): void {
    const upload = this.uploads.get(id)
    this.uploads.delete(id)
    const path = upload?.attachment.path
    if (path && isOwnAttachment(path)) rmSync(path, { force: true })
  }

  private sweepUploads(): void {
    const cutoff = this.now() - UPLOAD_TTL_MS
    for (const [id, u] of this.uploads) if (u.at < cutoff) this.dropUpload(id)
  }
}

export const companion = new CompanionServer()
