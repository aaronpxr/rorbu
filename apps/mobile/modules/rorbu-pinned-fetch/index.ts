/**
 * HTTPS to the desktop with the certificate pinned by its SHA-256 fingerprint.
 *
 * Why a native module: the desktop's certificate is self-signed (there is no
 * CA for a LAN address), and neither `fetch` nor `expo/fetch` lets JavaScript
 * decide which certificate to trust. The libraries that do pinning
 * (react-native-ssl-pinning and friends) pin on top of the system's CA check,
 * so a self-signed certificate fails before the pin is ever compared, and they
 * cannot stream a response, which the event stream needs.
 *
 * The native side (URLSession on iOS, OkHttp on Android) trusts exactly one
 * certificate: the one whose DER bytes hash to `pin`. Host names are not
 * checked, on purpose — the desktop's address changes with the network, and
 * the pin already names the one certificate that is acceptable.
 *
 * Streaming: with `stream: true` the promise resolves as soon as the response
 * head arrives (`body` is null) and the body follows as `onChunk` events with
 * base64 bytes, then exactly one `onEnd`. Bytes, not text, so a UTF-8
 * character split across two network reads is reassembled in JavaScript
 * (`src/companion/utf8.ts`, unit-tested) instead of in two native copies of
 * the same fiddly code.
 */
import { NativeModule, requireNativeModule } from 'expo'

export interface PinnedRequest {
  method: string
  url: string
  headers: Record<string, string>
  /** UTF-8 text body. */
  body?: string
  /** A `file://` URI whose bytes are the body (uploads). */
  bodyFile?: string
  /** SHA-256 of the server certificate (DER), lowercase hex without colons. */
  pin: string
  /** Connect and idle-read timeout. For streams it is the longest silence tolerated. */
  timeoutMs: number
  stream: boolean
}

export interface PinnedResponseHead {
  status: number
  /** Header names in lowercase. */
  headers: Record<string, string>
  /** The whole body as text, or null for a stream. */
  body: string | null
}

export interface PinnedChunkEvent {
  id: string
  /** Base64 of the bytes received. */
  data: string
}

export interface PinnedEndEvent {
  id: string
  error: string | null
  code: PinnedErrorCode | null
}

/**
 * The codes the native side rejects with (or reports in `onEnd`).
 * `ERR_PIN_MISMATCH` carries the fingerprint it saw in the message, so the UI
 * can say "the certificate changed" rather than "network error".
 */
export type PinnedErrorCode = 'ERR_PIN_MISMATCH' | 'ERR_TIMEOUT' | 'ERR_CANCELLED' | 'ERR_NETWORK' | 'ERR_BAD_REQUEST'

type PinnedFetchEvents = {
  onChunk: (event: PinnedChunkEvent) => void
  onEnd: (event: PinnedEndEvent) => void
}

declare class RorbuPinnedFetchModule extends NativeModule<PinnedFetchEvents> {
  request(id: string, options: PinnedRequest): Promise<PinnedResponseHead>
  cancel(id: string): void
}

export default requireNativeModule<RorbuPinnedFetchModule>('RorbuPinnedFetch')
