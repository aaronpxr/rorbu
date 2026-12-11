import { File, Paths } from 'expo-file-system'
import { create } from 'zustand'
import type { CompanionMessage } from '@shared/companion'

/**
 * Chats that run on the phone (llama.rn). Same message shape as the
 * desktop's, so the chat screen renders both the same way. Saved as one JSON
 * file after each finished answer; the sync concept (README, Teil 3) moves
 * this to SQLite with per-message `updatedAt`.
 */

export interface LocalChat {
  id: string
  title: string
  updatedAt: number
  messages: CompanionMessage[]
  streamingId: string | null
}

interface LocalChatsStore {
  chats: Record<string, LocalChat>
}

export const useLocalChats = create<LocalChatsStore>(() => ({ chats: {} }))

export const LOCAL_PREFIX = 'local:'

function file(): File {
  return new File(Paths.document, 'local-chats.json')
}

export function loadLocalChats(): void {
  try {
    const f = file()
    if (!f.exists) return
    const chats = JSON.parse(f.textSync()) as Record<string, LocalChat>
    for (const chat of Object.values(chats)) chat.streamingId = null
    useLocalChats.setState({ chats })
  } catch (e) {
    console.warn('local chats unreadable', e)
  }
}

function save(): void {
  file()
    .write(JSON.stringify(useLocalChats.getState().chats))
    .catch((e: unknown) => console.warn('local chats not saved', e))
}

export function newLocalChat(): string {
  const id = `${LOCAL_PREFIX}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  useLocalChats.setState((s) => ({ chats: { ...s.chats, [id]: { id, title: '', updatedAt: Date.now(), messages: [], streamingId: null } } }))
  return id
}

export function updateLocalChat(id: string, change: (chat: LocalChat) => LocalChat, persist = false): void {
  useLocalChats.setState((s) => {
    const chat = s.chats[id]
    return chat ? { chats: { ...s.chats, [id]: change(chat) } } : s
  })
  if (persist) save()
}

export function deleteLocalChat(id: string): void {
  useLocalChats.setState((s) => {
    const chats = { ...s.chats }
    delete chats[id]
    return { chats }
  })
  save()
}
