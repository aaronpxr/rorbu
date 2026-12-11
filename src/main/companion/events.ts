import type { CompanionEvent } from '@shared/companion'

/** An event before it has a number. */
export type CompanionEventInput = CompanionEvent extends infer E ? (E extends CompanionEvent ? Omit<E, 'seq'> : never) : never

export interface EventLogOptions {
  maxEvents: number
  maxAgeMs: number
}

/**
 * Two thousand events or ten minutes, whichever is less: a phone that drops off
 * Wi-Fi for a moment mid-answer picks up the missing tokens; one that was gone
 * for longer reloads instead.
 */
export const DEFAULT_EVENT_LOG: EventLogOptions = { maxEvents: 2000, maxAgeMs: 10 * 60_000 }

/**
 * The numbered stream every device's `GET /events` reads, with the recent past
 * kept for `Last-Event-ID`.
 *
 * Numbers start from the clock (ms × 1000) rather than from 1, and again each
 * time the server starts: an id a phone kept from before a restart is then
 * always below the first one of this run and reads as "too old" — a reset —
 * instead of being mistaken for a position in a stream it never saw.
 */
export class EventLog {
  private buffer: { event: CompanionEvent; at: number }[] = []
  private seq: number
  private listeners = new Set<(e: CompanionEvent) => void>()

  constructor(
    private readonly opts: EventLogOptions = DEFAULT_EVENT_LOG,
    private readonly now: () => number = Date.now
  ) {
    this.seq = this.now() * 1000
  }

  /** The number of the newest event, or where numbering starts when there is none yet. */
  get lastSeq(): number {
    return this.seq
  }

  /** Forgets the past and starts numbering past both it and the clock. */
  restart(): void {
    this.buffer = []
    this.seq = Math.max(this.seq + 1, this.now() * 1000)
  }

  publish(input: CompanionEventInput): CompanionEvent {
    this.seq += 1
    const event = { ...input, seq: this.seq } as CompanionEvent
    this.buffer.push({ event, at: this.now() })
    this.prune()
    for (const listener of this.listeners) listener(event)
    return event
  }

  /**
   * What came after `lastId`, or null when that cannot be told: the id is
   * older than what is kept, or newer than anything sent (a stream from
   * before a restart, or garbage).
   */
  since(lastId: number): CompanionEvent[] | null {
    this.prune()
    if (!Number.isSafeInteger(lastId)) return null
    const oldestKnown = this.buffer.length ? this.buffer[0].event.seq - 1 : this.seq
    if (lastId < oldestKnown || lastId > this.seq) return null
    return this.buffer.filter((b) => b.event.seq > lastId).map((b) => b.event)
  }

  subscribe(listener: (e: CompanionEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private prune(): void {
    const cutoff = this.now() - this.opts.maxAgeMs
    let drop = Math.max(0, this.buffer.length - this.opts.maxEvents)
    while (drop < this.buffer.length && this.buffer[drop].at < cutoff) drop++
    if (drop) this.buffer.splice(0, drop)
  }
}

/** One event as Server-Sent Events text: `id` is the number, `event` the type. */
export function formatSse(event: CompanionEvent): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

/** `Last-Event-ID` as a number, or null when absent or not one. */
export function parseLastEventId(header: string | string[] | undefined): number | null {
  const raw = Array.isArray(header) ? header[0] : header
  if (raw === undefined || !/^\s*\d{1,16}\s*$/.test(raw)) return null
  return Number(raw.trim())
}
