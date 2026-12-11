/**
 * A small OpenAI-compatible chat client. It speaks to llama.cpp's server, to
 * Ollama, to LM Studio, and to any hosted endpoint that implements
 * /v1/chat/completions — which is the whole point of the provider abstraction.
 */

/**
 * Generation can legitimately take minutes, so there is no useful overall
 * deadline for a stream — but a runtime that has stopped saying anything at all
 * is wedged, and without this the read loop waited on it forever.
 */
const STREAM_IDLE_MS = 120_000

/**
 * Before the first token the runtime is reading the prompt, and says nothing
 * while it does. On a CPU a long conversation takes minutes of that, which the
 * two-minute idle rule used to cut off as "stopped responding".
 */
const FIRST_TOKEN_MS = 10 * 60_000
const COMPLETE_TIMEOUT_MS = 15 * 60_000

function withDeadline(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

import { applyResponseFormat, applyThinking, type ProviderKind, type ResponseFormat } from './structured'
import { friendlyMessage } from '../errors'

export interface OaiToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export interface OaiMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>
  name?: string
  tool_calls?: OaiToolCall[]
  tool_call_id?: string
}

export interface ToolSchema {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface ChatParams {
  endpoint: string
  apiKey?: string
  model: string
  messages: OaiMessage[]
  tools?: ToolSchema[]
  temperature?: number
  topP?: number
  topK?: number
  minP?: number
  repeatPenalty?: number
  repeatLastN?: number
  presencePenalty?: number
  frequencyPenalty?: number
  maxTokens?: number
  stop?: string[]
  seed?: number
  /**
   * Pins the reply to a JSON schema. llama.cpp compiles it to a grammar and
   * samples inside it, so a malformed answer becomes unreachable rather than
   * unlikely — which is the difference between parsing and repairing.
   */
  responseFormat?: ResponseFormat
  /** Which dialect the endpoint speaks; the format fields differ per backend. */
  provider?: ProviderKind
  /** false asks a reasoning model to answer without thinking first. */
  thinking?: boolean
  /** How long a stream may stay silent, before and after its first token. */
  timeouts?: { firstTokenMs?: number; idleMs?: number }
  /** OpenAI's `tool_choice`; `auto` whenever tools are sent and this is not. */
  toolChoice?: unknown
  /**
   * Request fields sent as they are, for callers that speak the wire format
   * themselves — the local server passes on what its own client asked for.
   * Never overrides a field this module sets.
   */
  extra?: Record<string, unknown>
  /**
   * Called once the endpoint has accepted the request and started streaming,
   * before the first token. Anything thrown before this is a refusal of the
   * request rather than a failure partway through an answer.
   */
  onOpen?: () => void
  signal?: AbortSignal
}

/**
 * A failure the endpoint reported with an HTTP status. Kept on the error so a
 * caller that relays it — the local server — can relay the status too instead
 * of turning every refusal into a 500 or, worse, a 200.
 */
export class UpstreamError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message)
    this.name = 'UpstreamError'
  }
}

export type ChatEvent =
  | { type: 'reasoning'; delta: string }
  | { type: 'content'; delta: string }
  | { type: 'toolCalls'; calls: OaiToolCall[] }
  | { type: 'usage'; promptTokens: number; completionTokens: number }
  | { type: 'done'; finishReason: string }

function body(p: ChatParams, stream: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ...(p.extra ?? {}),
    model: p.model,
    messages: p.messages,
    stream,
    temperature: p.temperature ?? 0.7,
    top_p: p.topP ?? 0.95,
    max_tokens: p.maxTokens ?? 2048
  }
  if (stream) out.stream_options = { include_usage: true }
  if (p.topK !== undefined) out.top_k = p.topK
  if (p.minP !== undefined) out.min_p = p.minP
  if (p.repeatPenalty !== undefined) out.repeat_penalty = p.repeatPenalty
  if (p.repeatLastN !== undefined) out.repeat_last_n = p.repeatLastN
  if (p.presencePenalty) out.presence_penalty = p.presencePenalty
  if (p.frequencyPenalty) out.frequency_penalty = p.frequencyPenalty
  if (p.stop?.length) out.stop = p.stop
  if (p.seed !== undefined && p.seed >= 0) out.seed = p.seed
  if (p.tools?.length) {
    out.tools = p.tools
    out.tool_choice = p.toolChoice ?? 'auto'
  }
  applyThinking(out, p.provider ?? null, p.thinking)
  return applyResponseFormat(out, p.provider ?? null, p.responseFormat)
}

function authHeaders(apiKey?: string): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' }
  if (apiKey) h.Authorization = `Bearer ${apiKey}`
  return h
}

async function readError(res: Response): Promise<string> {
  const text = await res.text().catch(() => '')
  try {
    const j = JSON.parse(text) as { error?: { message?: string } | string }
    const msg = typeof j.error === 'string' ? j.error : j.error?.message
    if (msg) return msg
  } catch {
    /* not JSON */
  }
  return text.slice(0, 400) || `The model runtime answered HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`
}

