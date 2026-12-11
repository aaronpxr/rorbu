/**
 * The seam the chat screen talks to, whichever machine does the work — the
 * `InferenceBackend` from section 8 of the checkup, cut to what the phone
 * needs today. The event shape follows the desktop's `ChatEvent`
 * (packages/core/src/engine/openaiClient.ts) so the shared core's port
 * (packages/core/src/ports.ts) can take it over later without another
 * translation layer.
 */

export type ChatEvent =
  /** The id under which the answer is stored (remote: the desktop's message id). */
  | { type: 'start'; messageId: string; userMessageId?: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'content'; delta: string }
  | { type: 'done'; finishReason: string }
  | { type: 'error'; message: string }

export interface ChatTurn {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface LocalAttachment {
  uri: string
  name: string
  mimeType: string
  sizeBytes: number
}

export interface ChatInput {
  chatId: string
  text: string
  /** Earlier turns. The remote backend ignores it: the desktop owns the history. */
  history: ChatTurn[]
  attachments: LocalAttachment[]
  modelId?: string | null
}

export interface BackendCapabilities {
  /** Can take images with a message. */
  vision: boolean
  /** Chats live elsewhere and survive the app (the desktop's chats). */
  persistentChats: boolean
}

export interface InferenceBackend {
  readonly kind: 'remote' | 'local'
  capabilities(): BackendCapabilities
  /** Streams one answer. Aborting the signal stops generation where it runs. */
  chat(input: ChatInput, signal: AbortSignal): AsyncIterable<ChatEvent>
}
