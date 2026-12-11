import { useTranslation } from 'react-i18next'
import type { Mode } from '@shared/types'
import { useStore } from '../state/store'
import { Icon } from './ui'

const TOP: { mode: 'chat' | 'code' | 'design'; icon: string }[] = [
  { mode: 'chat', icon: 'chat-circle' },
  { mode: 'code', icon: 'terminal-window' },
  { mode: 'design', icon: 'palette' }
]

export function Rail() {
  const { t } = useTranslation()
  const mode = useStore((s) => s.mode)
  const setMode = useStore((s) => s.setMode)
  const downloads = useStore((s) => s.downloads)
  const models = useStore((s) => s.models)

  const busyDownloads = downloads.some((d) => d.status === 'downloading' || d.status === 'queued')
  const noModels = models.length === 0
  const current = (m: Mode): 'page' | undefined => (mode === m ? 'page' : undefined)

  return (
    <nav className="rail" aria-label={t('rail.label')}>
      {TOP.map((item) => (
        <div key={item.mode}>
          <button
            className={`rail__btn${mode === item.mode ? ' is-active' : ''}`}
            onClick={() => setMode(item.mode)}
            aria-current={current(item.mode)}
            aria-label={t(`modes.${item.mode}`)}
            data-mode={item.mode}
            // The mode id, not its translation: tests and scripts find the
            // buttons by it, and the visible label underneath says the rest.
            title={item.mode}
          >
            {mode === item.mode ? <span className="rail__marker" /> : null}
            <Icon name={item.icon} />
          </button>
          <div className="rail__label" aria-hidden>
            {t(`modes.${item.mode}`)}
          </div>
        </div>
      ))}

      <div className="rail__spacer" />

      <button
        className={`rail__btn${mode === 'models' ? ' is-active' : ''}`}
        onClick={() => setMode('models')}
        aria-current={current('models')}
        data-mode="models"
        aria-label={busyDownloads || noModels ? t('rail.modelsNeedAttention') : t('modes.models')}
        title={t('modes.models')}
      >
        <Icon name="cube" />
        {busyDownloads || noModels ? <span className="rail__badge" /> : null}
      </button>
      <button
        className={`rail__btn${mode === 'settings' ? ' is-active' : ''}`}
        onClick={() => setMode('settings')}
        aria-current={current('settings')}
        data-mode="settings"
        aria-label={t('modes.settings')}
        title={t('modes.settings')}
      >
        <Icon name="gear" />
      </button>
    </nav>
  )
}
