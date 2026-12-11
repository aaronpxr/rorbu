import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import qrcode from 'qrcode-generator'
import type { CompanionState, PairingOffer } from '@shared/companion'
import { useStore } from '../state/store'
import { api, attempt } from '../lib/api'
import { useFormat } from '../i18n'
import { Icon, Row, Toggle } from '../components/ui'

/**
 * The QR code as SVG rectangles, drawn by React rather than injected as
 * markup: the library's own SVG string would need `dangerouslySetInnerHTML`.
 * Dark modules on a white field in both themes — a phone camera reads dark on
 * light, and an inverted code fails on many scanners.
 */
function QrCode({ text, label }: { text: string; label: string }) {
  const cells = useMemo(() => {
    const qr = qrcode(0, 'M')
    qr.addData(text, 'Byte')
    qr.make()
    const count = qr.getModuleCount()
    const dark: [number, number][] = []
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) if (qr.isDark(r, c)) dark.push([c, r])
    }
    return { count, dark }
  }, [text])
  const quiet = 4
  const size = cells.count + quiet * 2
  return (
    <svg
      className="companion__qr"
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
    >
      <rect width={size} height={size} fill="#fff" />
      <path
        fill="#000"
        d={cells.dark.map(([x, y]) => `M${x + quiet} ${y + quiet}h1v1h-1z`).join('')}
      />
    </svg>
  )
}

/** Seconds left until `expires`, ticking once a second while there is an offer. */
function useCountdown(expires: number | null): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!expires) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [expires])
  return expires ? Math.max(0, Math.ceil((expires - now) / 1000)) : 0
}

export function CompanionPanel() {
  const { t } = useTranslation('settings')
  const f = useFormat()
  const toast = useStore((s) => s.toast)
  const [state, setState] = useState<CompanionState | null>(null)
  const [offer, setOffer] = useState<PairingOffer | null>(null)
  const left = useCountdown(offer?.expires ?? null)

  useEffect(() => {
    void api.companion.state().then(setState)
    return api.companion.onChange(setState)
  }, [])

  // A new device in the list means the code on screen was just used.
  const deviceCount = state?.devices.length ?? 0
  const [devicesAtOffer, setDevicesAtOffer] = useState(0)
  useEffect(() => {
    if (offer && deviceCount > devicesAtOffer) {
      setOffer(null)
      toast('success', t('companion.paired'))
    }
  }, [deviceCount, devicesAtOffer, offer, toast, t])

  // An expired code is useless on screen; a closed panel withdraws it.
  useEffect(() => {
    if (offer && left === 0) setOffer(null)
  }, [offer, left])
  useEffect(() => () => void api.companion.cancelPairing(), [])

  if (!state) return null

  const startPairing = async (): Promise<void> => {
    const next = await attempt(
      () => api.companion.pair(),
      (message) => toast('error', t('companion.pairFailed'), message)
    )
    if (next) {
      setDevicesAtOffer(state.devices.length)
      setOffer(next)
    }
  }

  // Running with no LAN address (cable out, Wi-Fi off) is reachable from
  // nowhere; saying so beats a QR code with no host in it.
  const status = !state.running
    ? (state.error ?? t('companion.off'))
    : state.hosts.length
      ? t('companion.listening', { hosts: state.hosts.join(', '), port: state.port })
      : t('companion.noNetwork')

  return (
    <>
      <div>
        <h1 className="settings__title">{t('companion.title')}</h1>
        <div className="settings__lede">{t('companion.lede')}</div>
      </div>

      <div className={`card${state.running ? ' card--accent' : ''}`}>
        <Row label={t('companion.enable')} hint={status}>
          <Toggle
            checked={state.enabled}
            onChange={async (v) => {
              setOffer(null)
              const next = await attempt(
                () => api.companion.setEnabled(v),
                (message) => toast('error', t('companion.startFailed'), message)
              )
              if (next) setState(next)
            }}
          />
        </Row>
        {state.fingerprint ? (
          <Row label={t('companion.fingerprint')} hint={t('companion.fingerprintHint')}>
            <code className="companion__fp" title={state.fingerprint}>
              {state.fingerprint.slice(0, 16).replace(/(.{4})(?!$)/g, '$1 ')}
            </code>
          </Row>
        ) : null}
      </div>

      {state.running && state.hosts.length ? (
        <div className="card">
          <div className="card__head">
            <Icon name="qr-code" style={{ color: 'var(--accent-text)' }} />
            <h2 className="card__title">{t('companion.pairTitle')}</h2>
          </div>
          <div className="card__body companion__pair">
            {offer ? (
              <>
                <QrCode text={JSON.stringify(offer)} label={t('companion.qrLabel')} />
                <div className="companion__pair-text">
                  <p>{t('companion.scan')}</p>
                  <p className="companion__code" aria-label={t('companion.codeLabel')}>
                    {offer.code}
                  </p>
                  <p className="row__hint" aria-live="polite">
                    {t('companion.expires', { seconds: left })}
                  </p>
                  <button
                    className="btn"
                    onClick={() => {
                      setOffer(null)
                      void api.companion.cancelPairing()
                    }}
                  >
                    {t('companion.cancel')}
                  </button>
                </div>
              </>
            ) : (
              <button className="btn btn--lg btn--accent" onClick={() => void startPairing()}>
                <Icon name="device-mobile" />
                {t('companion.pairButton')}
              </button>
            )}
          </div>
        </div>
      ) : null}

      <div className="card">
        <div className="card__head">
          <Icon name="device-mobile" style={{ color: 'var(--accent-text)' }} />
          <h2 className="card__title">{t('companion.devices')}</h2>
        </div>
        {state.devices.length ? (
          <ul className="companion__devices">
            {state.devices.map((d) => (
              <li key={d.id}>
                <div>
                  <div className="row__label">
                    {d.name}
                    {state.connected.includes(d.id) ? (
                      <span className="companion__online">{t('companion.connected')}</span>
                    ) : null}
                  </div>
                  <div className="row__hint">
                    {d.lastSeenAt
                      ? t('companion.lastSeen', { when: f.relative(d.lastSeenAt), address: d.lastAddress ?? '—' })
                      : t('companion.pairedAt', { when: f.relative(d.pairedAt) })}
                  </div>
                </div>
                <button
                  className="btn btn--danger"
                  onClick={async () => {
                    const confirmed = await useStore.getState().askConfirm({
                      title: t('companion.revokeTitle', { name: d.name }),
                      body: t('companion.revokeBody'),
                      confirmLabel: t('companion.revoke'),
                      danger: true
                    })
                    if (!confirmed) return
                    setState(await api.companion.revoke(d.id))
                  }}
                >
                  {t('companion.revoke')}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <div className="card__body row__hint">{t('companion.noDevices')}</div>
        )}
      </div>

      <div className="card">
        <div className="card__body row__hint">{t('companion.security')}</div>
      </div>
    </>
  )
}
