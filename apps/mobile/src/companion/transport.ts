/**
 * What the companion client needs from the network, and nothing more. The app
 * plugs in the pinned native module (`pinnedTransport.ts`); the unit tests plug
 * in a fake desktop. Keeping the client on this seam is what lets the pairing,
 * resume and backoff logic be tested without a phone.
 */

export interface HttpRequest {
  method: 'GET' | 'POST' | 'DELETE'
  url: string
  /** The certificate fingerprint this request trusts, and no other. */
  pin: string
  headers: Record<string, string>
  /** Text body (JSON). */
  body?: string
  /** A local file whose bytes are the body (uploads). */
  bodyFile?: string
  timeoutMs: number
}

export interface HttpResponse {
  status: number
  headers: Record<string, string>
  text: string
}

export interface StreamResponse {
  status: number
  headers: Record<string, string>
  /** Resolves when the body ends; rejects with a `TransportError` when it breaks. */
  done: Promise<void>
  cancel(): void
}

export interface Transport {
  request(req: HttpRequest): Promise<HttpResponse>
  /** Resolves at the response head; `onText` then receives decoded text as it arrives. */
  stream(req: HttpRequest, onText: (text: string) => void): Promise<StreamResponse>
}

export type TransportErrorCode = 'pin_mismatch' | 'timeout' | 'cancelled' | 'network' | 'bad_request'

/** The request never got an HTTP answer. */
export class TransportError extends Error {
  readonly code: TransportErrorCode
  constructor(code: TransportErrorCode, message: string) {
    super(message)
    this.name = 'TransportError'
    this.code = code
  }
}

export function isTransportError(e: unknown, code?: TransportErrorCode): e is TransportError {
  return e instanceof TransportError && (code === undefined || e.code === code)
}
