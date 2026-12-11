import { createHash } from 'node:crypto'
import type { OaiMessage } from '@core/engine/openaiClient'
import { IMAGE_TOKENS } from '@core/engine/context'

/**
 * How much of a conversation fits in the context window, for the chat.
 *
 * Two things made long chats lose their history. The whole `maxTokens` was
 * held back for the answer — the slider goes to 32 768, and at high settings
 * three of 39 messages went out, with nothing to say so. And the estimate of
 * 3.6 characters per token is right for English and code but two to three
 * times too low for Chinese, Japanese and Korean, where a token is about one
 * character: a CJK conversation overflowed the window the runtime then refused.
 */

/** Han, kana, Hangul and the full-width forms — roughly one token per character in every common tokenizer. */
const WIDE = /[ᄀ-ᇿ⺀-鿿가-힯豈-﫿＀-￯]|[\ud840-\ud87f][\udc00-\udfff]/g

/** Tokens a text costs: one per CJK character, 3.6 characters per token for the rest. */
export function estimateChatTokens(text: string): number {
  if (!text) return 0
  const wide = text.match(WIDE) ?? []
  // A surrogate pair is two UTF-16 units for one character.
  const wideUnits = wide.reduce((n, ch) => n + ch.length, 0)
  return wide.length + Math.ceil((text.length - wideUnits) / 3.6)
}

/** Every turn carries a few tokens of template around it. */
const TURN_OVERHEAD = 4

function messageCost(m: OaiMessage): number {
  const content =
    typeof m.content === 'string'
      ? estimateChatTokens(m.content)
      : m.content.reduce((n, part) => n + (part.type === 'image_url' ? IMAGE_TOKENS : estimateChatTokens(part.text ?? '')), 0)
  return content + TURN_OVERHEAD
}

/** What a whole prompt costs, by the same estimate. */
export function promptCost(messages: OaiMessage[]): number {
  return messages.reduce((n, m) => n + messageCost(m), 0)
}

/**
 * What to hold back for the answer. Never more than a quarter of the window:
 * an answer longer than that is rare, and when it happens the runtime stops
 * at the limit and says so (`finish_reason: length`). Holding back the full
 * setting threw away the history every answer needs, every time.
 */
export function answerReserve(maxTokens: number, contextWindow: number): number {
  const ceiling = Math.max(1024, Math.floor(contextWindow / 4))
  return Math.max(256, Math.min(maxTokens, ceiling))
}

/**
 * Trims whole turns from the front so the newest survive, with the system
 * prompt always kept, and the last turn kept even when it alone is too long —
 * better the runtime says so than nothing is sent. Returns how many turns were
 * left out, so the caller can say so.
 */
export function fitChat(
  messages: OaiMessage[],
  budgetTokens: number,
  cost: (m: OaiMessage, index: number) => number = messageCost
): { messages: OaiMessage[]; dropped: number; promptTokens: number } {
  const system = messages[0]?.role === 'system' ? messages.slice(0, 1) : []
  const rest = messages.slice(system.length)
  let used = system.reduce((n, m, i) => n + cost(m, i), 0)
  const kept: OaiMessage[] = []
  const keptCosts: number[] = []
  for (let i = rest.length - 1; i >= 0; i--) {
    const c = cost(rest[i], i + system.length)
    if (kept.length && used + c > budgetTokens) break
    used += c
    kept.unshift(rest[i])
    keptCosts.unshift(c)
  }
  // A history that now starts with an answer reads to some templates as a
  // conversation the assistant opened, and Gemma's refuses it outright.
  while (kept.length > 1 && kept[0].role === 'assistant') {
    kept.shift()
    used -= keptCosts.shift()!
  }
  return { messages: [...system, ...kept], dropped: rest.length - kept.length, promptTokens: used }
}

/* ------------------------------------------------------------ exact counts */

/**
 * Counts one text exactly, or answers `null` when it cannot. The count is of
 * the text alone; the template around a turn is still `TURN_OVERHEAD`.
 */
export type CountTokens = (text: string, signal: AbortSignal) => Promise<number | null>

/**
 * Below this share of the budget the estimate decides alone. The estimate is
 * close for English and CJK but runs 20–40 % low for German or code, so a chat
 * well short of the window can still overflow it; above this line the
 * trimming is worth counting properly.
 */
