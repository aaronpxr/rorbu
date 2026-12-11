import type { InferenceDefaults } from '@shared/types'
import type { ChatParams, OaiMessage, ToolSchema } from '@core/engine/openaiClient'
import { StatusError } from '@core/errors'

/**
 * How an OpenAI-style request body becomes the engine's chat parameters.
 *
 * The server used to pick out six fields and drop the rest: `stop` as a single
 * string, `max_completion_tokens` (what the current OpenAI SDK sends instead of
 * `max_tokens`), `response_format`, `seed` and both penalties never reached the
 * runtime, and `tool_choice` was always `auto` — so a client asking for JSON or
 * for one particular tool got neither, without a word. Kept free of Electron
 * and of the settings store so the mapping can be tested directly.
 */

/**
 * Fields llama.cpp, Ollama and the hosted APIs understand that Rorbu has no
 * opinion on. They go to the runtime exactly as the client sent them.
 */
const PASS_THROUGH = [
  'response_format',
  'logit_bias',
  'logprobs',
  'top_logprobs',
  'user',
  'parallel_tool_calls',
  'reasoning_effort',
  'reasoning_format',
  'chat_template_kwargs',
  'typical_p',
  'tfs_z',
  'mirostat',
  'mirostat_tau',
  'mirostat_eta',
  'dry_multiplier',
  'dry_base',
  'dry_allowed_length',
  'dry_penalty_last_n',
  'xtc_probability',
  'xtc_threshold',
  'top_n_sigma',
  'grammar',
  'json_schema',
  'ignore_eos',
  'n_probs',
  'cache_prompt',
  'samplers'
]

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function positiveInt(value: unknown): number | undefined {
  const n = num(value)
  return n !== undefined && n > 0 ? Math.floor(n) : undefined
}

/** `stop` may be one string or a list of them; anything else is the default. */
function stopList(value: unknown): string[] | undefined {
  if (typeof value === 'string') return value ? [value] : []
  if (Array.isArray(value)) return value.filter((s): s is string => typeof s === 'string' && s.length > 0)
  return undefined
}

export type ServerChatParams = Omit<ChatParams, 'endpoint' | 'model'>

/**
 * The engine parameters for one chat completion request. Throws a 400 for a
 * request the server cannot honour, rather than quietly answering a different
 * question.
 */
export function chatParamsFrom(payload: Record<string, unknown>, inference: InferenceDefaults): ServerChatParams {
  const messages = Array.isArray(payload.messages) ? (payload.messages as OaiMessage[]) : []
  if (!messages.length) throw new StatusError(400, 'messages is required', 'invalid_request')

  // One answer per request is all the engine produces. Pretending to honour
  // n: 3 by sending one choice breaks clients that index into the others.
  const n = num(payload.n)
  if (n !== undefined && n > 1) throw new StatusError(400, 'Only n = 1 is supported by this server', 'invalid_request')

  const extra: Record<string, unknown> = {}
  for (const key of PASS_THROUGH) {
    if (payload[key] !== undefined && payload[key] !== null) extra[key] = payload[key]
  }

  const stop = stopList(payload.stop)
  return {
    messages,
    temperature: num(payload.temperature) ?? inference.temperature,
    topP: num(payload.top_p) ?? inference.topP,
    topK: num(payload.top_k),
    minP: num(payload.min_p),
    repeatPenalty: num(payload.repeat_penalty),
    repeatLastN: num(payload.repeat_last_n),
    presencePenalty: num(payload.presence_penalty),
    frequencyPenalty: num(payload.frequency_penalty),
    // The current OpenAI SDK sends `max_completion_tokens`; `max_tokens` is the
    // older spelling that everything else still uses.
    maxTokens: positiveInt(payload.max_completion_tokens) ?? positiveInt(payload.max_tokens) ?? inference.maxTokens,
    stop: stop ?? inference.stopStrings,
    seed: num(payload.seed),
    tools: Array.isArray(payload.tools) ? (payload.tools as ToolSchema[]) : undefined,
    toolChoice: payload.tool_choice ?? undefined,
    extra
  }
}

/** Whether the client asked for the usage chunk at the end of a stream. */
export function wantsStreamUsage(payload: Record<string, unknown>): boolean {
  const options = payload.stream_options as { include_usage?: unknown } | undefined
  return Boolean(options && typeof options === 'object' && options.include_usage === true)
}

/**
 * What to put in `Access-Control-Allow-Headers`.
 *
 * The OpenAI SDK sends a dozen `x-stainless-*` headers and `OpenAI-Beta` with
 * every request, and a browser refuses the call when the preflight does not
 * list each one; allowing only `Content-Type, Authorization` broke every
 * browser client built on it. A preflight names what it wants, so allow that —
 * the key, not the header list, is what protects the server.
 */
export function corsAllowHeaders(requested: string | string[] | undefined): string {
  const base = ['Content-Type', 'Authorization']
  const asked = (Array.isArray(requested) ? requested.join(',') : (requested ?? ''))
    .split(',')
    .map((h) => h.trim())
    .filter((h) => /^[A-Za-z0-9-]{1,64}$/.test(h))
  const seen = new Set(base.map((h) => h.toLowerCase()))
  const out = [...base]
  for (const h of asked) {
    if (seen.has(h.toLowerCase())) continue
    seen.add(h.toLowerCase())
    out.push(h)
  }
  return out.join(', ')
}

/** Embedding inputs as a list of strings; token arrays are not something we can pass on. */
export function embeddingInputs(input: unknown): string[] {
  if (typeof input === 'string') return [input]
  if (Array.isArray(input) && input.length && input.every((i) => typeof i === 'string')) return input as string[]
  throw new StatusError(400, 'input must be a string or an array of strings', 'invalid_request')
}

/** One embedding as OpenAI's `base64` encoding: little-endian float32s. */
export function embeddingToBase64(vector: Float32Array): string {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('base64')
}
