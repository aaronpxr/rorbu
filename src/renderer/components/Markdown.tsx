import { useEffect, useMemo, useRef, useState } from 'react'
import { renderMarkdown, bindMarkdownEvents } from '../lib/markdown'
import { api } from '../lib/api'
import { useTranslation } from 'react-i18next'

/**
 * Holds `value` still for `ms` between updates. While a reply streams, the text
 * changes on every token and re-parsing the whole answer each time is quadratic
 * in its length — the single most expensive thing the app did while generating.
 */
function useSettled(value: string, ms: number): string {
  const [settled, setSettled] = useState(value)
  const lastRun = useRef(0)

  useEffect(() => {
    if (ms <= 0) {
      setSettled(value)
      return
    }
    const since = Date.now() - lastRun.current
    if (since >= ms) {
      lastRun.current = Date.now()
      setSettled(value)
      return
    }
    const timer = setTimeout(() => {
      lastRun.current = Date.now()
      setSettled(value)
    }, ms - since)
    return () => clearTimeout(timer)
  }, [value, ms])

  return settled
}

export function Markdown({ text, live = false }: { text: string; live?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  // ~12 fps while streaming; instant once the message is final.
  const settled = useSettled(text, live ? 80 : 0)
  // The code blocks' Copy buttons carry their label in the HTML.
  const { i18n } = useTranslation()
  const language = i18n.language
  const html = useMemo(() => (language ? renderMarkdown(settled) : ''), [settled, language])

  // The handler is delegated from the container, so it survives every re-render
  // of the content and never needs re-attaching.
  useEffect(() => bindMarkdownEvents(ref.current!, (url) => void api.app.openExternal(url)), [])

  return <div className="md" ref={ref} dangerouslySetInnerHTML={{ __html: html }} />
}
