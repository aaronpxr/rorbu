import PinnedFetch, { type PinnedErrorCode } from '@modules/rorbu-pinned-fetch'
import { Utf8Stream, decodeBase64 } from './utf8'
import { TransportError, type HttpRequest, type HttpResponse, type StreamResponse, type Transport, type TransportErrorCode } from './transport'

/**
 * The real transport: every request goes through the pinned native module.
 * There is deliberately no fallback to `fetch` — a fallback would be exactly
 * the unpinned path the module exists to avoid.
 */

const CODES: Record<PinnedErrorCode, TransportErrorCode> = {
  ERR_PIN_MISMATCH: 'pin_mismatch',
  ERR_TIMEOUT: 'timeout',
  ERR_CANCELLED: 'cancelled',
  ERR_NETWORK: 'network',
  ERR_BAD_REQUEST: 'bad_request'
}

function toTransportError(e: unknown): TransportError {
  const code = (e as { code?: string } | null)?.code
  const message = (e as { message?: unknown } | null)?.message
  return new TransportError(code && code in CODES ? CODES[code as PinnedErrorCode] : 'network', typeof message === 'string' ? message : String(e))
}

let counter = 0
const nextId = () => `r${Date.now().toString(36)}${(counter++).toString(36)}`

export const pinnedTransport: Transport = {
  async request(req: HttpRequest): Promise<HttpResponse> {
    try {
      const head = await PinnedFetch.request(nextId(), { ...req, stream: false })
      return { status: head.status, headers: head.headers, text: head.body ?? '' }
    } catch (e) {
      throw toTransportError(e)
    }
  },

  async stream(req: HttpRequest, onText: (text: string) => void): Promise<StreamResponse> {
    const id = nextId()
    const decoder = new Utf8Stream()
    let settle: { resolve: () => void; reject: (e: unknown) => void } | null = null
    const done = new Promise<void>((resolve, reject) => {
      settle = { resolve, reject }
    })
    // Subscribed before the request starts: the first chunk can arrive in the
    // same native turn as the response head.
    const chunk = PinnedFetch.addListener('onChunk', (e) => {
      if (e.id === id) onText(decoder.push(decodeBase64(e.data)))
    })
    const end = PinnedFetch.addListener('onEnd', (e) => {
      if (e.id !== id) return
      chunk.remove()
      end.remove()
      const tail = decoder.flush()
      if (tail) onText(tail)
      if (e.error) settle?.reject(toTransportError({ code: e.code, message: e.error }))
      else settle?.resolve()
    })
    try {
      const head = await PinnedFetch.request(id, { ...req, stream: true })
      return {
        status: head.status,
        headers: head.headers,
        done,
        cancel: () => PinnedFetch.cancel(id)
      }
    } catch (e) {
      chunk.remove()
      end.remove()
      throw toTransportError(e)
    }
  }
}
