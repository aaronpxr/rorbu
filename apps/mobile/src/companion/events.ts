import { COMPANION_HEARTBEAT_MS, COMPANION_PREFIX, type CompanionEvent } from '@shared/companion'
import { DEFAULT_BACKOFF, backoffDelay, type BackoffOptions } from './backoff'
import { authHeaders, type Endpoint } from './client'
import { SseParser } from './sse'
import { isTransportError, type StreamResponse, type Transport } from './transport'

/**
 * The one live connection to the desktop: `GET /events`, resumed with
 * `Last-Event-ID` after every drop, with backoff between attempts.
 *
 * What it promises the rest of the app:
 * - every event is delivered at most once, in order (a replay after resuming
 *   may overlap what was already seen; those are dropped by `seq`),
 * - `reset` reaches `onReset` so the caller reloads chats and state,
 * - a revoked token or a changed certificate stops the loop for good instead
 *   of retrying forever — both need the user, not another attempt.
 */

export type StreamStatus =
  | { state: 'idle' }
  | { state: 'connecting'; attempt: number }
  | { state: 'open' }
  | { state: 'waiting'; attempt: number; retryInMs: number }
  | { state: 'stopped'; reason: 'unauthorized' | 'pin_mismatch' | 'closed' }

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

export interface EventStreamOptions {
  transport: Transport
  endpoint: () => Endpoint
  onEvent: (event: CompanionEvent) => void
  onReset: () => void
  onStatus?: (status: StreamStatus) => void
  backoff?: BackoffOptions
  /**
   * The longest silence tolerated before the connection counts as dead: three
   * of the contract's heartbeats (`COMPANION_HEARTBEAT_MS`).
   */
  idleTimeoutMs?: number
  timers?: Timers
}

const defaultTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
}

export const EVENT_TYPES: ReadonlySet<string> = new Set<CompanionEvent['type']>([
  'hello',
  'engine',
  'chat.updated',
  'chat.deleted',
  'message.start',
  'message.reasoning',
  'message.delta',
  'message.done',
  'message.error',
  'agent',
  'reset'
])

/** Parses one `data:` payload; null for anything that is not a well-formed event. */
export function parseEvent(data: string): CompanionEvent | null {
  try {
    const value = JSON.parse(data) as { seq?: unknown; type?: unknown }
    if (!value || typeof value.seq !== 'number' || typeof value.type !== 'string') return null
    // An event type this app does not know comes from a newer desktop. It is
    // skipped, not fatal: the contract version gates breaking changes.
    if (!EVENT_TYPES.has(value.type)) return null
    return value as CompanionEvent
  } catch {
    return null
  }
}

export class EventStream {
  private readonly opts: Required<Omit<EventStreamOptions, 'onStatus'>> & Pick<EventStreamOptions, 'onStatus'>
  private status: StreamStatus = { state: 'idle' }
  private attempt = 0
  private generation = 0
  private current: StreamResponse | null = null
  private timer: unknown = null
  private lastSeq: number | null = null
  private retryHintMs: number | null = null

  constructor(options: EventStreamOptions) {
    this.opts = {
      backoff: DEFAULT_BACKOFF,
      idleTimeoutMs: 3 * COMPANION_HEARTBEAT_MS,
      timers: defaultTimers,
      ...options
    }
  }

  get lastEventId(): string | null {
    return this.lastSeq === null ? null : String(this.lastSeq)
  }

  get state(): StreamStatus {
    return this.status
  }

  start(): void {
    if (this.status.state === 'connecting' || this.status.state === 'open') return
    this.attempt = 0
    this.connect()
  }

  /** Stops for good (unpairing, app teardown). */
  stop(): void {
    this.generation++
    this.clearTimer()
    this.current?.cancel()
    this.current = null
    this.setStatus({ state: 'stopped', reason: 'closed' })
  }

