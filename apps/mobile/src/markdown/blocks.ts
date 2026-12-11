import { Lexer, type Token, type Tokens } from 'marked'

/**
 * Markdown to a small block model that the chat renders with plain React
 * Native views. No HTML step and no WebView: raw HTML in a model's answer is
 * shown as text, so an answer cannot run script or load remote images on the
 * phone. Images become links for the same reason.
 *
 * Kept free of React Native so it can be tested in Node.
 */

export type Inline =
  | { type: 'text'; text: string }
  | { type: 'strong'; children: Inline[] }
  | { type: 'em'; children: Inline[] }
  | { type: 'del'; children: Inline[] }
  | { type: 'code'; text: string }
  | { type: 'link'; href: string; children: Inline[] }
  | { type: 'br' }

export type Block =
  | { type: 'heading'; level: number; inlines: Inline[] }
  | { type: 'paragraph'; inlines: Inline[] }
  | { type: 'code'; lang: string; text: string }
  | { type: 'list'; ordered: boolean; start: number; items: Block[][] }
  | { type: 'quote'; blocks: Block[] }
  | { type: 'table'; header: Inline[][]; rows: Inline[][][] }
  | { type: 'hr' }

/** Only links a phone should open from a chat answer. */
export function safeHref(href: string): string | null {
  const h = href.trim()
  return /^(https?:|mailto:)/i.test(h) ? h : null
}

function inlines(tokens: Token[] | undefined): Inline[] {
  const out: Inline[] = []
  for (const t of tokens ?? []) {
    switch (t.type) {
      case 'text': {
        const tt = t as Tokens.Text
        if (tt.tokens && tt.tokens.length > 0) out.push(...inlines(tt.tokens))
        else out.push({ type: 'text', text: tt.text })
        break
      }
      case 'escape':
        out.push({ type: 'text', text: (t as Tokens.Escape).text })
        break
      case 'strong':
        out.push({ type: 'strong', children: inlines((t as Tokens.Strong).tokens) })
        break
      case 'em':
        out.push({ type: 'em', children: inlines((t as Tokens.Em).tokens) })
        break
      case 'del':
        out.push({ type: 'del', children: inlines((t as Tokens.Del).tokens) })
        break
      case 'codespan':
        out.push({ type: 'code', text: (t as Tokens.Codespan).text })
        break
      case 'br':
        out.push({ type: 'br' })
        break
      case 'link': {
        const link = t as Tokens.Link
        const href = safeHref(link.href)
        const children = inlines(link.tokens)
        if (href) out.push({ type: 'link', href, children })
        else out.push(...children)
        break
      }
      case 'image': {
        const img = t as Tokens.Image
        const href = safeHref(img.href)
        const label = img.text || img.href
        out.push(href ? { type: 'link', href, children: [{ type: 'text', text: label }] } : { type: 'text', text: label })
        break
      }
      default:
        // html and anything newer: shown as written.
        out.push({ type: 'text', text: (t as { raw?: string }).raw ?? '' })
    }
  }
  return mergeText(out)
}

function mergeText(list: Inline[]): Inline[] {
  const out: Inline[] = []
  for (const item of list) {
    const last = out[out.length - 1]
    if (item.type === 'text' && last?.type === 'text') out[out.length - 1] = { type: 'text', text: last.text + item.text }
    else if (item.type !== 'text' || item.text !== '') out.push(item)
  }
  return out
}

function blocks(tokens: Token[]): Block[] {
  const out: Block[] = []
  for (const t of tokens) {
    switch (t.type) {
      case 'space':
        break
      case 'heading': {
        const h = t as Tokens.Heading
        out.push({ type: 'heading', level: h.depth, inlines: inlines(h.tokens) })
        break
      }
      case 'paragraph':
        out.push({ type: 'paragraph', inlines: inlines((t as Tokens.Paragraph).tokens) })
        break
      case 'text': {
        // Top-level text appears inside tight list items.
        const tt = t as Tokens.Text
        out.push({ type: 'paragraph', inlines: tt.tokens ? inlines(tt.tokens) : [{ type: 'text', text: tt.text }] })
        break
      }
      case 'code': {
        const c = t as Tokens.Code
        out.push({ type: 'code', lang: (c.lang ?? '').trim(), text: c.text })
        break
      }
      case 'list': {
        const l = t as Tokens.List
        out.push({
          type: 'list',
          ordered: l.ordered,
          start: typeof l.start === 'number' ? l.start : 1,
          items: l.items.map((item) => blocks(item.tokens))
        })
        break
      }
      case 'blockquote':
        out.push({ type: 'quote', blocks: blocks((t as Tokens.Blockquote).tokens) })
        break
      case 'table': {
        const table = t as Tokens.Table
        out.push({
          type: 'table',
          header: table.header.map((cell) => inlines(cell.tokens)),
          rows: table.rows.map((row) => row.map((cell) => inlines(cell.tokens)))
        })
        break
      }
      case 'hr':
        out.push({ type: 'hr' })
        break
      default:
        out.push({ type: 'paragraph', inlines: [{ type: 'text', text: (t as { raw?: string }).raw ?? '' }] })
    }
  }
  return out
}

export function parseMarkdown(source: string): Block[] {
  try {
    return blocks(Lexer.lex(source, { gfm: true }))
  } catch {
    // A half-streamed answer is not always valid markdown; never lose the text.
    return [{ type: 'paragraph', inlines: [{ type: 'text', text: source }] }]
  }
}
