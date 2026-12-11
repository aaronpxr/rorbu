import { marked, type Tokens } from 'marked'
import DOMPurify from 'dompurify'
import hljs from './highlight'
import { safeHref } from '@shared/links'
import { i18n } from '../i18n'

const ICONS: Record<string, string> = {
  ts: 'ph-file-ts',
  tsx: 'ph-file-tsx',
  js: 'ph-file-js',
  jsx: 'ph-file-jsx',
  py: 'ph-file-py',
  css: 'ph-file-css',
  html: 'ph-file-html',
  json: 'ph-brackets-curly',
  sh: 'ph-terminal-window',
  bash: 'ph-terminal-window',
  zsh: 'ph-terminal-window',
  sql: 'ph-database',
  md: 'ph-file-text',
  rs: 'ph-file-code',
  go: 'ph-file-code'
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
}

/**
 * Languages worth guessing between. highlightAuto() otherwise scores the text
 * against every language in the common bundle, which is the bulk of the cost of
 * rendering a code block.
 */
const AUTO_SUBSET = [
  'typescript', 'javascript', 'python', 'bash', 'json', 'css', 'html',
  'rust', 'go', 'java', 'sql', 'yaml', 'markdown', 'xml'
]

const renderer = new marked.Renderer()

renderer.code = ({ text, lang }: Tokens.Code): string => {
  const language = (lang ?? '').trim().split(/\s+/)[0]
  let body: string
  try {
    body = language && hljs.getLanguage(language)
      ? hljs.highlight(text, { language, ignoreIllegals: true }).value
      : hljs.highlightAuto(text, AUTO_SUBSET).value
  } catch {
    body = escapeHtml(text)
  }
  const icon = ICONS[language] ?? 'ph-code'
  const label = language || i18n.t('markdown.code')
  const copy = escapeHtml(i18n.t('markdown.copy'))
  return `<div class="code-block"><div class="code-block__head"><i class="ph ${icon}"></i><span>${escapeHtml(
    label
  )}</span><button class="code-block__copy" data-copy type="button" title="${copy}" aria-label="${copy}"><i class="ph ph-copy" aria-hidden="true"></i></button></div><pre><code class="hljs">${body}</code></pre></div>`
}

renderer.link = ({ href, title, tokens }: Tokens.Link): string => {
  const text = renderer.parser.parseInline(tokens)
  const safe = safeHref(href)
  return `<a href="${escapeHtml(safe)}" title="${escapeHtml(title ?? '')}" data-external>${text}</a>`
}

marked.setOptions({ renderer, gfm: true, breaks: true })

export function renderMarkdown(text: string): string {
  const html = marked.parse(text ?? '', { async: false }) as string
  return DOMPurify.sanitize(html, {
    ADD_ATTR: ['data-copy', 'data-external', 'target'],
    FORBID_TAGS: ['style', 'iframe', 'object', 'embed', 'form', 'input'],
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'style']
  })
}

/** Wires the copy buttons and external links inside a rendered markdown block. */
export function bindMarkdownEvents(root: HTMLElement, openExternal: (url: string) => void): () => void {
  const onClick = (event: MouseEvent): void => {
    const target = event.target as HTMLElement
    const copy = target.closest('[data-copy]')
    if (copy) {
      const pre = copy.closest('.code-block')?.querySelector('code')
      if (pre?.textContent) {
        void navigator.clipboard.writeText(pre.textContent)
        const icon = copy.querySelector('i')
        if (icon) {
          icon.className = 'ph ph-check'
          setTimeout(() => {
            icon.className = 'ph ph-copy'
          }, 1200)
        }
      }
      return
    }
    const link = target.closest('a[data-external]') as HTMLAnchorElement | null
    if (link) {
      event.preventDefault()
      openExternal(link.href)
    }
  }
  root.addEventListener('click', onClick)
  return () => root.removeEventListener('click', onClick)
}
