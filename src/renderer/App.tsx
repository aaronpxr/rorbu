import { lazy, Suspense, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { selectActiveStream, useStore } from './state/store'
import { api } from './lib/api'
import { Titlebar } from './components/Titlebar'
import { Rail } from './components/Rail'
import { StatusBar } from './components/StatusBar'
import { Toasts } from './components/Toasts'
import { ChatView } from './views/Chat'
import { CommandPalette } from './overlays/CommandPalette'
import { HardwarePopover } from './overlays/HardwarePopover'
import { Onboarding } from './overlays/Onboarding'
import { ModelPicker } from './overlays/ModelPicker'
import { ConfirmDialog } from './overlays/ConfirmDialog'
import { Icon, LiveRegions } from './components/ui'
import { ContextMenuHost } from './components/ContextMenu'
import { accentPalette } from './lib/accent'
import { applyLanguage } from './i18n'
import { useTheme } from './lib/theme'
import { isComposing } from './lib/keys'

const MODE_ORDER = ['chat', 'code', 'design', 'models', 'settings'] as const

// Loaded on first visit: most sessions start in the chat and never open the
// design view, and its code no longer has to be parsed before the first paint.
const CodeView = lazy(() => import('./views/Code').then((m) => ({ default: m.CodeView })))
const DesignView = lazy(() => import('./views/Design').then((m) => ({ default: m.DesignView })))
const ModelsView = lazy(() => import('./views/Models').then((m) => ({ default: m.ModelsView })))
const SettingsView = lazy(() => import('./views/Settings').then((m) => ({ default: m.SettingsView })))

/** Zoom steps the menu and the shortcuts take: up to 200 %, which WCAG asks text to survive. */
export const ZOOM_MIN = 0.85
export const ZOOM_MAX = 2

function Boot({ error, onRetry }: { error: string | null; onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <div className="app">
      <main className="empty" style={{ height: '100%' }}>
        <div>
          <div className="brand-mark" style={{ margin: '0 auto var(--s4)', width: 28, height: 28, fontSize: 15 }}>
            <Icon name={error ? 'warning' : 'diamond'} />
          </div>
          {error ? (
            <>
              <h1 className="empty__title">{t('boot.failed')}</h1>
              <p style={{ maxWidth: 460 }}>{error}</p>
              <button className="btn btn--accent" style={{ marginTop: 'var(--s4)' }} onClick={onRetry}>
                <Icon name="arrow-clockwise" />
                <span>{t('boot.tryAgain')}</span>
              </button>
            </>
          ) : (
            <div role="status">
              <h1 className="empty__title">{t('boot.starting')}</h1>
              <p>{t('boot.reading')}</p>
            </div>
          )}
        </div>
      </main>
    </div>
  )
}

/**
 * The first Tab stop. Before it, reaching the chat composer from the top took
 * 38 presses: the title bar, the rail and every row of the chat list. It puts
 * the caret in the workspace's composer when there is one, and on the
 * workspace itself otherwise.
 */
function SkipLink({ target }: { target: React.RefObject<HTMLElement | null> }) {
  const { t } = useTranslation()
  return (
    <a
      href="#main"
      className="skip-link"
      onClick={(e) => {
        e.preventDefault()
        const before = document.activeElement
        window.dispatchEvent(new Event('rorbu:focus-composer'))
        if (document.activeElement === before) target.current?.focus()
      }}
    >
      {t('skipToContent')}
    </a>
  )
}

export default function App() {
  const { t } = useTranslation()
  const mainRef = useRef<HTMLElement>(null)
  const ready = useStore((s) => s.ready)
  const mode = useStore((s) => s.mode)
  const settings = useStore((s) => s.settings)
  const init = useStore((s) => s.init)
  const bootError = useStore((s) => s.bootError)
  const sidebarHidden = useStore((s) => s.sidebarHidden)
  const retryInit = useStore((s) => s.retryInit)

  useEffect(() => {
    void init()
  }, [init])

  // Before settings arrive this follows the OS, so the boot screen is already
  // in the right scheme.
  const theme = useTheme(settings?.appearance.theme)

  // Appearance settings are applied to the document, not threaded through props.
  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])

  useEffect(() => {
    if (!settings) return
    const root = document.documentElement
    // The accent is a family of tokens, not one colour, and it is a different
    // family on light than on dark; setting only the base left most of the
    // accented surfaces on the original violet.
    for (const [token, value] of Object.entries(accentPalette(settings.appearance.accent, theme))) {
      root.style.setProperty(token, value)
    }
    // The stylesheet is px throughout, so a root font-size scaled nothing.
    void api.window.setZoom(settings.appearance.uiScale)
    document.body.classList.toggle('reduce-motion', settings.appearance.reduceMotion)
    applyLanguage(settings.appearance.language)
  }, [settings, theme])

  useEffect(() => {
    document.body.classList.toggle('sidebar-hidden', sidebarHidden)
  }, [sidebarHidden])

  useEffect(() => {
    const store = useStore.getState()

    const run = (command: string): void => {
      switch (command) {
        case 'palette':
          useStore.setState({ paletteOpen: !useStore.getState().paletteOpen })
          break
        case 'newChat':
          store.setMode('chat')
          void store.newConversation()
          break
        case 'newDesign':
          store.setMode('design')
          void store.newDesign()
          break
        case 'agentTask':
          store.setMode('code')
          // Land the caret in the composer rather than just switching tab.
          setTimeout(() => window.dispatchEvent(new Event('rorbu:focus-composer')), 0)
          break
        case 'openProject':
          store.setMode('code')
          void store.openProject()
          break
        case 'importModel':
          void api.models.importFiles()
          break
        case 'switchModel':
          useStore.setState({ modelPickerOpen: true })
          break
        case 'settings':
          store.setMode('settings')
          break
        case 'unloadModel':
          void store.unloadModel()
          break
        case 'onboarding':
          useStore.setState({ onboarding: true })
          break
        case 'benchmark':
          // Compute is the default section and holds the button; the panel has
          // to be mounted before it can hear this.
          store.setMode('settings')
          setTimeout(() => window.dispatchEvent(new Event('rorbu:run-benchmark')), 0)
          break
        case 'zoomIn':
        case 'zoomOut':
        case 'zoomReset': {
          // One owner for the zoom: the setting. The menu used to drive the
          // WebContents directly and get overwritten on the next settings change.
          const current = useStore.getState().settings?.appearance.uiScale ?? 1
          const next =
            command === 'zoomReset'
              ? 1
              : Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round((current + (command === 'zoomIn' ? 0.1 : -0.1)) * 100) / 100))
          void store.patchSettings({ appearance: { uiScale: next } })
          break
        }
        case 'toggleSidebar':
          useStore.setState({ sidebarHidden: !useStore.getState().sidebarHidden })
          break
        case 'nextMode': {
          const current = useStore.getState().mode
          const at = MODE_ORDER.indexOf(current as (typeof MODE_ORDER)[number])
          store.setMode(MODE_ORDER[(at + 1) % MODE_ORDER.length])
          break
        }
        case 'goChat':
          store.setMode('chat')
          break
        case 'goCode':
          store.setMode('code')
          break
        case 'goDesign':
          store.setMode('design')
          break
        case 'goModels':
          store.setMode('models')
          break
        default:
          break
      }
    }

    const offMenu = api.app.onMenuCommand(run)

    const onKey = (e: KeyboardEvent): void => {
      // Keys typed into an input method belong to it until it commits.
      if (isComposing(e)) return
      const mod = e.metaKey || e.ctrlKey
      const typing = ['INPUT', 'TEXTAREA'].includes((e.target as HTMLElement)?.tagName)
      const key = e.key.toLowerCase()

      if (mod && key === 'k') {
        e.preventDefault()
        run('palette')
        return
      }
      if (mod && key === 'n' && !e.shiftKey) {
        e.preventDefault()
        run('newChat')
        return
      }
      if (mod && e.shiftKey && key === 'd') {
        e.preventDefault()
        run('newDesign')
        return
      }
      if (mod && e.shiftKey && key === 't') {
        e.preventDefault()
        run('agentTask')
        return
      }
      // With Shift: ⌘M alone is Minimise on macOS, and taking it broke the
      // shortcut every Mac user has in their fingers.
      if (mod && e.shiftKey && key === 'm') {
        e.preventDefault()
        run('switchModel')
        return
      }
      if (mod && e.key === ',') {
        e.preventDefault()
        run('settings')
        return
      }
      if (mod && key === 'b' && !e.shiftKey) {
        e.preventDefault()
        run('toggleSidebar')
        return
      }
      // Ctrl+Tab, not ⌘⇥: on macOS ⌘⇥ is the OS app switcher and never reaches
      // a window, so the shortcut we advertise has to be the one that works.
      if (e.ctrlKey && e.key === 'Tab') {
        e.preventDefault()
        run('nextMode')
        return
      }
      // Ctrl+= as well as Ctrl+Plus (the menu's): on most layouts Plus needs
      // Shift, and Ctrl+= did nothing at all.
      if (mod && !e.shiftKey && !e.altKey && e.key === '=') {
        e.preventDefault()
        run('zoomIn')
        return
      }
      if (mod && key === 'l') {
        e.preventDefault()
        window.dispatchEvent(new Event('rorbu:focus-composer'))
        return
      }
      if (e.key === 'Escape') {
        const state = useStore.getState()
        if (state.paletteOpen || state.hwOpen || state.modelPickerOpen) {
          useStore.setState({ paletteOpen: false, hwOpen: false, modelPickerOpen: false })
        } else if (
          // Esc stops the answer in the chat it belongs to. Pressed to close a
          // dialog, or in the code or design view, it used to end it too.
          state.mode === 'chat' &&
          !document.querySelector('[aria-modal="true"]') &&
          selectActiveStream(state)?.active &&
          !typing
        ) {
          state.stopGeneration()
        }
      }
    }

    window.addEventListener('keydown', onKey)
    return () => {
      offMenu()
      window.removeEventListener('keydown', onKey)
    }
  }, [])

  if (!ready) return <Boot error={bootError} onRetry={() => void retryInit()} />

  return (
    <div className="app">
      <SkipLink target={mainRef} />
      <Titlebar />

      <div className="body">
        <Rail />

        {/* The workspace on screen. One landmark, so "jump to main" in a
            screen reader lands past the title bar and the rail. */}
        <main className="workspace" id="main" ref={mainRef} tabIndex={-1} aria-label={t(`modes.${mode}`)}>
          <Suspense fallback={null}>
            {mode === 'chat' ? <ChatView /> : null}
            {mode === 'code' ? <CodeView /> : null}
            {mode === 'design' ? <DesignView /> : null}
            {mode === 'models' ? <ModelsView /> : null}
            {mode === 'settings' ? <SettingsView /> : null}
          </Suspense>
        </main>

        <HardwarePopover />
        <CommandPalette />
        <ModelPicker />
        <Onboarding />
        <ConfirmDialog />
        <Toasts />
      </div>

      <StatusBar />
      <ContextMenuHost />
      <LiveRegions />
    </div>
  )
}

export { MODE_ORDER }
