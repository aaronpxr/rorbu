import type {
  CompanionAgent,
  CompanionChat,
  CompanionChatSummary,
  CompanionEngine,
  CompanionEvent,
  CompanionMessage,
  DesktopInfo
} from '@shared/companion'

/**
 * The desktop's state as the phone mirrors it, and how each event changes it.
 * Pure, so it is tested on its own; the zustand store only holds the result.
 */

export interface CompanionData {
  desktop: DesktopInfo | null
  engine: CompanionEngine | null
  agent: CompanionAgent | null
  /** Chat list, pinned first, then newest first. */
  chats: CompanionChatSummary[]
  /** Full chats the user has opened, by id. */
  open: Record<string, CompanionChat>
  /** Assistant messages still being generated, by chat id → message id. */
  streaming: Record<string, string>
  /** Set by `reset`: everything above may be stale until reloaded. */
  stale: boolean
}

export const emptyData: CompanionData = {
  desktop: null,
  engine: null,
  agent: null,
  chats: [],
  open: {},
  streaming: {},
  stale: false
}

export function sortChats(chats: CompanionChatSummary[]): CompanionChatSummary[] {
  return [...chats].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
}

function upsertSummary(chats: CompanionChatSummary[], chat: CompanionChatSummary): CompanionChatSummary[] {
  return sortChats([...chats.filter((c) => c.id !== chat.id), chat])
}

function withMessage(chat: CompanionChat, id: string, change: (m: CompanionMessage) => CompanionMessage): CompanionChat {
  const index = chat.messages.findIndex((m) => m.id === id)
  if (index === -1) {
    // A delta for a message whose start we missed (we resumed mid-answer):
    // start it here rather than dropping text the user is waiting for.
    const fresh = change({ id, role: 'assistant', content: '', createdAt: Date.now() })
    return { ...chat, messages: [...chat.messages, fresh] }
  }
  const messages = chat.messages.slice()
  messages[index] = change(messages[index])
  return { ...chat, messages }
}

function updateOpen(data: CompanionData, chatId: string, change: (c: CompanionChat) => CompanionChat): CompanionData {
  const chat = data.open[chatId]
  // Chats the user has not opened only track their summary; their messages
  // are fetched when opened.
  if (!chat) return data
  return { ...data, open: { ...data.open, [chatId]: change(chat) } }
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

/**
 * A delta the snapshot from `GET /chats/:id` already holds: the contract says
 * the snapshot is good up to its `seq`, so anything at or below it for the
 * same message would be added twice.
 */
function inSnapshot(chat: CompanionChat | undefined, messageId: string, seq: number): boolean {
  return Boolean(chat?.streaming && chat.streaming.messageId === messageId && seq <= chat.streaming.seq)
}

function withoutSnapshot(chat: CompanionChat): CompanionChat {
  if (!chat.streaming) return chat
  const { streaming: _streaming, ...rest } = chat
  return rest
}

export function applyEvent(data: CompanionData, event: CompanionEvent): CompanionData {
  switch (event.type) {
    case 'hello':
      return { ...data, desktop: event.desktop, engine: event.engine, agent: event.agent }
    case 'engine':
      return { ...data, engine: event.engine }
    case 'agent':
      return { ...data, agent: event.agent }
    case 'chat.updated': {
      const next = { ...data, chats: upsertSummary(data.chats, event.chat) }
      return updateOpen(next, event.chat.id, (c) => ({ ...c, ...event.chat, messages: c.messages }))
    }
    case 'chat.deleted':
      return {
        ...data,
        chats: data.chats.filter((c) => c.id !== event.chatId),
        open: withoutKey(data.open, event.chatId),
        streaming: withoutKey(data.streaming, event.chatId)
      }
    case 'message.user':
      // Typed here, on another phone or on the desktop. An id the chat already
      // has is our own message (added when the desktop accepted it) or a turn
      // edited on the desktop; an edit drops everything after it, as there.
      return updateOpen(data, event.chatId, (c) => {
        const at = c.messages.findIndex((m) => m.id === event.message.id)
        if (at === -1) return { ...c, messages: [...c.messages, event.message] }
        return { ...c, messages: [...c.messages.slice(0, at), event.message] }
      })
    case 'message.start': {
      const next = { ...data, streaming: { ...data.streaming, [event.chatId]: event.messageId } }
      return updateOpen(next, event.chatId, (c) => withMessage(c, event.messageId, (m) => m))
    }
    case 'message.delta': {
      if (inSnapshot(data.open[event.chatId], event.messageId, event.seq)) return data
      const next = { ...data, streaming: { ...data.streaming, [event.chatId]: event.messageId } }
      return updateOpen(next, event.chatId, (c) => withMessage(c, event.messageId, (m) => ({ ...m, content: m.content + event.delta })))
    }
    case 'message.reasoning': {
      if (inSnapshot(data.open[event.chatId], event.messageId, event.seq)) return data
      const next = { ...data, streaming: { ...data.streaming, [event.chatId]: event.messageId } }
      return updateOpen(next, event.chatId, (c) =>
        withMessage(c, event.messageId, (m) => ({ ...m, reasoning: (m.reasoning ?? '') + event.delta }))
      )
    }
    case 'message.done': {
      const next = { ...data, streaming: withoutKey(data.streaming, event.chatId) }
      // The final message replaces whatever the deltas built: it is the
      // desktop's record, and it is complete even if a delta went missing.
      return updateOpen(next, event.chatId, (c) => withMessage(withoutSnapshot(c), event.message.id, () => event.message))
    }
    case 'message.error': {
      const next = { ...data, streaming: withoutKey(data.streaming, event.chatId) }
      return updateOpen(next, event.chatId, (c) => withMessage(withoutSnapshot(c), event.messageId, (m) => ({ ...m, error: event.error })))
    }
    case 'reset':
      return { ...data, stale: true }
  }
}

/** The user's own message, shown as soon as the desktop has accepted it. */
export function addOwnMessage(data: CompanionData, chatId: string, message: CompanionMessage): CompanionData {
  return updateOpen(data, chatId, (c) => (c.messages.some((m) => m.id === message.id) ? c : { ...c, messages: [...c.messages, message] }))
}

/**
 * A chat as `GET /chats/:id` returned it. Opened mid-answer, it carries the
 * text so far in `streaming`: that becomes the answer's message, and the
 * snapshot stays on the chat until the answer ends so the deltas it already
 * holds are not added again.
 */
export function setOpenChat(data: CompanionData, chat: CompanionChat): CompanionData {
  const { messages: _messages, streaming: live, ...summary } = chat
  let open = chat
  let streaming = data.streaming
  if (live && !chat.messages.some((m) => m.id === live.messageId)) {
    const partial: CompanionMessage = {
      id: live.messageId,
      role: 'assistant',
      content: live.content,
      ...(live.reasoning ? { reasoning: live.reasoning } : {}),
      createdAt: Date.now()
    }
    open = { ...chat, messages: [...chat.messages, partial] }
    streaming = { ...streaming, [chat.id]: live.messageId }
  } else if (live) {
    open = withoutSnapshot(chat)
  }
  return { ...data, open: { ...data.open, [chat.id]: open }, streaming, chats: upsertSummary(data.chats, summary), stale: data.stale }
}