/**
 * What a failed request tells the person reading it. Node's own words —
 * "fetch failed", "terminated", "other side closed" — reached the chat as
 * they were. A cancel stays exactly what it was: callers recognise it by name.
 */
function readable(err: unknown, signal?: AbortSignal): unknown {
  if (signal?.aborted || (err as Error | null)?.name === 'AbortError' || err instanceof UpstreamError) return err
  const message = friendlyMessage(err, 'the model runtime')
  if (err instanceof Error && message === err.message) return err
  return new Error(message, { cause: err })
}

async function upstreamError(res: Response): Promise<UpstreamError> {
  return new UpstreamError(res.status, await readError(res))
}

interface StreamChoice {
  delta?: {
    content?: string | null
    reasoning_content?: string | null
    reasoning?: string | null
    tool_calls?: Array<{
      index: number
      id?: string
      type?: 'function'
      function?: { name?: string; arguments?: string }
    }>
  }
  finish_reason?: string | null
}

/**
 * Index at which `text` ends with a partial prefix of `tag`, or -1.
 *
 * A reasoning tag can arrive split across two deltas — `<thi` and then `nk>` —
 * and whichever half is emitted as visible text leaks the tag into the answer.
 * Hold that tail back until the next delta says what it really was.
 */
function partialTagAt(text: string, tag: string): number {
  for (let len = Math.min(text.length, tag.length - 1); len > 0; len--) {
    if (text.endsWith(tag.slice(0, len))) return text.length - len
  }
  return -1
}

