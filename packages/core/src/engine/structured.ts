/**
 * Making a model return the shape we asked for, rather than repairing what it
 * returned.
 *
 * Three places in Rorbu work around the same weakness: the design agent keeps a
 * second, looser output contract because "small models reliably break JSON once
 * a whole HTML document has to live inside a string"; the agent loop runs a
 * repair pass over tool arguments for trailing commas and single quotes; and a
 * runtime that rejects a model's native tool-call format falls back to plain
 * JSON in prose. All three are downstream of the same fact — nothing was ever
 * constraining the sampler.
 *
 * llama.cpp compiles a JSON schema to a GBNF grammar and samples inside it, so
 * invalid output is not merely unlikely, it is unreachable. Every backend spells
 * that differently, which is what this module is for. The tolerant parsers stay
 * as a net: an external provider may ignore the field, and this returns text
 * either way.
 */

export type ProviderKind = 'llama.cpp' | 'ollama' | 'openai-compatible' | 'cloud' | null

export interface ResponseFormat {
  /** A short identifier some backends require alongside the schema. */
  name: string
  /** A JSON Schema object. Kept as a plain record — this is wire format, not a type. */
  schema: Record<string, unknown>
}

/**
 * Adds the fields that pin the reply to `format`, in the dialect `provider`
 * speaks. Mutates and returns `body` so it can sit in the middle of the builder.
 *
 * - **llama.cpp** takes OpenAI's `response_format` with a `json_schema`, and
 *   compiles it to a grammar internally.
 * - **Ollama** has its own `format` field, which takes either the string
 *   `"json"` or a schema object. Its OpenAI-compatible route understands
 *   `response_format` too, so send both and let it use whichever it prefers.
 * - **Anything else** gets the OpenAI spelling with `strict`, which is what
 *   hosted endpoints and LM Studio expect.
 */
export function applyResponseFormat(
  body: Record<string, unknown>,
  provider: ProviderKind,
  format?: ResponseFormat
): Record<string, unknown> {
  if (!format) return body

  if (provider === 'ollama') {
    body.format = format.schema
    body.response_format = { type: 'json_schema', json_schema: { name: format.name, schema: format.schema } }
    return body
  }

  body.response_format = {
    type: 'json_schema',
    json_schema: {
      name: format.name,
      schema: format.schema,
      // Hosted endpoints require `strict` and then refuse a schema with any open
      // object in it. llama.cpp ignores the flag entirely and takes open objects
      // happily, so claiming strictness there would only cost us the schemas
      // that need one — the tool-call envelope's free-form `args`, above all.
      ...(provider === 'llama.cpp' ? {} : { strict: true })
    }
  }
  return body
}

/**
 * Asks the model not to think first, in the dialect the backend speaks.
 *
 * For the short structured calls — triage, replanning, a plan, a title. A
 * reasoning model spends its budget thinking before it answers, and 400 tokens
 * of triage ran out mid-thought with the JSON never written, so every message
 * fell back to guessing from its punctuation. llama.cpp hands
 * `chat_template_kwargs` to the template, where Qwen3 and others read
 * `enable_thinking`; Ollama has a `think` flag. Other endpoints get nothing,
 * since a hosted API rejects fields it does not know.
 */
export function applyThinking(body: Record<string, unknown>, provider: ProviderKind, thinking?: boolean): Record<string, unknown> {
  if (thinking !== false) return body
  if (provider === 'llama.cpp') body.chat_template_kwargs = { enable_thinking: false }
  else if (provider === 'ollama') body.think = false
  return body
}

/**
 * True when a backend turned the request down over the format fields rather
 * than over the prompt.
 *
 * The same shape of problem as `isToolFormatError`, and for the same reason: an
 * older llama.cpp build, a provider that never implemented it, or a schema with
 * a construct the grammar compiler cannot express. A run should carry on without
 * the constraint rather than end.
 */
export function isFormatRejection(message: string): boolean {
  const m = message.toLowerCase()
  if (!m) return false
  const mentionsFormat =
    m.includes('response_format') ||
    m.includes('json_schema') ||
    m.includes('grammar') ||
    m.includes('"format"') ||
    m.includes('structured output')
  if (!mentionsFormat) return false
  return (
    m.includes('unsupported') ||
    m.includes('not supported') ||
    m.includes('unknown') ||
    m.includes('unrecognized') ||
    m.includes('invalid') ||
    m.includes('unexpected') ||
    m.includes('failed to parse') ||
    m.includes('cannot') ||
    m.includes('expected')
  )
}

/**
 * Narrows a schema to the subset llama.cpp's grammar compiler handles well.
 *
 * It has no support for `$ref`, and unbounded `additionalProperties` produces a
 * grammar that lets the model wander. Closing every object is also what hosted
 * endpoints demand under `strict`, so the same pass serves both.
 */
export function tightenSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk)
    if (!node || typeof node !== 'object') return node

    const source = node as Record<string, unknown>
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(source)) out[key] = walk(value)

    if (out.type === 'object') {
      if (out.additionalProperties === undefined) out.additionalProperties = false
      // `strict` mode requires every property to be listed as required; making
      // a field optional is done with a union type, not by omitting it here.
      if (out.properties && typeof out.properties === 'object' && out.required === undefined) {
        out.required = Object.keys(out.properties as Record<string, unknown>)
      }
    }
    return out
  }
  return walk(schema) as Record<string, unknown>
}
