import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { create } from 'zustand'
import { Icon } from './ui'

export interface MenuItem {
  label: string
  icon?: string
  /** A key that does the same thing where the menu was opened, shown on the right. */
  hint?: string
  danger?: boolean
  disabled?: boolean
  run: () => void
}

interface MenuState {
  open: { x: number; y: number; items: MenuItem[]; returnTo: HTMLElement | null } | null
}

const useMenu = create<MenuState>(() => ({ open: null }))

/**
 * Opens the app's own menu for a row, a message or a file.
 *
 * Their actions were hover-only — invisible on a touch screen and found by
 * chance with a mouse. Right-click, the menu key and Shift+F10 now all lead to
 * the same list. When text is selected inside the target, the menu stays out
 * of the way and the system's own (Copy) appears instead.
 */
export function openContextMenu(e: React.MouseEvent<HTMLElement>, items: MenuItem[]): void {
  const selection = window.getSelection()?.toString().trim()
  if (selection && e.currentTarget.contains(window.getSelection()?.anchorNode ?? null)) return
  e.preventDefault()
  e.stopPropagation()
  // From the keyboard there is no pointer; put the menu under the element.
  const fromKeyboard = e.clientX === 0 && e.clientY === 0
  const rect = e.currentTarget.getBoundingClientRect()
  useMenu.setState({
    open: {
      x: fromKeyboard ? rect.left + 8 : e.clientX,
      y: fromKeyboard ? rect.bottom : e.clientY,
      items,
      returnTo: document.activeElement instanceof HTMLElement ? document.activeElement : e.currentTarget
    }
  })
}

export function ContextMenuHost() {
  const open = useMenu((s) => s.open)
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const [index, setIndex] = useState(0)

  const close = (refocus = true): void => {
    const target = useMenu.getState().open?.returnTo
    useMenu.setState({ open: null })
    if (refocus && target?.isConnected) target.focus()
  }

  // Keep it on screen: flip left or up when it would run past the edge.
  useLayoutEffect(() => {
    if (!open || !ref.current) return setPos(null)
    const { width, height } = ref.current.getBoundingClientRect()
    setPos({
      left: Math.max(4, Math.min(open.x, innerWidth - width - 4)),
      top: open.y + height > innerHeight - 4 ? Math.max(4, open.y - height) : open.y
    })
    setIndex(open.items.findIndex((i) => !i.disabled))
  }, [open])

  useEffect(() => {
    if (!open) return
    ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]')[index]?.focus()
  }, [open, index, pos])

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (!ref.current?.contains(e.target as Node)) close(false)
    }
    const onBlur = (): void => close(false)
    window.addEventListener('mousedown', onDown, true)
    window.addEventListener('blur', onBlur)
    window.addEventListener('resize', onBlur)
    return () => {
      window.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('resize', onBlur)
    }
  }, [open])

  if (!open) return null

  const enabled = open.items.map((item, i) => (item.disabled ? -1 : i)).filter((i) => i >= 0)
  const move = (step: number): void => {
    const at = enabled.indexOf(index)
    setIndex(enabled[(at + step + enabled.length) % enabled.length])
  }

  return (
    <div
      className="ctx-menu"
      ref={ref}
      role="menu"
      data-overlay
      style={pos ? { left: pos.left, top: pos.top } : { left: open.x, top: open.y, visibility: 'hidden' }}
      onKeyDown={(e) => {
        if (e.key === 'ArrowDown') move(1)
        else if (e.key === 'ArrowUp') move(-1)
        else if (e.key === 'Home') setIndex(enabled[0])
        else if (e.key === 'End') setIndex(enabled[enabled.length - 1])
        else if (e.key === 'Escape' || e.key === 'Tab') close()
        else return
        e.preventDefault()
        e.stopPropagation()
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {open.items.map((item, i) => (
        <button
          key={item.label}
          role="menuitem"
          tabIndex={i === index ? 0 : -1}
          disabled={item.disabled}
          className={`ctx-menu__item${item.danger ? ' ctx-menu__item--danger' : ''}`}
          onMouseEnter={() => !item.disabled && setIndex(i)}
          onClick={() => {
            close()
            item.run()
          }}
        >
          <Icon name={item.icon ?? 'dot'} style={item.icon ? undefined : { visibility: 'hidden' }} />
          <span>{item.label}</span>
          {item.hint ? <kbd className="ctx-menu__hint">{item.hint}</kbd> : null}
        </button>
      ))}
    </div>
  )
}
