import { IPC_ERROR_MARKER } from './shared/channels'

/**
 * Errors that know more than their message.
 *
 * A failure in the main process reaches two kinds of reader: the local server's
 * HTTP clients, which need a status, and the renderer, which needs something a
 * person can act on. A bare `Error` carried neither — a request with no model
 * loaded came back as a 500, and a dropped connection reached the toast as
 * "fetch failed".
 */
export class StatusError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** A stable, machine-readable name for the failure. */
    readonly code?: string
  ) {
    super(message)
    this.name = 'StatusError'
  }
}

/** The HTTP status an error deserves when it is relayed, or `fallback`. */
export function statusOf(err: unknown, fallback = 500): number {
  const status = (err as { status?: unknown } | null)?.status
  return typeof status === 'number' && status >= 400 && status <= 599 ? status : fallback
}

/** The machine-readable code an error carries, if any. */
export function codeOf(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' && code ? code : undefined
}

function causeCode(err: unknown): string | undefined {
  let current: unknown = err
  for (let depth = 0; current && depth < 4; depth++) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string') return code
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}

/**
 * Turns what Node and the network say into what a person can act on, in
 * English. Messages that are already written for people pass through
 * unchanged; only the raw ones — "fetch failed", "terminated", "Error: …",
 * a bare "HTTP 401" — are rewritten. `what` names the thing that was being
 * reached ("the model runtime", "Hugging Face").
 */
export function friendlyMessage(err: unknown, what = 'the server'): string {
  const raw = err instanceof Error ? err.message : String(err ?? '')
  const name = err instanceof Error ? err.name : ''
  const message = raw.replace(/^(?:Uncaught\s+)?(?:Type|Range|Syntax|Reference)?Error:\s*/, '').trim()
  const code = causeCode(err)

  if (name === 'TimeoutError' || code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') {
    return `${capitalise(what)} took too long to answer.`
  }
  if (name === 'AbortError' || message === 'This operation was aborted') return 'Cancelled.'
  if (code === 'ECONNREFUSED') return `Could not reach ${what} — nothing is listening there any more.`
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return `Could not reach ${what}. Check your internet connection or proxy settings.`
  }
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET' || message === 'terminated' || message === 'other side closed') {
    return `The connection to ${what} was cut off.`
  }
  if (code && /^(?:CERT_|UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO)/.test(code)) {
    return `Could not verify the certificate of ${what}. A proxy or firewall may be intercepting the connection.`
  }
  if (message === 'fetch failed') return `Could not reach ${what}.`
  const http = /^HTTP (\d{3})\b/.exec(message)
  if (http) {
    const status = Number(http[1])
    if (status === 401 || status === 403) return `${capitalise(what)} refused the request (HTTP ${status}). Check the access token.`
    if (status === 404) return `${capitalise(what)} has no such resource (HTTP 404).`
    if (status === 429) return `${capitalise(what)} is rate-limiting requests (HTTP 429). Try again in a minute.`
    if (status >= 500) return `${capitalise(what)} had an internal error (HTTP ${status}). Try again later.`
  }
  return message || `Something went wrong talking to ${what}.`
}

function capitalise(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s
}

/** The message an IPC failure carries: the marker, then `{ message, code, status }`. */
export function encodeIpcError(err: unknown): string {
  const code = codeOf(err)
  const status = (err as { status?: unknown } | null)?.status
  return (
    IPC_ERROR_MARKER +
    JSON.stringify({
      message: friendlyMessage(err),
      ...(code ? { code } : {}),
      ...(typeof status === 'number' ? { status } : {})
    })
  )
}
