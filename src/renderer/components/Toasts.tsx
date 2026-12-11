import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useStore, type ToastItem } from '../state/store'
import { Icon } from './ui'

const ICONS = {
  info: 'info',
  success: 'check-circle',
  warn: 'warning-circle',
  error: 'x-circle'
} as const

/** How long a toast stays when nobody is looking at it. Errors stay until dismissed. */
const LIFETIME: Record<ToastItem['kind'], number | null> = {
  info: 5000,
  success: 4500,
  warn: 8000,
  error: null
}

function Toast({ item }: { item: ToastItem }) {
  const { t } = useTranslation()
  const dismiss = useStore((s) => s.dismissToast)
  const [held, setHeld] = useState(false)
  const left = useRef(LIFETIME[item.kind])

  // The clock only runs while the toast is neither hovered nor focused: an
  // error that vanished after nine seconds took its message with it before it
  // could be read, let alone acted on.
  useEffect(() => {
    if (held || left.current === null) return
    const started = Date.now()
    const timer = setTimeout(() => dismiss(item.id), left.current)
    return () => {
      clearTimeout(timer)
      if (left.current !== null) left.current = Math.max(1000, left.current - (Date.now() - started))
    }
  }, [held, dismiss, item.id])

  return (
    <div
      className={`toast toast--${item.kind}`}
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setHeld(false)
      }}
    >
      <Icon name={ICONS[item.kind]} />
      <div style={{ minWidth: 0, flex: 1 }}>
        <div className="toast__title">{item.title}</div>
        {item.body ? <div className="toast__body">{item.body}</div> : null}
        {item.action ? (
          <button
            className="btn btn--accent toast__action"
            onClick={() => {
              item.action!.run()
              dismiss(item.id)
            }}
          >
            {item.action.label}
          </button>
        ) : null}
      </div>
      <button className="toast__close" onClick={() => dismiss(item.id)} title={t('actions.dismiss')} aria-label={t('actions.dismiss')}>
        <Icon name="x" />
      </button>
    </div>
  )
}

export function Toasts() {
  const { t } = useTranslation()
  const toasts = useStore((s) => s.toasts)

  return (
    // Always mounted, and not itself a live region: the text is read out
    // through the app-wide live regions when the toast is raised (see
    // `toast()` in the store), so a stack of four is not read four times on
    // every change.
    <section className="toasts" aria-label={t('toasts.region')}>
      {toasts.map((item) => (
        <Toast key={item.id} item={item} />
      ))}
    </section>
  )
}
