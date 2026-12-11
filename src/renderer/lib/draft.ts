import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent } from 'react'

/**
 * A text field over a setting that has to be parsed — a number, a list.
 *
 * Writing the parsed value back on every keystroke rewrote the field under the
 * cursor: a list dropped the space or newline just typed (“npm run lint” became
 * “npmrunlint” and merged into the entry above), and an emptied number field
 * saved 0 — `max_tokens: 0`, or a fixed seed instead of a random one. The field
 * keeps its own text while it is being edited and commits only what parses:
 * after a short pause, on blur, and if it goes away with an edit pending.
 */
export function useDraftField<T>(
  value: T,
  format: (value: T) => string,
  parse: (text: string) => T | null,
  commit: (value: T) => void,
  delayMs = 500
) {
  const shown = format(value)
  const [draft, setDraft] = useState(shown)
  const editing = useRef(false)
  const pending = useRef<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // After the commit rather than during render, so a render React discards
  // never becomes the one that commits. Layout effects run before the timer,
  // the blur or the unmount that read it.
  const latest = useRef({ format, parse, commit })
  useLayoutEffect(() => {
    latest.current = { format, parse, commit }
  })

  // Follow the setting while nobody is typing in the field.
  useEffect(() => {
    if (!editing.current) setDraft(shown)
  }, [shown])

  // Only refs inside, so one function serves every render and the unmount.
  const flush = useCallback((): T | null => {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
    const text = pending.current
    pending.current = null
    if (text === null) return null
    const parsed = latest.current.parse(text)
    if (parsed !== null) latest.current.commit(parsed)
    return parsed
  }, [])

  useEffect(() => () => void flush(), [flush])

  return {
    value: draft,
    onFocus: (): void => {
      editing.current = true
    },
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>): void => {
      editing.current = true
      setDraft(e.target.value)
      pending.current = e.target.value
      if (timer.current) clearTimeout(timer.current)
      timer.current = setTimeout(flush, delayMs)
    },
    onBlur: (): void => {
      editing.current = false
      const parsed = flush()
      // Show what was kept: the tidied value, or the setting as it was when
      // the text did not parse.
      setDraft(parsed !== null ? latest.current.format(parsed) : shown)
    }
  }
}

/** Parses a whole number in [min, max]; anything else keeps the old value. */
export function intIn(min: number, max: number): (text: string) => number | null {
  return (text) => {
    const trimmed = text.trim()
    if (!/^-?\d+$/.test(trimmed)) return null
    const n = Number(trimmed)
    return n >= min && n <= max ? n : null
  }
}

/** Splits a list on `separator`, dropping blanks. */
export function listOf(separator: string): (text: string) => string[] {
  return (text) =>
    text
      .split(separator)
      .map((s) => s.trim())
      .filter(Boolean)
}
