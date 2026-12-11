import { useTranslation } from 'react-i18next'
import { useStore } from '../state/store'
import { useFormat } from '../i18n'
import { Icon } from './ui'

export function StatusBar() {
  const { t } = useTranslation()
  const f = useFormat()
  const engine = useStore((s) => s.engine)
  const hardware = useStore((s) => s.hardware)
  const settings = useStore((s) => s.settings)
  const project = useStore((s) => s.project)
  const server = useStore((s) => s.server)
  const setMode = useStore((s) => s.setMode)

  if (!settings?.appearance.showStatusBar) return null

  const gpu = hardware?.gpus[hardware.activeGpuIndex]
  const usedBytes = gpu?.vramUsedBytes ?? hardware?.memory.usedBytes ?? 0
  const totalBytes = gpu?.vramTotalBytes ?? hardware?.memory.totalBytes ?? 0
  const offline = settings.privacy.offlineMode

  return (
    <footer className="statusbar" aria-label={t('statusbar.label')}>
      <button
        className="statusbar__item statusbar__item--action"
        onClick={() => useStore.setState({ modelPickerOpen: true })}
        title={t('statusbar.switchModel')}
        aria-haspopup="dialog"
      >
        <Icon name="brain" />
        {engine?.modelName ? `${engine.modelName}${engine.quant ? ` · ${engine.quant}` : ''}` : t('statusbar.noModel')}
      </button>

      {engine?.tokensPerSec ? (
        <span className="statusbar__item">{t('statusbar.tokensPerSec', { value: f.decimal(engine.tokensPerSec, 1) })}</span>
      ) : null}
      {engine?.backend ? <span className="statusbar__item">{engine.backend}</span> : null}
      {engine?.warning ? (
        // The runtime loaded but put nothing on the GPU — a model ten times
        // slower than it should be, with nothing else to say why.
        <span className="statusbar__item statusbar__item--warn" title={engine.warning} role="status">
          <Icon name="warning" />
          {t('statusbar.cpuFallback')}
        </span>
      ) : null}

      <span className="spacer" />

      {server.running ? (
        <button
          className="statusbar__item statusbar__item--action"
          onClick={() => setMode('settings')}
          title={t('statusbar.serverHint', { url: server.url })}
        >
          <Icon name="broadcast" />
          {t('statusbar.server', { count: server.requests })}
        </button>
      ) : null}

      <button
        className="statusbar__item statusbar__item--action"
        onClick={() => useStore.setState({ hwOpen: true })}
        title={t('statusbar.hardware')}
        aria-haspopup="dialog"
      >
        <Icon name="graphics-card" />
        {totalBytes ? `${f.gb(usedBytes)} / ${f.gb(totalBytes, 0)}` : '—'}
      </button>

      {project?.isGit && project.dirtyCount > 0 ? (
        <button className="statusbar__item statusbar__item--action" onClick={() => setMode('code')}>
          {t('statusbar.dirty', { count: project.dirtyCount })}
        </button>
      ) : null}

      <span className="statusbar__item" title={offline ? t('statusbar.offlineHint') : t('statusbar.localHint')}>
        <Icon name="shield-check" />
        {offline ? t('statusbar.offline') : t('statusbar.local')}
      </span>
    </footer>
  )
}
