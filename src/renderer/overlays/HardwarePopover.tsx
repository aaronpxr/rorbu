import { useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useStore } from '../state/store'
import { useFormat } from '../i18n'
import { Icon, Meter, useDialog } from '../components/ui'

export function HardwarePopover() {
  const { t } = useTranslation('overlays')
  const f = useFormat()
  const open = useStore((s) => s.hwOpen)
  const hardware = useStore((s) => s.hardware)
  const engine = useStore((s) => s.engine)
  const settings = useStore((s) => s.settings)
  const setMode = useStore((s) => s.setMode)
  const ref = useRef<HTMLDivElement>(null)
  const close = (): void => useStore.setState({ hwOpen: false })
  // Not modal — nothing behind it is blocked — but Esc closes it and focus
  // goes back to the chip that opened it.
  useDialog(ref, close, { active: open && Boolean(hardware), trap: false })

  if (!open || !hardware) return null

  const gpu = hardware.gpus[hardware.activeGpuIndex]
  const vramUsed = gpu?.vramUsedBytes ?? hardware.memory.usedBytes
  const vramTotal = gpu?.vramTotalBytes ?? hardware.memory.totalBytes
  const offline = settings?.privacy.offlineMode ?? false

  return (
    <>
      <div className="scrim" onClick={close} />
      <div
        className="popover"
        id="hardware-popover"
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-labelledby="hardware-popover-title"
        data-overlay
      >
        <div className="popover__head">
          <span
            className="hw-chip__dot"
            style={{ width: 5, height: 5, borderRadius: '50%', background: 'var(--accent)' }}
          />
          <h2 id="hardware-popover-title">{t('hardware.title')}</h2>
        </div>

        <div className="popover__body">
          <div className="usage">
            <div className="usage__row">
              <span>{gpu ? (hardware.os.platform === 'darwin' ? t('hardware.unified') : t('hardware.vram')) : t('hardware.ram')}</span>
              <span>
                {f.gb(vramUsed)} / {f.gb(vramTotal, 0)}
              </span>
            </div>
            <Meter value={vramUsed} max={vramTotal} />
          </div>
          <div className="usage">
            <div className="usage__row">
              <span>{t('hardware.cpu')}</span>
              <span>{f.decimal(hardware.cpu.load * 100)} %</span>
            </div>
            <Meter value={hardware.cpu.load * 100} max={100} />
          </div>
        </div>

        <div className="popover__facts">
          <div>
            {engine?.modelName
              ? `${engine.modelName}${engine.quant ? ` · ${engine.quant}` : ''} · ${t(`hardware.status.${engine.status}`, { defaultValue: engine.status })}`
              : t('hardware.noModel')}
          </div>
          <div className="mono">
            {engine?.tokensPerSec ? `${f.decimal(engine.tokensPerSec, 1)} tok/s` : '— tok/s'}
            {engine?.ttftMs ? ` · ${t('hardware.ttft', { seconds: f.decimal(engine.ttftMs / 1000, 2) })}` : ''}
          </div>
          {/* No prompt ever leaves this machine — the engine only ever talks to
              127.0.0.1. Offline mode additionally blocks the catalogue and the
              runtime installer, which are the only things that use the network. */}
          <div className="mono">{offline ? t('hardware.offline') : t('hardware.online')}</div>
        </div>

        <div className="popover__foot">
          <button
            className="btn btn--ghost btn--block"
            onClick={() => {
              close()
              setMode('settings')
            }}
          >
            <Icon name="gear" />
            {t('hardware.settings')}
          </button>
        </div>
      </div>
    </>
  )
}