export async function* streamChat(p: ChatParams): AsyncGenerator<ChatEvent> {
  const stalled = new AbortController()
  const idleMs = p.timeouts?.idleMs ?? STREAM_IDLE_MS
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  const touch = (ms: number): void => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => stalled.abort(new Error('The model runtime stopped responding')), ms)
  }
  touch(p.timeouts?.firstTokenMs ?? FIRST_TOKEN_MS)
  const signal = p.signal ? AbortSignal.any([p.signal, stalled.signal]) : stalled.signal

  let res: Response
  try {
    res = await fetch(`${p.endpoint.replace(/\/$/, '')}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(p.apiKey),
      body: JSON.stringify(body(p, true)),
      signal
    })
  } catch (err) {
    if (idleTimer) clearTimeout(idleTimer)
    throw readable(err, p.signal)
  }
  if (!res.ok || !res.body) {
    if (idleTimer) clearTimeout(idleTimer)
    throw await upstreamError(res)
  }
  p.onOpen?.()

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let finishReason = 'stop'
  /** Whether the stream said it was finished, by a finish reason or [DONE]. */
  let ended = false

  // Tool calls arrive as fragments indexed by position; reassemble them.
  const pending = new Map<number, OaiToolCall>()
  let sawToolCalls = false
  let inThink = false
  /** Text held back because it might be the start of a reasoning tag. */
  let carry = ''

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      touch(idleMs)
      buffer += decoder.decode(value, { stream: true })

      let idx: number
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '[DONE]') {
          ended = true
          continue
        }

        let json: {
          choices?: StreamChoice[]
          usage?: { prompt_tokens?: number; completion_tokens?: number }
          error?: { message?: string; code?: number | string } | string
        }
        try {
          json = JSON.parse(payload)
        } catch {
          continue
        }

        // llama-server reports a failure partway through — a context shift it
        // cannot make, a slot that died — as one more data line. Read as a
        // chunk without choices it was skipped, the stream ended, and whatever
        // had arrived so far was saved as a complete answer.
        if (json.error) {
          const message = typeof json.error === 'string' ? json.error : (json.error.message ?? 'unknown error')
          const code = typeof json.error === 'object' ? Number(json.error.code) : NaN
          throw new UpstreamError(code >= 400 && code <= 599 ? code : 500, `The model runtime failed mid-answer: ${message}`)
        }

        if (json.usage) {
          yield {
            type: 'usage',
            promptTokens: json.usage.prompt_tokens ?? 0,
            completionTokens: json.usage.completion_tokens ?? 0
          }
        }

        const choice = json.choices?.[0]
        if (!choice) continue
        if (choice.finish_reason) {
          finishReason = choice.finish_reason
          ended = true
        }

        const reasoning = choice.delta?.reasoning_content ?? choice.delta?.reasoning
        if (reasoning) yield { type: 'reasoning', delta: reasoning }

        for (const frag of choice.delta?.tool_calls ?? []) {
          sawToolCalls = true
          const current = pending.get(frag.index) ?? {
            id: frag.id ?? `call_${frag.index}`,
            type: 'function' as const,
            function: { name: '', arguments: '' }
          }
          if (frag.id) current.id = frag.id
          if (frag.function?.name) current.function.name += frag.function.name
          if (frag.function?.arguments) current.function.arguments += frag.function.arguments
          pending.set(frag.index, current)
        }

        let content = carry + (choice.delta?.content ?? '')
        carry = ''
        if (!content) continue

        // Models that emit <think>…</think> inline get folded into the reasoning stream.
        while (content) {
          if (inThink) {
            const end = content.indexOf('</think>')
            if (end === -1) {
              const hold = partialTagAt(content, '</think>')
              const ready = hold === -1 ? content : content.slice(0, hold)
              carry = hold === -1 ? '' : content.slice(hold)
              if (ready) yield { type: 'reasoning', delta: ready }
              content = ''
            } else {
              const chunk = content.slice(0, end)
              if (chunk) yield { type: 'reasoning', delta: chunk }
              content = content.slice(end + 8)
              inThink = false
            }
          } else {
            const start = content.indexOf('<think>')
            if (start === -1) {
              const hold = partialTagAt(content, '<think>')
              const ready = hold === -1 ? content : content.slice(0, hold)
              carry = hold === -1 ? '' : content.slice(hold)
              if (ready) yield { type: 'content', delta: ready }
              content = ''
            } else {
              const before = content.slice(0, start)
              if (before) yield { type: 'content', delta: before }
              content = content.slice(start + 7)
              inThink = true
            }
          }
        }
      }
    }
  } catch (err) {
    throw readable(err, p.signal)
  } finally {
    if (idleTimer) clearTimeout(idleTimer)
    // Cancel, not just release: a caller that breaks out of the loop early
    // would otherwise leave the runtime generating into a socket nobody reads.
    await reader.cancel().catch(() => undefined)
  }

  // A connection that closes cleanly without either signal is a runtime that
  // went away — a crash, a kill — not an answer that happened to be short.
  if (!ended) throw new UpstreamError(502, 'The model runtime closed the connection before the answer was finished.')

  // Whatever is still held back was never a tag after all.
  if (carry) yield { type: inThink ? 'reasoning' : 'content', delta: carry }

  if (sawToolCalls && pending.size) {
    yield { type: 'toolCalls', calls: [...pending.values()].filter((c) => c.function.name) }
  }
  yield { type: 'done', finishReason }
}

export interface CompleteResult {
  content: string
  reasoning: string
  toolCalls: OaiToolCall[]
  promptTokens: number
  completionTokens: number
  finishReason: string
}

/** Non-streaming call used by the agents, where partial text is not useful. */
export async function complete(p: ChatParams): Promise<CompleteResult> {
  let res: Response
  try {
    res = await fetch(`${p.endpoint.replace(/\/$/, '')}/v1/chat/completions`, {
      method: 'POST',
      headers: authHeaders(p.apiKey),
      body: JSON.stringify(body(p, false)),
      signal: withDeadline(p.signal, COMPLETE_TIMEOUT_MS)
    })
  } catch (err) {
    throw readable(err, p.signal)
  }
  if (!res.ok) throw await upstreamError(res)

  const json = (await res.json().catch((err: unknown) => {
    throw readable(err, p.signal)
  })) as {
    choices: Array<{
      message: {
        content?: string | null
        reasoning_content?: string | null
        reasoning?: string | null
        tool_calls?: OaiToolCall[]
      }
      finish_reason?: string
    }>
    usage?: { prompt_tokens?: number; completion_tokens?: number }
  }
  const msg = json.choices?.[0]?.message
  let content = msg?.content ?? ''
  // Ollama and newer servers call the field `reasoning`; the stream already
  // read both, this did not.
  let reasoning = msg?.reasoning_content ?? msg?.reasoning ?? ''

  const think = /<think>([\s\S]*?)<\/think>/g
  content = content.replace(think, (_, inner: string) => {
    reasoning += inner
    return ''
  })
  // A reply that ran out of tokens mid-thought has an opening tag and no
  // closing one. All of it is thinking, not an answer that starts "<think>".
  const unclosed = content.indexOf('<think>')
  if (unclosed !== -1) {
    reasoning += content.slice(unclosed + '<think>'.length)
    content = content.slice(0, unclosed)
  }

  return {
    content: content.trim(),
    reasoning: reasoning.trim(),
    toolCalls: msg?.tool_calls ?? [],
    promptTokens: json.usage?.prompt_tokens ?? 0,
    completionTokens: json.usage?.completion_tokens ?? 0,
    finishReason: json.choices?.[0]?.finish_reason ?? 'stop'
  }
}

export async function listRemoteModels(endpoint: string, apiKey?: string): Promise<string[]> {
  const res = await fetch(`${endpoint.replace(/\/$/, '')}/v1/models`, {
    headers: authHeaders(apiKey),
    signal: AbortSignal.timeout(4000)
  })
  if (!res.ok) throw await upstreamError(res)
  const json = (await res.json()) as { data?: Array<{ id: string }> }
  return (json.data ?? []).map((m) => m.id)
}
