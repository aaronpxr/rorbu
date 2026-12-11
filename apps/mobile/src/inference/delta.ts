/**
 * llama.rn reports both the raw token and the parsed text so far
 * (`content`, `reasoning_content`) on every callback. The parsed text is what
 * we want — it has the reasoning split off and template markers removed — but
 * it is accumulated, so the delta is the new tail. When the parser rewrites
 * earlier text (it can, once a closing tag arrives), there is no clean tail;
 * then the caller gets `null` and should replace the whole text.
 */
export function deltaFrom(previous: string, next: string): string | null {
  if (next.startsWith(previous)) return next.slice(previous.length)
  return null
}
