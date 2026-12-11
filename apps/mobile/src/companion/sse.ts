/**
 * A Server-Sent Events parser that is fed text as it arrives, following the
 * WHATWG event-stream rules: lines end in CR, LF or CRLF (and a CRLF may be
 * split across two chunks), `data:` lines join with "\n", a blank line
 * dispatches, `:` lines are comments (heartbeats), unknown fields are ignored.
 */

export interface SseMessage {
  /** The `id:` of this message, or the last one seen before it. */
  id: string | null
  event: string
  data: string
}

export class SseParser {
  private buffer = ''
  private sawCr = false
  private data: string[] = []
  private event = ''
  private hasData = false
  /** Persists across messages, as the spec's "last event ID buffer" does. */
  lastEventId: string | null = null
  /** A `retry:` the server asked for, in milliseconds. */
  retryMs: number | null = null

  constructor(lastEventId: string | null = null) {
    this.lastEventId = lastEventId
  }

  push(text: string): SseMessage[] {
    const out: SseMessage[] = []
    let start = 0
    let i = 0
    // A CR at the end of the previous chunk already ended its line; an LF
    // right at the start of this one belongs to it and must not end another.
    if (this.sawCr && text.startsWith('\n')) {
      start = i = 1
    }
    this.sawCr = false
    for (; i < text.length; i++) {
      const c = text.charCodeAt(i)
      if (c !== 10 && c !== 13) continue
      this.line(this.buffer + text.slice(start, i), out)
      this.buffer = ''
      if (c === 13) {
        if (i + 1 === text.length) this.sawCr = true
        else if (text.charCodeAt(i + 1) === 10) i++
      }
      start = i + 1
    }
    this.buffer += text.slice(start)
    return out
  }

  private line(line: string, out: SseMessage[]): void {
    if (line === '') {
      if (this.hasData) {
        out.push({ id: this.lastEventId, event: this.event || 'message', data: this.data.join('\n') })
      }
      this.data = []
      this.event = ''
      this.hasData = false
      return
    }
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    switch (field) {
      case 'data':
        this.data.push(value)
        this.hasData = true
        break
      case 'event':
        this.event = value
        break
      case 'id':
        // An id with a NUL is ignored per spec.
        if (!value.includes('\0')) this.lastEventId = value
        break
      case 'retry':
        if (/^\d+$/.test(value)) this.retryMs = Number(value)
        break
    }
  }
}
