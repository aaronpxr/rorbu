/**
 * Things a screen reader should hear that are not where the focus is: an
 * answer starting and finishing, the agent stopping to ask, a download
 * failing.
 *
 * A live region only speaks about changes to content it already held when the
 * change happened, so the regions are mounted once with the app and stay
 * (`LiveRegions`); this only swaps their text. Clearing first and writing on
 * the next frame makes the same message twice in a row be read twice.
 */
type Politeness = 'polite' | 'assertive'

const listeners = new Set<(politeness: Politeness, text: string) => void>()

export function announce(text: string, politeness: Politeness = 'polite'): void {
  for (const listener of listeners) listener(politeness, text)
}

export function onAnnounce(listener: (politeness: Politeness, text: string) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
