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
  const doctype = /^(?:\s*<!--[\s\S]*?-->)*\s*<!doctype[^>]*>[ \t]*\r?\n?/i.exec(rest)
  if (!doctype) return `${CSP_TAG}\n${rest}`
  const lead = doctype[0].endsWith('\n') ? doctype[0] : `${doctype[0]}\n`
  return `${lead}${CSP_TAG}\n${rest.slice(doctype[0].length)}`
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
