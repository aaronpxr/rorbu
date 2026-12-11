import { useTranslation } from 'react-i18next'
import { defaultShortcuts } from '@shared/defaults'
import { useStore } from '../state/store'
import { Icon } from './ui'

export function Titlebar() {
  const { t } = useTranslation()
  const platform = useStore((s) => s.platform)
  const engine = useStore((s) => s.engine)
  const settings = useStore((s) => s.settings)
  const hwOpen = useStore((s) => s.hwOpen)
  // From the app itself. A version typed in here as the fallback drifted at the
  // next release and showed the old number until the real one arrived (L8).
  const version = useStore((s) => s.appInfo?.version)

  const isMac = platform === 'darwin'
  const offline = settings?.privacy.offlineMode ?? false
  const busy = engine?.status === 'generating' || engine?.status === 'loading' || engine?.status === 'starting'
  const dotClass = busy ? ' hw-chip__dot--busy' : engine?.status === 'ready' ? '' : ' hw-chip__dot--off'

  const shortcut = defaultShortcuts(isMac).palette

  return (
    // Windows and Linux: the system draws its own window buttons over the right
    // end of this bar (Window Controls Overlay), so the page no longer draws
    // any and keeps that corner free instead.
    <header className={`titlebar${isMac ? ' titlebar--mac' : ' titlebar--overlay'}`}>
      <div className="titlebar__brand">
        <div className="brand-mark" aria-hidden>
          <Icon name="diamond" />
        </div>
        <span className="brand-name">Rorbu</span>
        {version ? <span className="titlebar__version">{version}</span> : null}
      </div>

      <div className="titlebar__center">
        <button
          className="omnibox"
          aria-haspopup="dialog"
          aria-keyshortcuts={isMac ? 'Meta+K' : 'Control+K'}
          onClick={() => useStore.setState({ paletteOpen: true })}
        >
          <Icon name="magnifying-glass" style={{ fontSize: 12 }} />
          <span className="omnibox__label">{t('titlebar.search')}</span>
          <kbd className="omnibox__key">{shortcut}</kbd>
        </button>
      </div>

      <div className="titlebar__right">
        <button
          className="hw-chip"
          aria-haspopup="dialog"
          aria-expanded={hwOpen}
          aria-controls={hwOpen ? 'hardware-popover' : undefined}
          aria-label={`${offline ? t('titlebar.localOffline') : t('titlebar.local')} – ${t('titlebar.hardware')}`}
          onClick={() => useStore.setState({ hwOpen: !hwOpen })}
          title={offline ? t('titlebar.offlineHint') : t('titlebar.localHint')}
        >
          <span className={`hw-chip__dot${dotClass}`} />
          {/* Inference is local either way — there is no cloud provider in this
              app at all. The only thing offline mode changes is whether the
              model catalogue and the runtime installer may reach the network. */}
          <span>{offline ? t('titlebar.localOffline') : t('titlebar.local')}</span>
        </button>
      </div>
    </header>
  )
}
