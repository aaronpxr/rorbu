import { toolSchemasFor, type ToolMode } from './tools'

/**
 * llama.cpp inspects a model's chat template at load time and builds a parser
 * for whatever tool-call syntax it thinks the model uses. When the model then
 * writes something that parser rejects, the request fails outright rather than
 * returning text — common with small models and with community requants whose
 * embedded template is imperfect. Recognise it so the run can carry on.
 */
export function isToolFormatError(message: string): boolean {
  const m = message.toLowerCase()
  return (
    (m.includes('does not match the expected') && m.includes('format')) ||
    m.includes('peg-native') ||
    m.includes('json-native') ||
    (m.includes('tool call') && (m.includes('parse') || m.includes('unsupported') || m.includes('missing')))
  )
}

/** Renders the tool schemas as prose, for models we cannot hand real tools to. */
export function describeToolsAsText(hasIndex = true, mode: ToolMode = 'act'): string {
  const lines = toolSchemasFor(hasIndex, mode).map((t) => {
    const params = (t.function.parameters.properties ?? {}) as Record<string, { description?: string }>
    const required = (t.function.parameters.required ?? []) as string[]
    const signature = Object.keys(params)
      .map((k) => (required.includes(k) ? k : `${k}?`))
      .join(', ')
    return `- ${t.function.name}(${signature}) — ${t.function.description}`
  })

  return [
    'Call a tool by replying with a single JSON object and nothing else:',
    '',
    '{"tool": "read_file", "args": {"path": "src/server.ts"}}',
    '',
    'Available tools:',
    ...lines,
    '',
    mode === 'answer'
      ? 'One JSON object per reply while you are still looking. When you know the answer, write it as plain prose instead — no JSON — and that ends the turn.'
      : 'One JSON object per reply. No prose before or after it. When the step is done, reply with {"tool": "step_complete", "args": {"summary": "what changed"}}.'
  ].join('\n')
}

/** Every tool the agent has, whatever the turn is allowed to use. */
const KNOWN_TOOLS = new Set(toolSchemasFor(true, 'act').map((t) => t.function.name))

/** A fenced block: the whole fence, and the body inside it. */
const FENCE = /```[^\n`]*\n?([\s\S]*?)```/g

/**
 * The tool call a reply carries as text, or null.
 *
 * Some local models answer with a JSON block instead of a real tool call, and on
 * the text protocol that is the whole point. But a JSON block is also how an
 * answer quotes a `package.json`, whose `"name"` used to be read as a call to a
 * tool called "rorbu". So the object has to be shaped like a call — a `tool`,
 * or a `name` with its `arguments` — and has to name a tool that exists.
 */
export function asToolCall(text: string): { name: string; args: Record<string, unknown> } | null {
  const candidates = [...text.matchAll(FENCE)].map((m) => m[1])
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (end > start && start !== -1) candidates.push(text.slice(start, end + 1))

  for (const candidate of candidates) {
    const body = candidate.trim()
    if (!body.startsWith('{')) continue
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(body) as Record<string, unknown>
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    // OpenAI's own shape nests the call: {"type": "function", "function": {...}}.
    if (parsed.function && typeof parsed.function === 'object' && !Array.isArray(parsed.function)) {
      parsed = parsed.function as Record<string, unknown>
    }

    const rawArgs = parsed.args ?? parsed.arguments ?? parsed.parameters
    const named = typeof parsed.tool === 'string' ? parsed.tool : rawArgs !== undefined ? (parsed.name ?? parsed.function) : undefined
    if (typeof named !== 'string' || !KNOWN_TOOLS.has(named)) continue

    // OpenAI-style arguments arrive as a JSON string rather than an object.
    let args: unknown = rawArgs ?? {}
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args)
      } catch {
        args = {}
      }
    }
    return { name: named, args: args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {} }
  }
  return null
}

/**
 * The prose worth showing, with the machinery taken out. A model on the text
 * tool protocol writes its call as a JSON block in the same reply as its
 * commentary; the commentary is the part a person wants to read.
 *
 * Only blocks that are tool calls go. This used to remove every fenced block,
 * so an answer that showed the code it was talking about arrived without it.
 */
export function stripToolNoise(content: string): string {
  const withoutCalls = content.replace(FENCE, (block, body: string) => (asToolCall(body) ? '' : block))
  return (asToolCall(withoutCalls) && /^\s*\{[\s\S]*\}\s*$/.test(withoutCalls) ? '' : withoutCalls).trim()
}

/**
 * The envelope a model on the text tool protocol has to produce.
 *
 * In this mode the model writes *content*, not a native tool call, which is
 * exactly the case a response format can pin down — the reply is either a valid
 * call or the sampler cannot emit it. `args` stays open on purpose: every tool
 * takes a different shape, and a union of nine schemas is a grammar big enough
 * to be its own risk.
 */
export function textToolSchema(hasIndex = true, mode: ToolMode = 'act'): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      tool: {
        type: 'string',
        enum: toolSchemasFor(hasIndex, mode).map((t) => t.function.name)
      },
      args: {
        type: 'object',
        description: 'The arguments for that tool',
        additionalProperties: true
      }
    },
    required: ['tool', 'args']
  }
}

/**
 * What the replanner has to return: a flat list of step titles, nothing else.
 *
 * An empty list is a real answer — "the rest of the plan still holds" — and
 * the prompt says so. The grammar used to demand at least one step, so every
 * failure came back with a repair step invented to fill it (checkup A16).
 */
export function planSchema(maxSteps: number): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      steps: {
        type: 'array',
        minItems: 0,
        maxItems: Math.max(1, maxSteps),
        items: { type: 'string' }
      }
    },
    required: ['steps']
  }
}

/**
 * What the triage pass has to return.
 *
 * Two fields, both tiny, and the enum is the whole point: the model is choosing
 * between answering and acting, and a grammar makes that choice unambiguous
 * rather than something to be read out of prose. `steps` stays empty when the
 * answer is just an answer.
 *
 * `maxSteps` is a ceiling, not a target — deliberately no `minItems` beyond one.
 * The old planner asked for "3 to 8 steps" and got three steps for a one-line
 * change, every time, because that is what it asked for.
 */
export function triageSchema(maxSteps: number): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['answer', 'act'] },
      steps: {
        type: 'array',
        minItems: 0,
        maxItems: Math.max(1, maxSteps),
        items: { type: 'string' }
      }
    },
    required: ['action', 'steps']
  }
}
