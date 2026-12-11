import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  type SelectHTMLAttributes
} from 'react'
import { useTranslation } from 'react-i18next'
import { onAnnounce } from '../lib/announce'

export function Icon({ name, className, style }: { name: string; className?: string; style?: React.CSSProperties }) {
  return <i className={`ph ph-${name}${className ? ` ${className}` : ''}`} style={style} aria-hidden />
}

export function Meter({ value, max, tone }: { value: number; max: number; tone?: 'warn' | 'danger' }) {
  const pct = max > 0 ? Math.min(100, Math.max(0, (value / max) * 100)) : 0
  const auto = pct > 92 ? 'danger' : pct > 78 ? 'warn' : undefined
  const level = tone ?? auto
  return (
    // The numbers next to every meter say the same thing in words.
    <span className="meter" aria-hidden>
      <span className={`meter__fill${level ? ` meter__fill--${level}` : ''}`} style={{ width: `${pct}%` }} />
    </span>
  )
}

/**
 * The label and hint of the settings row a control sits in.
 *
 * 39 settings controls had no accessible name: the row drew its label as a
 * plain div next to the control, so a screen reader announced "switch, on"
 * or "slider, 512" with nothing to say what for. Every control below picks
 * the row up and points at its label and hint.
 */
const RowContext = createContext<{ labelId: string; hintId?: string } | null>(null)

/** `aria-labelledby`/`aria-describedby` for a control inside a `Row`, unless it has its own label. */
export function useRowAria(ownLabel?: string): { 'aria-labelledby'?: string; 'aria-describedby'?: string } {
  const row = useContext(RowContext)
  if (!row) return {}
  return {
    ...(ownLabel ? {} : { 'aria-labelledby': row.labelId }),
    ...(row.hintId ? { 'aria-describedby': row.hintId } : {})
  }
}

export function Toggle({
  checked,
  onChange,
  label
}: {
  checked: boolean
  onChange: (next: boolean) => void
  label?: string
}) {
  const aria = useRowAria(label)
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      {...aria}
      className={`toggle${checked ? ' is-on' : ''}`}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  )
}

export function Row({
  label,
  hint,
  children
}: {
  label: string
  hint?: string
  children: ReactNode
}) {
  const id = useId()
  const labelId = `${id}-label`
  const hintId = hint ? `${id}-hint` : undefined
  return (
    <div className="row">
      <div className="row__text">
        <div className="row__label" id={labelId}>
          {label}
        </div>
        {hint ? (
          <div className="row__hint" id={hintId}>
            {hint}
          </div>
        ) : null}
      </div>
      <RowContext.Provider value={{ labelId, hintId }}>
        <div className="row__control">{children}</div>
      </RowContext.Provider>
    </div>
  )
}

/** A native select that takes its name from the row it sits in. */
export function Select({ className, ...props }: SelectHTMLAttributes<HTMLSelectElement>) {
  const aria = useRowAria(props['aria-label'])
  return <select className={`select${className ? ` ${className}` : ''}`} {...aria} {...props} />
}

