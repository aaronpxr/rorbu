import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import type { Attachment, ChatMessage, Conversation, MessageStats, StreamEvent } from '@shared/types'
import { settings } from '../store/settings'
import { engine } from '../engine/manager'
import { models } from '../models/registry'
import type { OaiMessage } from '@core/engine/openaiClient'
import { chats } from './store'
import { toPromptBlock } from '@core/chat/prompt'
import { estimateTokens } from '@core/engine/context'
import { answerReserve, fitChat, fitChatExact, tokenCounter, type CountTokens } from './budget'
import { chatModelFor } from './modelChoice'
import { keepAwake } from '../power'

interface SendInput {
  conversationId: string
  text: string
  attachments?: Attachment[]
  modelId?: string | null
  /**
   * Ids for the two new messages, for a caller that has to name them before
   * the answer exists — the companion API answers a phone with both at once.
   */
  userMessageId?: string
  assistantMessageId?: string
}

/**
 * The runtime's own tokenizer, when the model that will answer is the one
 * Rorbu's llama.cpp runtime has loaded — anything else has no `/tokenize`, or
 * a different tokenizer behind it.
 */
function exactCounter(target: string | null): CountTokens | null {
  const s = engine.state
  if (s.provider !== 'llama.cpp' || !s.endpoint || !s.modelId || s.modelId !== target) return null
  if (s.status !== 'ready' && s.status !== 'generating') return null
  return tokenCounter(s.endpoint, s.modelId)
}

/** Turns stored messages into the wire format, folding attachments into the user turn. */
function toWire(conv: Conversation, systemPrompt: string, supportsVision: boolean): OaiMessage[] {
  const out: OaiMessage[] = []
  if (systemPrompt.trim()) out.push({ role: 'system', content: systemPrompt })

  for (const m of conv.messages) {
    if (m.role === 'system') continue
    if (m.error) continue

    const files = (m.attachments ?? []).filter((a) => !a.mime.startsWith('image/'))
    // An image whose copy has gone missing has nothing left to send.
    const images = (m.attachments ?? []).filter((a) => a.mime.startsWith('image/') && a.dataUrl)
    const textBody = [...files.map(toPromptBlock), m.content].filter(Boolean).join('\n\n')

    if (m.role === 'user' && images.length && supportsVision) {
      out.push({
        role: 'user',
        content: [
          { type: 'text', text: textBody },
          ...images.map((a) => ({ type: 'image_url', image_url: { url: a.dataUrl! } }))
        ]
      })
      continue
    }

    const withImageNote =
      m.role === 'user' && images.length && !supportsVision
        ? `${textBody}\n\n(${images.length} image${images.length === 1 ? '' : 's'} attached — the loaded model can't read images.)`
        : textBody

    out.push({ role: m.role === 'tool' ? 'assistant' : m.role, content: withImageNote })
  }
  return mergeSameRole(out)
}

/**
 * Joins neighbouring turns of the same role.
 *
 * A turn stopped or failed before its first token leaves the user message
 * without an answer, and errored answers are skipped above — so the next
 * request carried `user, user`. Templates that insist on alternating roles
 * (Gemma's among them) refuse that, and every later message in the chat failed.
 */
function mergeSameRole(messages: OaiMessage[]): OaiMessage[] {
  const out: OaiMessage[] = []
  for (const m of messages) {
    const prev = out[out.length - 1]
    if (!prev || prev.role !== m.role || m.role === 'system') {
      out.push(m)
      continue
    }
    const parts = (c: OaiMessage['content']) =>
      typeof c === 'string' ? (c ? [{ type: 'text', text: c }] : []) : (c ?? [])
    out[out.length - 1] =
      typeof prev.content === 'string' && typeof m.content === 'string'
        ? { ...prev, content: [prev.content, m.content].filter(Boolean).join('\n\n') }
        : { ...prev, content: [...parts(prev.content), ...parts(m.content)] as OaiMessage['content'] }
  }
  return out
}

/**
 * A file name made from a chat title: no path separators, nothing Windows
 * refuses (`:*?"<>|`, control characters, trailing dots and spaces, device
 * names like CON), and not absurdly long.
 */
