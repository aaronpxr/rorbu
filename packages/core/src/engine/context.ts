import type { OaiMessage } from './openaiClient'

/**
 * Keeping a prompt inside the context window.
 *
 * Chat trims whole turns off the front; the agent empties tool output in place.
 * Both are arithmetic on message sizes with no Electron and no filesystem
 * anywhere near them, which is what makes them testable — and they are the
 * reason a long conversation reaches the runtime at all rather than being
 * rejected for length.
 */

/** 3.6 chars per token tracks BPE on prose and code closely enough for a budget. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3.6)
}

/**
 * What an image costs in a prompt. A vision encoder turns it into a few hundred
 * tokens, whatever its size; counting the base64 instead made one screenshot
 * "cost" hundreds of thousands, and `fitToBudget` dropped the whole history to
 * make room for it.
 */
export const IMAGE_TOKENS = 768

/**
 * What a message costs, tool calls included. Counting only `content` missed the
 * bulk of an agent transcript: a `write_file` carries the whole file in its
 * arguments, and none of it was counted or ever trimmed.
 */
export function messageTokens(m: OaiMessage): number {
  const content =
    typeof m.content === 'string'
      ? estimateTokens(m.content)
      : m.content.reduce((n, part) => n + (part.type === 'image_url' ? IMAGE_TOKENS : estimateTokens(part.text ?? '')), 0)
  const calls = (m.tool_calls ?? []).reduce(
    (n, c) => n + estimateTokens(c.function.name) + estimateTokens(c.function.arguments ?? ''),
    0
  )
  return content + calls
}

const cost = messageTokens

/**
 * Trims from the front so the newest turns survive.
 *
 * The system prompt always stays, and so does the last turn even if it alone
 * blows the budget — better to let the runtime say so than to send nothing.
 */
export function fitToBudget(messages: OaiMessage[], budgetTokens: number): OaiMessage[] {
  if (budgetTokens <= 0) return messages

  const system = messages[0]?.role === 'system' ? messages.slice(0, 1) : []
  const rest = messages.slice(system.length)

  let used = system.reduce((n, m) => n + cost(m), 0)
  const kept: OaiMessage[] = []
  for (let i = rest.length - 1; i >= 0; i--) {
    const c = cost(rest[i])
    if (kept.length && used + c > budgetTokens) break
    used += c
    kept.unshift(rest[i])
  }
  return [...system, ...kept]
}

/** Tool-call fields worth keeping when the bulk is trimmed: what the call touched. */
const KEEP_ARGS = new Set(['path', 'pattern', 'glob', 'query', 'command'])

/**
 * A tool call's arguments with the bodies taken out. Still valid JSON, because a
 * chat template may parse it, and still saying which file it was about.
 */
function trimArguments(raw: string): string {
  let args: Record<string, unknown>
  try {
    args = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return JSON.stringify({ trimmed: `${raw.length} characters` })
  }
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args ?? {})) {
    const keep = KEEP_ARGS.has(key) && typeof value === 'string' && value.length <= 400
    out[key] = !keep && typeof value === 'string' && value.length > 200 ? `[trimmed: ${value.length} characters]` : value
  }
  return JSON.stringify(out)
}

const TRIMMED_NOTE = '[Earlier messages in this session were trimmed to fit the context window.]'

/**
 * What a recent tool result is cut down to before anything recent is emptied.
 * Enough for the head of a file or the tail of a failing test run, which is
 * what the next move usually depends on.
 */
const RECENT_FLOOR_CHARS = 1200

/**
 * Head and tail of a long text, with a line saying how much was cut between.
 *
 * Head-only clipping kept the start of a test run and threw away its end, which
 * is where the failure and the summary are.
 */
export function clipMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const head = Math.floor(maxChars * 0.6)
  const tail = maxChars - head
  const cut = text.length - head - tail
  return `${text.slice(0, head)}\n[… ${cut} characters cut to fit the context window …]\n${tail > 0 ? text.slice(-tail) : ''}`
}

/**
 * Clips a tool result to a token budget. One rule for every tool, so a read, a
 * search and a command get the same share of the window, rather than each a
 * character limit of its own that knew nothing about the window.
 */
export function clipToolOutput(text: string, maxTokens: number): string {
  return clipMiddle(text, Math.max(200, Math.floor(maxTokens * 3.6)))
}

/**
 * The room left for the transcript itself.
 *
 * The agent's budget used to be `n_ctx − 3000`. That counted neither the reply
 * each request asks room for (2400 tokens) nor the tool schemas that ride along
 * with every request (~900) — together more than the 3000 held back, so at 8k
 * the runtime refused the request outright (checkup A3). The reserve covers
 * what the estimate cannot see: template tokens around every message, and text
 * that tokenises denser than 3.6 characters a token.
 */