/**
 * One choice out of a few: a radio group, so it is announced as "1 of 3,
 * selected" and arrow keys move the choice, the way the system's own
 * segmented controls work. The buttons used to be loose toggles with no
 * selected state at all.
 */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label
}: {
  value: T
  options: { value: T; label: string; disabled?: boolean; title?: string }[]
  onChange: (next: T) => void
  label?: string
}) {
  const aria = useRowAria(label)
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  const enabled = options.filter((o) => !o.disabled)

  const onKey = (e: ReactKeyboardEvent): void => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0
    if (!step || !enabled.length) return
    e.preventDefault()
    const at = enabled.findIndex((o) => o.value === value)
    const next = enabled[(at + step + enabled.length) % enabled.length]
    onChange(next.value)
    refs.current[options.indexOf(next)]?.focus()
  }

  return (
    <div className="segbtns" role="radiogroup" aria-label={label} {...aria} onKeyDown={onKey}>
      {options.map((o, i) => (
        <button
          key={o.value}
          ref={(el) => {
            refs.current[i] = el
          }}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          // One tab stop for the group; the arrows do the rest.
          tabIndex={value === o.value ? 0 : -1}
          title={o.title}
          disabled={o.disabled}
          className={value === o.value ? 'is-active' : ''}
          onClick={() => onChange(o.value)}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function Slider({
  value,
  min,
  max,
  step = 1,
  display,
  onChange,
  label
}: {
  value: number
  min: number
  max: number
  step?: number
  display: string
  onChange: (next: number) => void
  label?: string
}) {
  const aria = useRowAria(label)
  return (
    <>
      <input
        className="slider"
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        aria-label={label}
        {...aria}
        // "auto · max" or "2.0 GB" rather than the raw position.
        aria-valuetext={display}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <span className="slider-value" aria-hidden>
        {display}
      </span>
    </>
  )
}

/**
 * A row of tabs over one panel. Announced as "tab, 2 of 3, selected", one Tab
 * stop for the row, arrows between tabs — the activity panel and the design
 * preview switch were plain buttons with nothing to say which one was showing.
 * The panel itself carries `id={panelId}`, `role="tabpanel"` and
 * `aria-labelledby={`${panelId}-tab-${value}`}`.
 */
export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
  panelId,
  className,
  tabClassName
}: {
  tabs: { id: T; label: string }[]
  value: T
  onChange: (next: T) => void
  label: string
  panelId: string
  className?: string
  tabClassName?: string
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  return (
    <div
      className={className}
      role="tablist"
      aria-label={label}
      onKeyDown={(e) => {
        const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
        const edge = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : null
        if (!step && edge === null) return
        e.preventDefault()
        const at = tabs.findIndex((t) => t.id === value)
        const next = edge ?? (at + step + tabs.length) % tabs.length
        onChange(tabs[next].id)
        refs.current[next]?.focus()
      }}
    >
      {tabs.map((tab, i) => (
        <button
          key={tab.id}
          ref={(el) => {
            refs.current[i] = el
          }}
          id={`${panelId}-tab-${tab.id}`}
          role="tab"
          aria-selected={value === tab.id}
          aria-controls={panelId}
          tabIndex={value === tab.id ? 0 : -1}
          className={`${tabClassName ?? ''}${value === tab.id ? ' is-active' : ''}`.trim()}
          onClick={() => onChange(tab.id)}
        >
          {tab.label}
        </button>
      ))}
    </div>
  )
}

export function SectionHead({ label, action }: { label: string; action?: ReactNode }) {
  return (
    <div className="section-head">
      <h2 className="section-head__label">{label}</h2>
      <span className="section-head__rule" />
      {action}
    </div>
  )
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * What every overlay needs from the keyboard, in one place.
 *
 * The Modal had it; the command palette, the onboarding and the hardware
 * popover each had a part or none: Tab walked out of the onboarding into the
 * covered page, nothing gave focus back on closing, and Esc did not close the
 * popover.
 *
 * - focus moves in once, on opening — into the first field marked
 *   `data-autofocus`, else the container — and not again on re-renders (a
 *   fresh `onClose` each render used to pull it back mid-typing);
 * - Tab and Shift+Tab stay inside while `trap` is on;
 * - Esc closes, and stops there, so it does not also stop an answer;
 * - closing puts focus back where it was.
 */
export function useDialog(
  ref: RefObject<HTMLElement | null>,
  onClose: (() => void) | undefined,
  { trap = true, active = true }: { trap?: boolean; active?: boolean } = {}
): void {
  // Updated after the commit, not during render: a render React throws away
  // (StrictMode, a transition it restarts) must not leave its onClose behind.
  // Layout effects run before any key press can reach the handler below.
  const onCloseRef = useRef(onClose)
  useLayoutEffect(() => {
    onCloseRef.current = onClose
  })

  useLayoutEffect(() => {
    if (!active) return
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const root = ref.current
    if (root && !root.contains(document.activeElement)) {
      const first = root.querySelector<HTMLElement>('[data-autofocus]')
      ;(first ?? root).focus()
    }
    return () => {
      if (before?.isConnected) before.focus()
    }
  }, [active, ref])

  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent): void => {
      const root = ref.current
      if (!root) return
      if (e.key === 'Escape' && onCloseRef.current) {
        // Only the topmost overlay answers; a confirm over a dialog closes alone.
        const open = [...document.querySelectorAll('[data-overlay]')]
        if (open[open.length - 1] !== root) return
        e.stopPropagation()
        e.preventDefault()
        onCloseRef.current()
        return
      }
      if (!trap || e.key !== 'Tab') return
      const focusable = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null)
      if (!focusable.length) {
        e.preventDefault()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const at = document.activeElement
      if (!root.contains(at)) {
        e.preventDefault()
        first.focus()
      } else if (e.shiftKey && (at === first || at === root)) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && at === last) {
        e.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [active, ref, trap])
}

export function Modal({
  title,
  icon,
  onClose,
  children,
  footer,
  width,
  role = 'dialog',
  describedBy
}: {
  title: string
  icon?: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  width?: number
  /** `alertdialog` for a question that interrupts, like "delete this?". */
  role?: 'dialog' | 'alertdialog'
  /** The id of the text that says what the dialog is about. */
  describedBy?: string
}) {
  const { t } = useTranslation()
  const ref = useRef<HTMLDivElement>(null)
  const titleId = useId()
  useDialog(ref, onClose)

  return (
    <div className="modal-wrap" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="modal"
        ref={ref}
        tabIndex={-1}
        role={role}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={describedBy}
        data-overlay
        style={width ? { width } : undefined}
      >
        <div className="modal__head">
          {icon ? <Icon name={icon} style={{ color: 'var(--accent-text)' }} /> : null}
          <h2 className="modal__title" id={titleId}>
            {title}
          </h2>
          <span className="spacer" />
          <button className="icon-btn" onClick={onClose} title={t('actions.close')} aria-label={t('actions.close')}>
            <Icon name="x" />
          </button>
        </div>
        <div className="modal__body">{children}</div>
        {footer ? <div className="modal__foot">{footer}</div> : null}
      </div>
    </div>
  )
}

/**
 * The two live regions every announcement goes through. Mounted once, with the
 * app, so they already exist when there is something to say — a region that
 * appears together with its text is not read by most screen readers.
 */
export function LiveRegions() {
  const [polite, setPolite] = useState('')
  const [assertive, setAssertive] = useState('')
  useEffect(
    () =>
      onAnnounce((politeness, text) => {
        const set = politeness === 'assertive' ? setAssertive : setPolite
        set('')
        requestAnimationFrame(() => set(text))
      }),
    []
  )
  return (
    <>
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {polite}
      </div>
      <div className="sr-only" role="alert" aria-live="assertive" aria-atomic="true">
        {assertive}
      </div>
    </>
  )
}

/** Textarea that grows with its content, used by every composer in the app. */
export function useAutoGrow(ref: React.RefObject<HTMLTextAreaElement | null>, value: string, max = 220): void {
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(max, el.scrollHeight)}px`
  }, [ref, value, max])
}
