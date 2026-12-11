/**
 * Which links may leave the app.
 *
 * The renderer decides what to turn into a clickable anchor, and the main
 * process decides what `shell.openExternal` will actually open. Those are two
 * guards against the same thing — a `javascript:` or `file:` href arriving in
 * model output — and they were written separately. Sharing the rule is what
 * makes them provably agree.
 */
export function isSafeExternalHref(href: unknown): href is string {
  if (typeof href !== 'string') return false
  const trimmed = href.trim()
  // A control character inside the scheme is how `java\nscript:` slips past a
  // naive prefix test; a URL that needs one is not a URL worth opening.
  // eslint-disable-next-line no-control-regex -- the control characters are the point
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false
  return /^https?:\/\/[^\s]/i.test(trimmed)
}

/** The href to render, with anything unsafe replaced by an inert placeholder. */
export function safeHref(href: unknown): string {
  return isSafeExternalHref(href) ? href.trim() : '#'
}
