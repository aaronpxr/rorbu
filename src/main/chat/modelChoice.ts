/**
 * Which model answers a chat message.
 *
 * Kept free of Electron and of the engine, like `engine/context.ts`, so the rule
 * can be tested directly.
 *
 * Send, Regenerate and Edit used to fall back on the model stored with the
 * conversation — the one that answered last time. The model picker, the status
 * bar and the code and design agents all go by the model that is loaded. So
 * switching to B and then writing in an older chat quietly unloaded B and loaded
 * A again: gigabytes moved, and the picker's choice did not stick.
 *
 * The loaded model wins; after an idle unload, the one last chosen; only then
 * whatever the conversation remembers.
 */
export function chatModelFor(choice: {
  /** What the caller asked for explicitly. */
  requested?: string | null
  /** What the engine has loaded right now. */
  loaded?: string | null
  /** The model last loaded, which survives an idle unload. */
  lastUsed?: string | null
  /** The model that answered this conversation last. */
  conversation?: string | null
}): string | null {
  return choice.requested || choice.loaded || choice.lastUsed || choice.conversation || null
}
