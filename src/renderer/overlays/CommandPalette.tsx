import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { defaultShortcuts } from '@shared/defaults'
import type { FileNode } from '@shared/types'
import { useStore } from '../state/store'
import { api } from '../lib/api'
import { Icon, useDialog } from '../components/ui'

type Group = 'actions' | 'goto' | 'chats' | 'models' | 'files'

interface Command {
  id: string
  group: Group
  label: string
  icon: string
  hint?: string
  run: () => void
}

const ORDER: Group[] = ['actions', 'goto', 'chats', 'models', 'files']

export function CommandPalette() {
  const { t } = useTranslation('overlays')
  const open = useStore((s) => s.paletteOpen)
  const conversations = useStore((s) => s.conversations)
  const models = useStore((s) => s.models)
  const tree = useStore((s) => s.tree)
  const settings = useStore((s) => s.settings)
  const platform = useStore((s) => s.platform)
  // Individual selectors, so the palette does not re-render on the hardware tick.
  const setMode = useStore((s) => s.setMode)
  const newConversation = useStore((s) => s.newConversation)
  const openConversation = useStore((s) => s.openConversation)
  const newDesign = useStore((s) => s.newDesign)
  const openProject = useStore((s) => s.openProject)
  const unloadModel = useStore((s) => s.unloadModel)
  const loadModel = useStore((s) => s.loadModel)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const ref = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLDivElement>(null)

  const close = (): void => useStore.setState({ paletteOpen: false })
  // Focus in on opening, back to wherever it was on closing, Tab kept inside.
  useDialog(ref, close, { active: open })

  useEffect(() => {
    if (open) {
      setQuery('')
      setIndex(0)
    }
  }, [open])

  const commands = useMemo<Command[]>(() => {
    // Straight from the table App.tsx implements, so the hints cannot drift from it.
    const sc = defaultShortcuts(platform === 'darwin')
    const base: Command[] = [
      { id: 'new-chat', group: 'actions', label: t('palette.newChat'), icon: 'chat-circle', hint: sc.newChat, run: () => { setMode('chat'); void newConversation() } },
      { id: 'agent', group: 'actions', label: t('palette.agent'), icon: 'terminal-window', hint: sc.agentTask, run: () => setMode('code') },
      { id: 'design', group: 'actions', label: t('palette.design'), icon: 'palette', hint: sc.newDesign, run: () => { setMode('design'); void newDesign() } },
      { id: 'switch-model', group: 'actions', label: t('palette.switchModel'), icon: 'cube', hint: sc.switchModel, run: () => useStore.setState({ modelPickerOpen: true }) },
      { id: 'open-project', group: 'actions', label: t('palette.openProject'), icon: 'folder-open', run: () => { setMode('code'); void openProject() } },
      { id: 'import-model', group: 'actions', label: t('palette.importModel'), icon: 'download-simple', run: () => void api.models.importFiles() },
      { id: 'unload', group: 'actions', label: t('palette.unload'), icon: 'eject', run: () => void unloadModel() },
      { id: 'onboarding', group: 'actions', label: t('palette.onboarding'), icon: 'arrow-counter-clockwise', run: () => useStore.setState({ onboarding: true }) },
      { id: 'models-folder', group: 'actions', label: t('palette.modelsFolder'), icon: 'folder', run: () => void api.settings.openPath(settings?.storage.modelsDir ?? '') },
      { id: 'toggle-sidebar', group: 'actions', label: t('palette.toggleSidebar'), icon: 'sidebar-simple', hint: sc.toggleSidebar, run: () => useStore.setState({ sidebarHidden: !useStore.getState().sidebarHidden }) },
      { id: 'models', group: 'goto', label: t('palette.models'), icon: 'cube', run: () => setMode('models') },
      { id: 'settings', group: 'goto', label: t('palette.settings'), icon: 'gear', hint: sc.settings, run: () => setMode('settings') }
    ]

    for (const c of conversations) {
      base.push({
        id: `chat-${c.id}`,
        group: 'chats',
        label: c.title,
        icon: 'chat-circle-text',
        hint: c.modelName ?? undefined,
        run: () => {
          setMode('chat')
          void openConversation(c.id)
        }
      })
    }

    for (const m of models) {
      base.push({
        id: `model-${m.id}`,
        group: 'models',
        label: t('palette.loadModel', { name: m.name }),
        icon: 'brain',
        hint: m.quant,
        run: () => void loadModel(m.id)
      })
    }

    // The omnibox says "chats, files, models", and files were the one it never
    // delivered. The project tree is already in the store; walking it costs
    // nothing next to the round trip that filled it.
    const files: FileNode[] = []
    const walk = (nodes: FileNode[]): void => {
      for (const node of nodes) {
        if (files.length >= 400) return
        if (node.isDir) walk(node.children ?? [])
        else files.push(node)
      }
    }
    walk(tree)

    for (const file of files) {
      base.push({
        id: `file-${file.path}`,
        group: 'files',
        label: file.relPath,
        icon: 'file',
        hint: file.gitStatus ?? undefined,
        run: () => {
          setMode('code')
          window.dispatchEvent(new CustomEvent('rorbu:open-file', { detail: file.path }))
        }
      })
    }

    return base
  }, [t, conversations, models, settings, platform, tree, setMode, newConversation, openConversation, newDesign, openProject, unloadModel, loadModel])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    // Filter, *then* cap. Slicing to twelve before matching meant an older chat
    // simply could not be found by name, however exactly you typed it.
    const matched = q
      ? commands.filter((c) => `${c.label} ${t(`palette.groups.${c.group}`)}`.toLowerCase().includes(q))
      : commands.filter((c) => c.group !== 'files').slice(0, 12)
    return [...matched].sort((a, b) => ORDER.indexOf(a.group) - ORDER.indexOf(b.group)).slice(0, 30)
  }, [commands, query, t])

  useEffect(() => {
    setIndex((i) => Math.min(i, Math.max(0, filtered.length - 1)))
  }, [filtered.length])

  // Arrowing past the bottom of the list moved the highlight out of sight;
  // the list never scrolled after it.
  const activeId = filtered[index] ? `palette-${filtered[index].id}` : undefined
  useEffect(() => {
    if (!activeId) return
    listRef.current?.querySelector(`[id="${CSS.escape(activeId)}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [activeId])

  if (!open) return null

  const runAt = (i: number): void => {
    const command = filtered[i]
    if (!command) return
    close()
    command.run()
  }

  return (
    <div className="palette-wrap" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="palette" ref={ref} role="dialog" aria-modal="true" aria-label={t('palette.label')} data-overlay>
        <div className="palette__input">
          <Icon name="magnifying-glass" />
          <input
            data-autofocus
            value={query}
            role="combobox"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-autocomplete="list"
            aria-activedescendant={activeId}
            aria-label={t('palette.label')}
            placeholder={t('palette.placeholder')}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setIndex((i) => Math.min(filtered.length - 1, i + 1))
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                setIndex((i) => Math.max(0, i - 1))
              } else if (e.key === 'Enter') {
                e.preventDefault()
                runAt(index)
              }
            }}
          />
          <kbd className="kbd">Esc</kbd>
        </div>

        <div className="palette__list" id="palette-list" role="listbox" ref={listRef} aria-label={t('palette.results')}>
          {filtered.length === 0 ? (
            <div style={{ padding: '18px', color: 'var(--muted-2)', fontSize: 12 }}>{t('palette.nothing', { query })}</div>
          ) : null}
          {filtered.map((c, i) => {
            // From the row above rather than a variable the loop reassigns: a
            // render that writes to its own locals from a callback is what the
            // React Compiler rules refuse.
            const header = c.group !== filtered[i - 1]?.group ? c.group : null
            return (
              <div key={c.id} role="presentation">
                {header ? (
                  <div className="palette__group" role="presentation">
                    {t(`palette.groups.${header}`)}
                  </div>
                ) : null}
                <div
                  id={`palette-${c.id}`}
                  role="option"
                  aria-selected={i === index}
                  className={`palette__item${i === index ? ' is-active' : ''}`}
                  onMouseEnter={() => setIndex(i)}
                  onClick={() => runAt(i)}
                >
                  <Icon name={c.icon} />
                  <span
                    style={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap'
                    }}
                  >
                    {c.label}
                  </span>
                  {c.hint ? <span className="palette__hint">{c.hint}</span> : null}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