export function agentPromptBudget(opts: { contextLength: number; maxTokens: number; toolTokens: number }): number {
  const reserve = Math.max(256, Math.ceil(opts.contextLength * 0.08))
  return opts.contextLength - opts.maxTokens - opts.toolTokens - reserve
}

/**
 * The reply the agent asks room for. 2400 tokens is a small file in one
 * write_file; on a small window that would leave nothing for the prompt, so it
 * shrinks with the window.
 */
export function agentReplyTokens(contextLength: number): number {
  return Math.max(512, Math.min(2400, Math.floor(contextLength * 0.3)))
}

/** The share of the prompt budget one tool result may take. */
export function toolOutputTokens(promptBudget: number): number {
  return Math.max(400, Math.min(6000, Math.floor(promptBudget * 0.3)))
}

/**
 * Keeps an agent run inside the context window.
 *
 * Cheapest loss first:
 * 1. older tool output is emptied in place, which is where the bulk sits;
 * 2. the file bodies older writes and edits carried in their arguments go;
 * 3. recent tool output is cut to its head and tail, and recent call bodies go;
 * 4. whole earlier turns go, oldest first — a session is one conversation for
 *    as long as the user keeps typing, and without this it grew until the
 *    runtime refused it;
 * 5. and as a last resort recent tool output is emptied as well.
 *
 * The last six messages used to be untouchable, so one large read or test run
 * among them pushed the prompt past the window however much was trimmed before
 * it (checkup A3). Now only the system prompt, the project header and the last
 * user message are fixed — the header is capped where it is built. A turn goes
 * with every tool result that answers it, so nothing is left orphaned, and the
 * turn in progress always stays.
 *
 * Mutates in place, because the transcript is the runner's own live array.
 * Returns the estimated size afterwards, which is above `budgetTokens` only
 * when nothing more could go.
 */
export function trimTranscript(transcript: OaiMessage[], budgetTokens: number): number {
  let total = transcript.reduce((n, m) => n + cost(m), 0)
  const recent = Math.max(2, transcript.length - 6)

  const emptyTools = (from: number, to: number): void => {
    for (let i = from; i < to && total > budgetTokens; i++) {
      const m = transcript[i]
      if (m.role !== 'tool' || typeof m.content !== 'string') continue
      if (m.content.startsWith('[trimmed')) continue
      const before = cost(m)
      m.content = `[trimmed: ${m.content.length} characters of earlier tool output]`
      total -= before - cost(m)
    }
  }

  const shrinkCalls = (from: number, to: number): void => {
    for (let i = from; i < to && total > budgetTokens; i++) {
      const m = transcript[i]
      if (m.role !== 'assistant' || !m.tool_calls?.length) continue
      const before = cost(m)
      m.tool_calls = m.tool_calls.map((c) =>
        (c.function.arguments ?? '').length > 200
          ? { ...c, function: { ...c.function, arguments: trimArguments(c.function.arguments) } }
          : c
      )
      total -= before - cost(m)
    }
  }

  // 1, 2 — everything older than the recent window.
  emptyTools(2, recent)
  shrinkCalls(2, recent)

  // 3 — the recent window, cut rather than emptied.
  for (let i = recent; i < transcript.length && total > budgetTokens; i++) {
    const m = transcript[i]
    if (m.role !== 'tool' || typeof m.content !== 'string' || m.content.length <= RECENT_FLOOR_CHARS) continue
    const before = cost(m)
    m.content = clipMiddle(m.content, RECENT_FLOOR_CHARS)
    total -= before - cost(m)
  }
  shrinkCalls(recent, transcript.length)

  // 4 — whole earlier turns.
  let dropped = false
  while (total > budgetTokens) {
    const lastUser = transcript.map((m) => m.role).lastIndexOf('user')
    const first = transcript.findIndex((m, i) => i >= 2 && m.role === 'user')
    const next = transcript.findIndex((m, i) => i > first && m.role === 'user')
    if (first === -1 || next === -1 || first >= lastUser) break
    for (const m of transcript.splice(first, next - first)) total -= cost(m)
    dropped = true
  }

  // 5 — whatever tool output is left.
  emptyTools(2, transcript.length)

  const head = transcript[2]
  if (dropped && head?.role === 'user' && typeof head.content === 'string' && !head.content.startsWith(TRIMMED_NOTE)) {
    const before = cost(head)
    head.content = `${TRIMMED_NOTE}\n\n${head.content}`
    total += cost(head) - before
  }
  return total
}
