import type { HttpRequest, HttpResponse, StreamResponse, Transport } from '../companion/transport'
import type { CompanionEvent } from '@shared/companion'
import type { Timers } from '../companion/events'

/** An event without its `seq`, per variant (a plain Omit would collapse the union). */
export type EventInput = CompanionEvent extends infer E ? (E extends CompanionEvent ? Omit<E, 'seq'> : never) : never

/** A transport whose answers the test scripts. */
export class FakeTransport implements Transport {
  requests: HttpRequest[] = []
  streams: { req: HttpRequest; onText: (t: string) => void; control: StreamControl }[] = []

  constructor(
    public onRequest: (req: HttpRequest) => HttpResponse | Promise<HttpResponse> = () => json(404, { error: { code: 'not_found', message: 'nope' } }),
    public onStream: (req: HttpRequest) => { status: number } | Promise<{ status: number }> = () => ({ status: 200 })
  ) {}

  async request(req: HttpRequest): Promise<HttpResponse> {
    this.requests.push(req)
    return this.onRequest(req)
  }

  async stream(req: HttpRequest, onText: (text: string) => void): Promise<StreamResponse> {
    this.requests.push(req)
    const head = await this.onStream(req)
    const control = new StreamControl()
    this.streams.push({ req, onText, control })
    return {
      status: head.status,
      headers: { 'content-type': 'text/event-stream' },
      done: control.done,
      cancel: () => control.cancel()
    }
  }

  /** The newest open stream. */
  get last() {
    return this.streams[this.streams.length - 1]
  }
}

export class StreamControl {
  cancelled = false
  private resolve!: () => void
  private reject!: (e: unknown) => void
  readonly done = new Promise<void>((res, rej) => {
    this.resolve = res
    this.reject = rej
  })
  end(): void {
    this.resolve()
  }
  fail(e: unknown): void {
    this.reject(e)
  }
  cancel(): void {
    this.cancelled = true
  }
}

export function json(status: number, body: unknown): HttpResponse {
  return { status, headers: { 'content-type': 'application/json' }, text: JSON.stringify(body) }
}

/** Timers the test advances by hand. */
export class FakeTimers implements Timers {
  now = 0
  private queue: { at: number; fn: () => void; id: number }[] = []
  private nextId = 1

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++
    this.queue.push({ at: this.now + ms, fn, id })
    return id
  }

  clearTimeout(handle: unknown): void {
    this.queue = this.queue.filter((t) => t.id !== handle)
  }

  get pending(): number[] {
    return this.queue.map((t) => t.at - this.now)
  }

  /** Runs every timer due within `ms`. */
  advance(ms: number): void {
    const until = this.now + ms
    for (;;) {
      this.queue.sort((a, b) => a.at - b.at)
      const next = this.queue[0]
      if (!next || next.at > until) break
      this.queue.shift()
      this.now = next.at
      next.fn()
    }
    this.now = until
  }
}

/** Lets pending promise callbacks run. */
export async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

export const FP = 'ab'.repeat(32)
