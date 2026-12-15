/**
 * The content security policy the design preview runs under.
 *
 * The design agent is told to emit a self-contained document, but the preview
 * has to hold to that whether or not the model listened — and regex-stripping
 * remote references out of HTML will always miss something. `default-src 'none'`
 * means a generated page cannot reach the network at all, however it phrases the
 * request. Inline style and script stay allowed: that is what the design *is*.
 */
export const PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
  "img-src data: blob:; font-src data:; form-action 'none'; base-uri 'none'"

const CSP_TAG = `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">`

/**
 * Puts the policy at the very top of `html`, ahead of everything a meta CSP is
 * meant to govern — it only applies to what the parser meets *after* it.
 *
 * It used to step aside whenever the page already carried a CSP meta, on the
 * theory that one was ours. A model that wrote its own permissive policy
 * (`default-src *`) therefore switched the network block off entirely. Now ours
 * always goes first: browsers enforce every policy they are given, so a second
 * one from the model can only narrow what is allowed, never widen it.
 *
 * Placed straight after the doctype rather than inside `<head>`: a `<link>` or a
 * `<script>` ahead of the head, or a page with `<header>` but no head at all,
 * all used to load before the policy existed. A `<meta>` there is parsed into an
 * implied head, so the document renders the same.
 *
 * Applied both when a version is saved and again when one is rendered, so
 * designs written before this existed are covered too; a copy of our own tag
 * anywhere else is taken out first, so applying it twice changes nothing.
 */
export function withPreviewCsp(html: string): string {
  if (!html.trim()) return html
  const rest = html.split(`${CSP_TAG}\n`).join('').split(CSP_TAG).join('')
  // Anything ahead of the doctype other than comments drops the page into
  // quirks mode, so the policy goes after it — never in front of it.
  const end = endOfDoctype(rest)
  if (end === null) return `${CSP_TAG}\n${rest}`
  const doctype = rest.slice(0, end)
  return `${doctype}${doctype.endsWith('\n') ? '' : '\n'}${CSP_TAG}\n${rest.slice(end)}`
}

/**
 * Where the doctype ends, its line break included, or null when the page does
 * not open with one. Only comments and whitespace may come before it.
 *
 * One step per comment rather than one regex over all of them: that regex could
 * split a run of comments in exponentially many ways, and a page opening with
 * thirty of them and no doctype froze the app.
 *
 * Comments and whitespace are read the way the HTML parser reads them: `<!-->`
 * and `<!--->` are complete comments, `--!>` ends one too, and a no-break space
 * is text. Taking a comment to be longer than the browser does would put the
 * policy behind markup that has already loaded.
 */
function endOfDoctype(html: string): number | null {
  const open = /[\t\n\f\r ]*<!--(-?>)?/y
  const close = /--!?>/g
  let at = 0
  for (;;) {
    open.lastIndex = at
    const comment = open.exec(html)
    if (!comment) break
    at = open.lastIndex
    if (comment[1]) continue
    close.lastIndex = at
    if (!close.exec(html)) return null
    at = close.lastIndex
  }
  const doctype = /[\t\n\f\r ]*<!doctype[^>]*>[ \t]*\r?\n?/iy
  doctype.lastIndex = at
  return doctype.test(html) ? doctype.lastIndex : null
}

/**
 * Takes the policy back off, for a page that is leaving the preview.
 *
 * The CSP is a property of the frame the design runs in here, not of the design
 * — it is what stops a generated page reaching the network inside Rorbu.
 * Exporting it into someone's project ships them a document with
 * `default-src 'none'` welded into its head, which quietly breaks the first
 * image or font they add and gives no hint why.
 */
export function stripPreviewCsp(html: string): string {
  return html.replace(
    /[ \t]*<meta\s+http-equiv="Content-Security-Policy"[^>]*>\n?/gi,
    ''
  )
}