export const EXACT_FROM = 0.6
/** The longest the counting may hold up a reply before the estimate stands in. */
export const EXACT_DEADLINE_MS = 1500
/** Requests to the runtime at once while counting. */
const PARALLEL = 4

/**
 * `fitChat` with exact counts from the runtime where they matter.
 *
 * The estimate decides while the conversation is clearly inside the window.
 * Near the limit each turn is counted by the runtime's own tokenizer, newest
 * first and only until the budget is spent, so a long chat costs requests for
 * the turns that can still go in, not for all of them — and with the cache in
 * `tokenCounter`, a turn is counted once, not once per reply. Whatever is not
 * counted by the deadline, or cannot be, falls back to the estimate.
 */
export async function fitChatExact(
  messages: OaiMessage[],
  budgetTokens: number,
  count: CountTokens,
  opts: { deadlineMs?: number; signal?: AbortSignal } = {}
): Promise<{ messages: OaiMessage[]; dropped: number; promptTokens: number; exact: boolean }> {
  const estimated = promptCost(messages)
  if (estimated < budgetTokens * EXACT_FROM) return { ...fitChat(messages, budgetTokens), exact: false }

  const deadline = AbortSignal.timeout(opts.deadlineMs ?? EXACT_DEADLINE_MS)
  const signal = opts.signal ? AbortSignal.any([deadline, opts.signal]) : deadline
  const exact = new Map<number, number>()
  const costOf = async (m: OaiMessage): Promise<number | null> => {
    const parts = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content
    let n = TURN_OVERHEAD
    for (const part of parts) {
      if (part.type === 'image_url') {
        n += IMAGE_TOKENS
        continue
      }
      const counted = part.text ? await count(part.text, signal) : 0
      if (counted === null) return null
      n += counted
    }
    return n
  }

  // The system prompt, then the turns from the newest back, until the
  // counted ones alone fill the budget.
  const order = messages.map((_, i) => i)
  const head = messages[0]?.role === 'system' ? order.splice(0, 1) : []
  const queue = [...head, ...order.reverse()]
  let used = 0
  let failed = false
  while (queue.length && used <= budgetTokens && !failed && !signal.aborted) {
    const batch = queue.splice(0, PARALLEL)
    const counts = await Promise.all(batch.map((i) => costOf(messages[i]).catch(() => null)))
    batch.forEach((i, k) => {
      const c = counts[k]
      if (c === null) failed = true
      else {
        exact.set(i, c)
        used += c
      }
    })
  }

  const fitted = fitChat(messages, budgetTokens, (m, i) => exact.get(i) ?? messageCost(m))
  return { ...fitted, exact: exact.size > 0 }
}

/** Counts per model and text, so a turn is sent to the tokenizer once. */
const countCache = new Map<string, number>()
const CACHE_LIMIT = 4000
/** Endpoints that answered `/tokenize` with an error: not asked again. */
const noTokenize = new Set<string>()

/**
 * Exact counts from llama-server's `/tokenize`, cached per model and text.
 *
 * Only for Rorbu's own llama.cpp runtime: Ollama and other OpenAI-compatible
 * servers have no such route, and one that answers with an error is not asked
 * again until the app restarts.
 */
export function tokenCounter(endpoint: string, model: string): CountTokens {
  const base = endpoint.replace(/\/+$/, '')
  return async (text, signal) => {
    if (noTokenize.has(base)) return null
    const key = `${model}\0${createHash('sha1').update(text).digest('base64')}`
    const hit = countCache.get(key)
    if (hit !== undefined) {
      // Refresh its place, so the cache drops the turns of chats long closed first.
      countCache.delete(key)
      countCache.set(key, hit)
      return hit
    }
    let res: Response
    try {
      res = await fetch(`${base}/tokenize`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text, add_special: false }),
        signal
      })
    } catch {
      return null
    }
    if (!res.ok) {
      noTokenize.add(base)
      return null
    }
    const body = (await res.json().catch(() => null)) as { tokens?: unknown[] } | null
    if (!Array.isArray(body?.tokens)) {
      noTokenize.add(base)
      return null
    }
    const n = body.tokens.length
    countCache.set(key, n)
    if (countCache.size > CACHE_LIMIT) countCache.delete(countCache.keys().next().value!)
    return n
  }
}