  /**
   * Reconnects now instead of waiting out the backoff: the app came back to
   * the foreground, or discovery found the desktop at a new address.
   */
  reconnectNow(): void {
    if (this.status.state === 'stopped' && this.status.reason !== 'closed') return
    this.generation++
    this.clearTimer()
    this.current?.cancel()
    this.current = null
    this.attempt = 0
    this.connect()
  }

  /** Forget the resume point, e.g. after unpairing and pairing again. */
  forgetPosition(): void {
    this.lastSeq = null
  }

  private setStatus(status: StreamStatus): void {
    this.status = status
    this.opts.onStatus?.(status)
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.opts.timers.clearTimeout(this.timer)
      this.timer = null
    }
  }

  private connect(): void {
    const gen = ++this.generation
    this.setStatus({ state: 'connecting', attempt: this.attempt })
    const endpoint = this.opts.endpoint()
    const parser = new SseParser(this.lastEventId)
    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
      'Cache-Control': 'no-cache',
      ...authHeaders(endpoint)
    }
    if (this.lastEventId !== null) headers['Last-Event-ID'] = this.lastEventId

    const onText = (text: string) => {
      if (gen !== this.generation) return
      for (const message of parser.push(text)) {
        const event = parseEvent(message.data)
        if (!event) continue
        // Data is flowing: the next drop starts the backoff from scratch.
        // Resetting on the 200 alone would let a desktop that accepts and then
        // closes at once pull the phone into a tight loop.
        this.attempt = 0
        this.deliver(event)
      }
      if (parser.retryMs !== null) this.retryHintMs = parser.retryMs
    }

    this.opts.transport
      .stream(
        {
          method: 'GET',
          url: endpoint.origin + COMPANION_PREFIX + '/events',
          pin: endpoint.fingerprint,
          headers,
          timeoutMs: this.opts.idleTimeoutMs
        },
        onText
      )
      .then(
        (res) => {
          if (gen !== this.generation) {
            res.cancel()
            return
          }
          if (res.status === 401 || res.status === 403) {
            res.cancel()
            this.generation++
            this.setStatus({ state: 'stopped', reason: 'unauthorized' })
            return
          }
          if (res.status !== 200) {
            res.cancel()
            this.scheduleReconnect(gen)
            return
          }
          this.current = res
          this.setStatus({ state: 'open' })
          res.done.then(
            () => this.scheduleReconnect(gen),
            (e: unknown) => this.onFailure(gen, e)
          )
        },
        (e: unknown) => this.onFailure(gen, e)
      )
  }

  private deliver(event: CompanionEvent): void {
    if (event.type === 'reset') {
      // The desktop could not resume us; whatever it numbers next is the new
      // baseline, even if it is lower than what we had (a restarted desktop).
      this.lastSeq = event.seq
      this.opts.onEvent(event)
      this.opts.onReset()
      return
    }
    if (event.type !== 'hello' && this.lastSeq !== null && event.seq <= this.lastSeq) return
    this.lastSeq = event.type === 'hello' && this.lastSeq !== null ? Math.max(this.lastSeq, event.seq) : event.seq
    this.opts.onEvent(event)
  }

  private onFailure(gen: number, e: unknown): void {
    if (gen !== this.generation) return
    if (isTransportError(e, 'pin_mismatch')) {
      this.generation++
      this.setStatus({ state: 'stopped', reason: 'pin_mismatch' })
      return
    }
    if (isTransportError(e, 'cancelled')) return
    this.scheduleReconnect(gen)
  }

  private scheduleReconnect(gen: number): void {
    if (gen !== this.generation) return
    this.current = null
    const attempt = ++this.attempt
    const delay = Math.max(this.retryHintMs ?? 0, backoffDelay(attempt, this.opts.backoff))
    this.setStatus({ state: 'waiting', attempt, retryInMs: delay })
    this.clearTimer()
    this.timer = this.opts.timers.setTimeout(() => {
      this.timer = null
      if (gen === this.generation) this.connect()
    }, delay)
  }
}
