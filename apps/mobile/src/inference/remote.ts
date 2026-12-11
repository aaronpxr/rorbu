import type { CompanionEvent } from '@shared/companion'
import type { EventBus } from '../companion/bus'
import type { CompanionClient } from '../companion/client'
import { AsyncQueue } from './queue'
import type { BackendCapabilities, ChatEvent, ChatInput, InferenceBackend } from './types'

/** The parts of the client this backend uses (so tests can hand in a fake). */
export type RemoteClient = Pick<CompanionClient, 'sendMessage' | 'stop' | 'upload'>

/**
 * Chat against the desktop. The answer does not come back on the request:
 * `POST /chats/:id/messages` answers 202 with the ids, and the text arrives on
 * the shared event stream. This backend listens to that stream for its one
 * message and turns it back into a per-request iterator.
 *
 * It subscribes *before* sending, and holds events for the chat until it knows
 * the message id: on a fast desktop `message.start` can overtake the 202.
 */
export class RemoteRorbuBackend implements InferenceBackend {
  readonly kind = 'remote' as const

  constructor(
    private readonly client: RemoteClient,
    private readonly bus: EventBus,
    private readonly caps: () => BackendCapabilities = () => ({ vision: true, persistentChats: true })
  ) {}

  capabilities(): BackendCapabilities {
    return this.caps()
  }

  chat(input: ChatInput, signal: AbortSignal): AsyncIterable<ChatEvent> {
    const queue = new AsyncQueue<ChatEvent>()
    let messageId: string | null = null
    const early: CompanionEvent[] = []
    let finished = false

    const finish = () => {
      finished = true
      unsubscribe()
      signal.removeEventListener('abort', onAbort)
      queue.end()
    }

    const handle = (event: CompanionEvent) => {
      if (finished || !('chatId' in event) || event.chatId !== input.chatId) return
      if (messageId === null) {
        early.push(event)
        return
      }
      switch (event.type) {
        case 'message.delta':
          if (event.messageId === messageId) queue.push({ type: 'content', delta: event.delta })
          break
        case 'message.reasoning':
          if (event.messageId === messageId) queue.push({ type: 'reasoning', delta: event.delta })
          break
        case 'message.done':
          if (event.message.id === messageId) {
            queue.push({ type: 'done', finishReason: event.message.finishReason ?? 'stop' })
            finish()
          }
          break
        case 'message.error':
          if (event.messageId === messageId) {
            queue.push({ type: 'error', message: event.error })
            finish()
          }
          break
        case 'chat.deleted':
          queue.push({ type: 'error', message: 'chat_deleted' })
          finish()
          break
      }
    }

    const unsubscribe = this.bus.subscribe(handle)
    const onAbort = () => {
      if (finished) return
      // Stopping is the desktop's job; the run goes on there until told.
      this.client.stop(input.chatId).catch(() => undefined)
      queue.push({ type: 'done', finishReason: 'aborted' })
      finish()
    }
    signal.addEventListener('abort', onAbort)

    const run = async () => {
      const attachmentIds: string[] = []
      for (const file of input.attachments) {
        if (signal.aborted) return
        const { attachment } = await this.client.upload(file)
        attachmentIds.push(attachment.id)
      }
      if (signal.aborted) return
      const sent = await this.client.sendMessage(input.chatId, {
        text: input.text,
        attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
        modelId: input.modelId
      })
      if (finished) return
      messageId = sent.assistantMessageId
      queue.push({ type: 'start', messageId, userMessageId: sent.userMessageId })
      for (const event of early.splice(0)) handle(event)
    }

    run().catch((e: unknown) => {
      if (finished) return
      queue.push({ type: 'error', message: e instanceof Error ? e.message : String(e) })
      finish()
    })
    if (signal.aborted) onAbort()

    return queue
  }
}
