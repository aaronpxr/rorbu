/**
 * True while an input method is still composing — Japanese or Chinese
 * conversion, a dead-key accent on macOS. The Enter that confirms the
 * candidate arrives as an ordinary keydown, and every composer sent the
 * half-typed text on it. Chromium reports the composing state on the event;
 * keyCode 229 covers the one keydown that some IMEs send before it is set.
 */
export function isComposing(e: { nativeEvent?: { isComposing?: boolean }; isComposing?: boolean; keyCode?: number }): boolean {
  return Boolean(e.nativeEvent?.isComposing ?? e.isComposing) || e.keyCode === 229
}

/** Enter without Shift, and not the Enter that finishes an IME composition. */
export function isSendKey(e: {
  key: string
  shiftKey: boolean
  nativeEvent?: { isComposing?: boolean }
  isComposing?: boolean
  keyCode?: number
}): boolean {
  return e.key === 'Enter' && !e.shiftKey && !isComposing(e)
}