export function exportFileName(title: string): string {
  const cleaned = title
    // eslint-disable-next-line no-control-regex
    .replace(/[/\\:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
    .replace(/[. ]+$/, '')
  if (!cleaned || /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(cleaned)) return cleaned ? `chat ${cleaned}` : 'chat'
  return cleaned
}

/** What has been streamed so far of an answer still being written. */
export interface StreamedSoFar {
  messageId: string
  content: string
  reasoning: string
}

/**
 * Events, besides `changed`:
 * - `stream` (conversationId, StreamEvent): an answer as it is written.
 * - `user` (conversationId, ChatMessage): a user turn was added, or edited in
 *   place — the companion API passes it on to every paired device.
 */
class ChatService extends EventEmitter {
  private running = new Map<string, AbortController>()
  /** Per conversation, the answer being written as far as it has been streamed. */
  private streamed = new Map<string, StreamedSoFar>()

  /**
   * The answer being written in a conversation, exactly as far as `stream`
   * events have carried it — for a client that opens the chat mid-answer and
   * then follows the stream from there.
   */
  streaming(conversationId: string): StreamedSoFar | null {
    const s = this.streamed.get(conversationId)
    return s ? { ...s } : null
  }

  private track(conversationId: string, e: StreamEvent): void {
    const current = this.streamed.get(conversationId)
    if (e.type === 'start') this.streamed.set(conversationId, { messageId: e.messageId, content: '', reasoning: '' })
    else if (!current || current.messageId !== e.messageId) return
    else if (e.type === 'delta') current.content += e.delta
    else if (e.type === 'reasoning') current.reasoning += e.delta
    else this.streamed.delete(conversationId)
  }

  stop(conversationId: string): void {
    this.running.get(conversationId)?.abort()
    this.running.delete(conversationId)
  }

  /** True while an answer for this conversation is being written. */
  isRunning(conversationId: string): boolean {
    return this.running.has(conversationId)
  }

  stopAll(): void {
    for (const c of this.running.values()) c.abort()
    this.running.clear()
  }

  async send(input: SendInput): Promise<void> {
    const conv = chats.get(input.conversationId)
    if (!conv) throw new Error('That conversation is gone')

    const userMessage: ChatMessage = {
      id: input.userMessageId ?? randomUUID(),
      role: 'user',
      content: input.text,
      createdAt: Date.now(),
      attachments: input.attachments?.length ? input.attachments : undefined
    }

    const withUser = chats.save({ ...conv, messages: [...conv.messages, userMessage] })
    this.emit('changed', withUser.id)
    this.emit('user', withUser.id, userMessage)

    await this.generate(withUser.id, input.modelId, input.assistantMessageId)
  }

  /** Drops everything after `messageId` and re-runs the assistant turn. */
  async regenerate(conversationId: string, messageId?: string): Promise<void> {
    const conv = chats.get(conversationId)
    if (!conv) throw new Error('That conversation is gone')

    let messages = conv.messages
    if (messageId) {
      const idx = messages.findIndex((m) => m.id === messageId)
      if (idx >= 0) messages = messages.slice(0, idx)
    } else {
      const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant')
      if (lastAssistant) messages = messages.slice(0, messages.indexOf(lastAssistant))
    }

    const trimmed = chats.save({ ...conv, messages })
    this.emit('changed', trimmed.id)
    await this.generate(trimmed.id)
  }

  /** Rewrites a user turn in place and regenerates from there. */
  async editMessage(conversationId: string, messageId: string, text: string): Promise<void> {
    const conv = chats.get(conversationId)
    if (!conv) throw new Error('That conversation is gone')
    const idx = conv.messages.findIndex((m) => m.id === messageId)
    if (idx < 0) return
    const messages = conv.messages.slice(0, idx + 1)
    messages[idx] = { ...messages[idx], content: text }
    const next = chats.save({ ...conv, messages })
    this.emit('changed', next.id)
    this.emit('user', next.id, messages[idx])
    await this.generate(next.id)
  }

  /** The model that answers: see `chatModelFor` for why the loaded one wins. */
  private modelFor(conv: Conversation, requested?: string | null): string | null {
    return chatModelFor({
      requested,
      loaded: engine.state.modelId,
      lastUsed: settings.get().lastModelId,
      conversation: conv.modelId
    })
  }

  private async generate(conversationId: string, modelId?: string | null, assistantId: string = randomUUID()): Promise<void> {
    const conv = chats.get(conversationId)
    if (!conv) return

    this.stop(conversationId)
    const controller = new AbortController()
    this.running.set(conversationId, controller)

    const inference = { ...settings.get().inference, ...(conv.overrides ?? {}) }
    const startedAt = Date.now()
    let firstTokenAt = 0
    let content = ''
    let reasoning = ''
    let promptTokens = 0
    let completionTokens = 0
    let finishReason = ''
    /** Turns left out of the prompt to make it fit. */
    let trimmed: number

    const emit = (e: StreamEvent): void => {
      this.track(conversationId, e)
      this.emit('stream', conversationId, e)
    }
    emit({ type: 'start', messageId: assistantId })
    // A newer generation for the same chat — a second Regenerate, a reload
    // mid-answer — aborts this one and takes its place. This one must then
    // neither save its partial answer beside the new one nor clear the new
    // one's Stop handle on the way out.
    const superseded = (): boolean => {
      const current = this.running.get(conversationId)
      return current !== undefined && current !== controller
    }

    const awake = keepAwake('writing an answer')
    try {
      // Saved chats keep their images as files; the runtime needs them inline.
      const full = await chats.withImages(conv)
      const target = this.modelFor(conv, modelId)
      const model = target ? models.get(target) : undefined
      const supportsVision = model?.capabilities.includes('vision') ?? false
      const window = engine.state.contextLength || inference.contextLength
      // The answer needs room beside the prompt, but not so much that the
      // history it answers is thrown away — see `answerReserve`.
      const reserve = answerReserve(inference.maxTokens, window)
      const budget = Math.max(512, window - reserve - 256)
      const wireAll = toWire(full, inference.systemPrompt, supportsVision)
      // Near the limit, the runtime counts; see `fitChatExact`.
      const counter = exactCounter(target)
      const fitted = counter
        ? await fitChatExact(wireAll, budget, counter, { signal: controller.signal })
        : fitChat(wireAll, budget)
      const wire = fitted.messages
      trimmed = fitted.dropped
      const promptEstimate = fitted.promptTokens

      for await (const event of engine.chat({
        modelId: target,
        messages: wire,
        temperature: inference.temperature,
        topP: inference.topP,
        topK: inference.topK,
        minP: inference.minP,
        repeatPenalty: inference.repeatPenalty,
        repeatLastN: inference.repeatLastN,
        presencePenalty: inference.presencePenalty,
        frequencyPenalty: inference.frequencyPenalty,
        // As much as the setting allows and the window still has room for; a
        // hosted endpoint refuses a request whose prompt plus limit is larger
        // than its window.
        maxTokens: Math.min(inference.maxTokens, Math.max(reserve, window - promptEstimate - 256)),
        stop: inference.stopStrings,
        seed: inference.seed,
        signal: controller.signal
      })) {
        if (event.type === 'reasoning') {
          if (!firstTokenAt) firstTokenAt = Date.now()
          reasoning += event.delta
          if (inference.showReasoning) emit({ type: 'reasoning', messageId: assistantId, delta: event.delta })
        } else if (event.type === 'content') {
          if (!firstTokenAt) firstTokenAt = Date.now()
          content += event.delta
          emit({ type: 'delta', messageId: assistantId, delta: event.delta })
        } else if (event.type === 'usage') {
          promptTokens = event.promptTokens || promptTokens
          completionTokens = event.completionTokens || completionTokens
        } else if (event.type === 'done') {
          finishReason = event.finishReason
        }
      }

      const endedAt = Date.now()
      const genMs = endedAt - (firstTokenAt || startedAt)
      const outTokens = completionTokens || estimateTokens(content)
      const stats: MessageStats = {
        tokens: outTokens,
        promptTokens: promptTokens || 0,
        tokensPerSec: genMs > 0 ? Math.round((outTokens / (genMs / 1000)) * 10) / 10 : 0,
        ttftMs: (firstTokenAt || endedAt) - startedAt,
        durationMs: endedAt - startedAt,
        trimmedMessages: trimmed || undefined
      }

      // An empty answer is not an answer. It used to be saved like one: a blank
      // bubble in the thread, and an empty assistant turn in every prompt after
      // it. The usual cause is a reasoning model that spent the whole token
      // budget thinking — worth saying, since raising the limit fixes it.
      const empty = !content.trim()
      const emptyReason = !empty
        ? undefined
        : finishReason === 'length'
          ? 'The answer hit the token limit before the model wrote anything. Raise Max tokens in Settings → Inference and try again.'
          : 'The model ended its turn without writing an answer.'

      const message: ChatMessage = {
        id: assistantId,
        role: 'assistant',
        content,
        reasoning: reasoning || undefined,
        createdAt: endedAt,
        stats,
        modelId: engine.state.modelId ?? undefined,
        finishReason: finishReason || undefined,
        error: emptyReason
      }

      // The conversation can be deleted while its answer is still streaming;
      // there is then nothing to save the message into.
      const latest = chats.get(conversationId)
      if (!latest) {
        emit({ type: 'done', messageId: assistantId, content, stats })
        return
      }

      // With nothing at all to show, there is nothing to keep; the thinking of
      // a model that never got to its answer is kept, marked as failed, so
      // the user can see where the budget went.
      if (empty && !reasoning.trim()) {
        emit({ type: 'error', messageId: assistantId, error: emptyReason! })
        return
      }

      const saved = chats.save({
        ...latest,
        modelId: engine.state.modelId,
        modelName: engine.state.modelName,
        messages: [...latest.messages, message]
      })

      if (empty) emit({ type: 'error', messageId: assistantId, error: emptyReason! })
      else emit({ type: 'done', messageId: assistantId, content, stats })
      this.emit('changed', saved.id)

      if (!empty && saved.title === 'New chat') void this.autoTitle(saved.id)
    } catch (err) {
      /**
       * Stopping is not failing.
       *
       * Both came down this path and both ended on a `error` event, so pressing
       * Stop — a deliberate act, with its own button — raised a red "Generation
       * failed" toast every single time. What the user stopped is a finished
       * message: whatever arrived is kept, and the turn ends the way any other
       * turn ends.
       */
      const aborted = controller.signal.aborted
      const partial = content.trim().length > 0
      const endedAt = Date.now()

      // An empty stop is nothing at all. Saving it left a blank assistant bubble
      // in the thread for good, and put an empty assistant turn in every prompt
      // that followed it.
      const latest = chats.get(conversationId)
      if (latest && partial && !superseded()) {
        const stats: MessageStats = {
          tokens: completionTokens || estimateTokens(content),
          promptTokens: promptTokens || 0,
          tokensPerSec: 0,
          ttftMs: (firstTokenAt || endedAt) - startedAt,
          durationMs: endedAt - startedAt
        }
        const saved = chats.save({
          ...latest,
          messages: [
            ...latest.messages,
            {
              id: assistantId,
              role: 'assistant',
              content,
              reasoning: reasoning || undefined,
              createdAt: endedAt,
              stats: aborted ? stats : undefined,
              error: aborted ? undefined : (err as Error).message
            }
          ]
        })
        this.emit('changed', saved.id)
        if (aborted && saved.title === 'New chat') void this.autoTitle(saved.id)
      }

      if (aborted) emit({ type: 'done', messageId: assistantId, content, stats: undefined })
      else emit({ type: 'error', messageId: assistantId, error: (err as Error).message })
    } finally {
      awake()
      if (this.running.get(conversationId) === controller) this.running.delete(conversationId)
      // Ended without a `done` or `error` (it returns early when the chat was deleted mid-answer).
      if (this.streamed.get(conversationId)?.messageId === assistantId) this.streamed.delete(conversationId)
    }
  }

  /** Names the chat from its first exchange, the way the sidebar expects. */
  private async autoTitle(conversationId: string): Promise<void> {
    const conv = chats.get(conversationId)
    if (!conv || conv.title !== 'New chat') return
    const firstUser = conv.messages.find((m) => m.role === 'user')
    if (!firstUser) return

    const fallback = firstUser.content.replace(/\s+/g, ' ').trim().slice(0, 48)
    try {
      const res = await engine.completeOnce({
        modelId: this.modelFor(conv),
        messages: [
          {
            role: 'system',
            content:
              'Give this conversation a title of at most six words. Reply with the title alone — no quotes, no punctuation at the end.'
          },
          { role: 'user', content: firstUser.content.slice(0, 1500) }
        ],
        temperature: 0.2,
        maxTokens: 24,
        thinking: false,
        background: true
      })
      const title = res.content.replace(/^["'\s]+|["'\s.]+$/g, '').slice(0, 60)
      this.setTitleIfUnnamed(conversationId, title || fallback)
    } catch {
      this.setTitleIfUnnamed(conversationId, fallback || 'New chat')
    }
  }

  /**
   * The model takes a moment to come up with a title, and in that moment the
   * user may have named the chat themselves. Their name wins: the title used to
   * be written over whatever was there by then.
   */
  private setTitleIfUnnamed(conversationId: string, title: string): void {
    const current = chats.get(conversationId)
    if (!current || current.title !== 'New chat') return
    const next = chats.save({ ...current, title })
    this.emit('changed', next.id)
  }

  /**
   * The conversation as JSON, for moving it elsewhere or reading it with a
   * script. Images are referenced by the path of their copy, as they are stored.
   */
  exportJson(conversationId: string): string {
    const conv = chats.get(conversationId)
    if (!conv) throw new Error('That conversation is gone')
    return JSON.stringify(conv, null, 2)
  }

  exportMarkdown(conversationId: string): string {
    const conv = chats.get(conversationId)
    if (!conv) throw new Error('That conversation is gone')
    const lines = [`# ${conv.title}`, '', `_${new Date(conv.createdAt).toLocaleString()} · ${conv.modelName ?? 'local model'}_`, '']
    for (const m of conv.messages) {
      if (m.role === 'user') lines.push(`## You`, '', m.content, '')
      else if (m.role === 'assistant') {
        lines.push(`## Rorbu`, '')
        if (m.reasoning) lines.push('<details><summary>Reasoning</summary>', '', m.reasoning, '', '</details>', '')
        lines.push(m.content, '')
        if (m.finishReason === 'length') lines.push('_(cut off at the token limit)_', '')
        if (m.stats) lines.push(`_${m.stats.tokens} tok · ${m.stats.tokensPerSec} tok/s_`, '')
      }
    }
    return lines.join('\n')
  }
}

export const chatService = new ChatService()
