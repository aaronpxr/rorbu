import {
  COMPANION_FILENAME_HEADER,
  COMPANION_MAX_BODY_BYTES,
  COMPANION_PREFIX,
  companionErrorCodeFor,
  type ApprovalRequest,
  type CompanionError,
  type CompanionErrorCode,
  type CompanionRoute,
  type CompanionRoutes,
  type CreateChatRequest,
  type SendMessageRequest
} from '@shared/companion'
import { TransportError, type HttpRequest, type Transport } from './transport'

/**
 * A typed client for every route in `CompanionRoutes`. The route key is the
 * single source of method, path, body and response type, so a route renamed
 * on the desktop breaks the build here.
 */

export type RouteBody<R extends CompanionRoute> = CompanionRoutes[R]['body']
export type RouteResponse<R extends CompanionRoute> = CompanionRoutes[R]['response']

/** `{ id: string }` for routes with `:id` in the path, nothing otherwise. */
export type RouteParams<R extends CompanionRoute> = R extends `${string}:id${string}` ? { id: string } : undefined

export type { CompanionErrorCode }

/** The desktop answered, with an error. */
export class CompanionApiError extends Error {
  readonly status: number
  readonly code: CompanionErrorCode
  constructor(status: number, code: CompanionErrorCode, message: string) {
    super(message)
    this.name = 'CompanionApiError'
    this.status = status
    this.code = code
  }
}

export function isApiError(e: unknown, code?: CompanionErrorCode): e is CompanionApiError {
  return e instanceof CompanionApiError && (code === undefined || e.code === code)
}

/** Where a desktop is, and how to prove who we are. */
export interface Endpoint {
  /** `https://host:port` without a path. */
  origin: string
  /** Certificate fingerprint to pin. */
  fingerprint: string
  /** Device token; null only while pairing. */
  token: string | null
}

export const REQUEST_TIMEOUT_MS = 15_000
/** Uploads of up to 32 MB over a slow Wi-Fi need longer than a JSON call. */
export const UPLOAD_TIMEOUT_MS = 120_000

/** `https://host:port`, with IPv6 literals bracketed and a zone index escaped. */
export function originFor(host: string, port: number): string {
  const h = host.includes(':') ? `[${host.replace(/^\[|\]$/g, '').replace(/%(?!25)/, '%25')}]` : host
  return `https://${h}:${port}`
}

export function routePath<R extends CompanionRoute>(route: R, params: RouteParams<R>): string {
  const path = route.slice(route.indexOf(' ') + 1)
  const id = (params as { id?: string } | undefined)?.id
  if (path.includes(':id')) {
    if (!id) throw new Error(`${route} needs an id`)
    return COMPANION_PREFIX + path.replace(':id', encodeURIComponent(id))
  }
  return COMPANION_PREFIX + path
}

export function routeMethod(route: CompanionRoute): HttpRequest['method'] {
  return route.slice(0, route.indexOf(' ')) as HttpRequest['method']
}

export function authHeaders(endpoint: Endpoint): Record<string, string> {
  return endpoint.token ? { Authorization: `Bearer ${endpoint.token}` } : {}
}

/** Reads the error body the contract promises, and copes with one that is not there. */
export function parseError(status: number, text: string): CompanionApiError {
  try {
    const body = JSON.parse(text) as Partial<CompanionError>
    if (body.error && typeof body.error.code === 'string') {
      return new CompanionApiError(status, body.error.code, body.error.message ?? body.error.code)
    }
  } catch {
    // fall through
  }
  // The contract's own table, read backwards: a proxy page or an empty 409
  // still comes out as the code the desktop would have sent with it.
  return new CompanionApiError(status, companionErrorCodeFor(status), text.slice(0, 200) || `HTTP ${status}`)
}

export class CompanionClient {
  constructor(
    private readonly transport: Transport,
    private readonly endpoint: () => Endpoint
  ) {}

  async call<R extends Exclude<CompanionRoute, 'GET /events' | 'POST /uploads'>>(
    route: R,
    ...args: RouteParams<R> extends undefined
      ? RouteBody<R> extends null
        ? []
        : [body: RouteBody<R>]
      : RouteBody<R> extends null
        ? [params: RouteParams<R>]
        : [params: RouteParams<R>, body: RouteBody<R>]
  ): Promise<RouteResponse<R>> {
    const hasParams = route.includes(':id')
    const params = (hasParams ? args[0] : undefined) as RouteParams<R>
    const body = (hasParams ? args[1] : args[0]) as RouteBody<R> | undefined
    const endpoint = this.endpoint()
    const res = await this.transport.request({
      method: routeMethod(route),
      url: endpoint.origin + routePath(route, params),
      pin: endpoint.fingerprint,
      headers: {
        Accept: 'application/json',
        ...authHeaders(endpoint),
        ...(body != null ? { 'Content-Type': 'application/json' } : {})
      },
      body: body != null ? JSON.stringify(body) : undefined,
      timeoutMs: REQUEST_TIMEOUT_MS
    })
    if (res.status < 200 || res.status >= 300) throw parseError(res.status, res.text)
    try {
      return JSON.parse(res.text) as RouteResponse<R>
    } catch {
      throw new TransportError('network', `The desktop sent an unreadable answer to ${route}`)
    }
  }

  info() {
    return this.call('GET /info')
  }
  /** Revokes this device's own token on the desktop. */
  unpair() {
    return this.call('DELETE /pair')
  }
  listChats() {
    return this.call('GET /chats')
  }
  createChat(body: CreateChatRequest = {}) {
    return this.call('POST /chats', body)
  }
  getChat(id: string) {
    return this.call('GET /chats/:id', { id })
  }
  deleteChat(id: string) {
    return this.call('DELETE /chats/:id', { id })
  }
  sendMessage(id: string, body: SendMessageRequest) {
    return this.call('POST /chats/:id/messages', { id }, body)
  }
  stop(id: string) {
    return this.call('POST /chats/:id/stop', { id })
  }
  listModels() {
    return this.call('GET /models')
  }
  loadModel(modelId: string) {
    return this.call('POST /models/load', { modelId })
  }
  agent() {
    return this.call('GET /agent')
  }
  answerApproval(body: ApprovalRequest) {
    return this.call('POST /agent/approval', body)
  }

  /**
   * `POST /uploads`: the file's bytes are the body, the name goes in
   * `X-Filename`. The size check happens here too, so a 40 MB photo fails
   * with a clear message before it is sent rather than with a 413 after.
   */
  async upload(file: { uri: string; name: string; mimeType: string; sizeBytes: number }): Promise<RouteResponse<'POST /uploads'>> {
    if (file.sizeBytes > COMPANION_MAX_BODY_BYTES) {
      throw new CompanionApiError(413, 'too_large', `${file.name} is larger than ${COMPANION_MAX_BODY_BYTES / 1024 / 1024} MB`)
    }
    const endpoint = this.endpoint()
    const res = await this.transport.request({
      method: 'POST',
      url: endpoint.origin + routePath('POST /uploads', undefined),
      pin: endpoint.fingerprint,
      headers: {
        Accept: 'application/json',
        ...authHeaders(endpoint),
        'Content-Type': file.mimeType || 'application/octet-stream',
        // Header values must be ASCII: percent-encoded, as the contract says.
        [COMPANION_FILENAME_HEADER]: encodeURIComponent(file.name)
      },
      bodyFile: file.uri,
      timeoutMs: UPLOAD_TIMEOUT_MS
    })
    if (res.status < 200 || res.status >= 300) throw parseError(res.status, res.text)
    return JSON.parse(res.text) as RouteResponse<'POST /uploads'>
  }
}
