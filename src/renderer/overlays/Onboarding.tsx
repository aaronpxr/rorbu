import { useEffect, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import type { Backend, RuntimeInfo } from '@shared/types'
import { useStore } from '../state/store'
import { api, attempt } from '../lib/api'
import { useBlurb, useFormat } from '../i18n'
import { Icon, Row, Toggle, useDialog } from '../components/ui'

const BACKEND_LABEL: Record<Backend, string> = {
  cuda: 'CUDA',
  metal: 'Metal',
  vulkan: 'Vulkan',
  rocm: 'ROCm',
  cpu: 'CPU'
}

export function Onboarding() {
  const { t } = useTranslation('overlays')
  const f = useFormat()
  const blurb = useBlurb()
  const open = useStore((s) => s.onboarding)
  const hardware = useStore((s) => s.hardware)
  const recommended = useStore((s) => s.recommended)
  const settings = useStore((s) => s.settings)
  const toast = useStore((s) => s.toast)
  const patchSettings = useStore((s) => s.patchSettings)

  const [step, setStep] = useState(0)
  const [picked, setPicked] = useState<string[]>([])
  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([])
  const [installing, setInstalling] = useState(false)
  const [progress, setProgress] = useState<{ received: number; total: number; phase: string } | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  const titleRef = useRef<HTMLHeadingElement>(null)

  // A dialog like any other: it was a bare div, so Tab walked out into the
  // page underneath and a screen reader never heard that a dialog had opened.
  // No Esc — finishing setup is the way out — but focus is kept inside.
  useDialog(ref, undefined, { active: open && Boolean(hardware && settings) })

  useEffect(() => {
    if (!open) return
    setStep(0)
    void attempt(() => api.runtimes.list()).then((list) => setRuntimes(list ?? []))
    return api.runtimes.onProgress((p) => {
      if (p.phase === 'list-changed') {
        void attempt(() => api.runtimes.list()).then((list) => setRuntimes(list ?? []))
        return
      }
      setProgress({ received: p.received ?? 0, total: p.total ?? 0, phase: p.phase })
      if (p.phase === 'done') {
        setInstalling(false)
        setProgress(null)
      }
    })
  }, [open])

  // Each step replaces the whole content; move focus to its heading so the
  // next Tab starts at the top of the new step rather than on a button that
  // no longer exists.
  useEffect(() => {
    if (open && step > 0) titleRef.current?.focus()
  }, [open, step])

  // Pre-select whatever comfortably fits, so "continue" is a sensible default —
  // once per opening. Keyed on an empty selection, it put the model straight
  // back after "Skip" or after unticking the card, and Skip then downloaded it.
  const preselected = useRef(false)
  useEffect(() => {
    if (!open) {
      preselected.current = false
      return
    }
    if (preselected.current || !recommended.length) return
    preselected.current = true
    const first = recommended.find((m) => m.fit?.verdict === 'fits')
    if (first) setPicked([first.repo])
  }, [open, recommended])

  if (!open || !hardware || !settings) return null

  const gpu = hardware.gpus[hardware.activeGpuIndex]
  const backend = hardware.recommendedBackend
  const runtimeReady = runtimes.some((r) => r.installed)
  const device = gpu
    ? gpu.vramTotalBytes
      ? t('onboarding.machine.deviceWithVram', { model: gpu.model, vram: f.gb(gpu.vramTotalBytes, 0) })
      : gpu.model
    : hardware.cpu.brand

  const finish = async (): Promise<void> => {
    await patchSettings({ onboardingComplete: true })
    useStore.setState({ onboarding: false })
    for (const repo of picked) {
      const model = recommended.find((m) => m.repo === repo)
      await attempt(
        () => api.downloads.start({ repo, modelName: model?.name }),
        (message) => toast('error', t('onboarding.couldNotStart', { name: model?.name ?? repo }), message)
      )
    }
    if (picked.length) useStore.getState().setMode('models')
  }

  const install = async (): Promise<void> => {
    setInstalling(true)
    await attempt(
      () => api.runtimes.install(backend),
      (message) => {
        toast('error', t('onboarding.installFailed'), message)
        setInstalling(false)
      }
    )
    const list = await attempt(() => api.runtimes.list())
    setRuntimes(list ?? [])
    setInstalling(false)
  }

  return (
    <div className="modal-wrap">
      <div
        className="onboard"
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t('onboarding.label')}
        aria-describedby="onboarding-step"
        data-overlay
      >
        <div className="onboard__head">
          <div className="brand-mark" aria-hidden>
            <Icon name="diamond" />
          </div>
          <span className="brand-name">Rorbu</span>
          <div className="onboard__steps">
            {[0, 1, 2].map((i) => (
              <span key={i} className={`onboard__dot${i <= step ? ' is-on' : ''}`} aria-hidden />
            ))}
            <span id="onboarding-step">{t('onboarding.step', { step: step + 1, total: 3 })}</span>
          </div>
        </div>

        {step === 0 ? (
          <>
            <h2 className="onboard__title" ref={titleRef} tabIndex={-1}>
              {t('onboarding.machine.title')}
            </h2>
            <div className="onboard__lede">
              <Trans
                t={t}
                i18nKey="onboarding.machine.found"
                values={{ device, backend: BACKEND_LABEL[backend] }}
                components={{ strong: <strong /> }}
              />
            </div>

            <div className="onboard__options">
              <div className="onboard__option" style={{ cursor: 'default' }}>
                <Icon name="cpu" />
                <div>
                  <div className="onboard__option-title">{hardware.cpu.brand}</div>
                  <div className="onboard__option-sub">
                    {t('onboarding.machine.cpuLine', {
                      cores: hardware.cpu.physicalCores,
                      ram: f.gb(hardware.memory.totalBytes, 0),
                      os: hardware.os.distro
                    })}
                  </div>
                </div>
              </div>

              <div className="onboard__option" style={{ cursor: 'default' }}>
                <Icon name={runtimeReady ? 'check-circle' : 'download-simple'} />
                <div style={{ flex: 1 }}>
                  <div className="onboard__option-title">
                    llama.cpp · {BACKEND_LABEL[backend]}
                    {runtimeReady ? <span className="tag">{t('onboarding.machine.ready')}</span> : null}
                  </div>
                  <div className="onboard__option-sub" aria-live="polite">
                    {runtimeReady
                      ? t('onboarding.machine.runtimeReady')
                      : progress
                        ? t('onboarding.machine.progress', {
                            phase: progress.phase,
                            progress: progress.total ? `${f.bytes(progress.received)} / ${f.bytes(progress.total)}` : ''
                          })
                        : t('onboarding.machine.runtimeNeeded')}
                  </div>
                  {progress && progress.total ? (
                    <span className="meter" style={{ marginTop: 8 }}>
                      <span className="meter__fill" style={{ width: `${(progress.received / progress.total) * 100}%` }} />
                    </span>
                  ) : null}
                </div>
                {runtimeReady ? null : (
                  <button className="btn btn--accent" disabled={installing} onClick={() => void install()}>
                    {installing ? <Icon name="spinner-gap" className="spin" /> : <Icon name="download-simple" />}
                    {installing ? t('onboarding.machine.installing') : t('onboarding.machine.install')}
                  </button>
                )}
              </div>
            </div>

            <div className="onboard__foot">
              <button className="btn btn--accent btn--lg" onClick={() => setStep(1)}>
                <span>{t('onboarding.machine.continue')}</span>
                <Icon name="arrow-right" />
              </button>
              <span className="onboard__promise">{t('onboarding.machine.promise')}</span>
            </div>
          </>
        ) : null}

        {step === 1 ? (
          <>
            <h2 className="onboard__title" ref={titleRef} tabIndex={-1}>
              {t('onboarding.models.title')}
            </h2>
            <div className="onboard__lede">
              <Trans
                t={t}
                i18nKey="onboarding.models.lede"
                values={{ device: gpu ? gpu.model : hardware.cpu.brand }}
                components={{ strong: <strong /> }}
              />
            </div>

            <div className="onboard__options">
              {recommended.slice(0, 4).map((m) => {
                const isPicked = picked.includes(m.repo)
                return (
                  <button
                    key={m.repo}
                    className={`onboard__option${isPicked ? ' is-picked' : ''}`}
                    aria-pressed={isPicked}
                    onClick={() =>
                      setPicked((prev) => (isPicked ? prev.filter((r) => r !== m.repo) : [...prev, m.repo]))
                    }
                  >
                    <Icon name={isPicked ? 'check-circle' : 'circle'} />
                    <div>
                      <div className="onboard__option-title">
                        {m.name}
                        {m.fit?.verdict === 'fits' ? <span className="tag">{t('onboarding.models.fits')}</span> : null}
                        {m.fit?.verdict === 'tight' ? (
                          <span className="tag tag--muted">{t('onboarding.models.tight')}</span>
                        ) : null}
                      </div>
                      <div className="onboard__option-sub">
                        {blurb(m.blurb)} {f.bytes(m.defaultSizeBytes)}.
                      </div>
                    </div>
                  </button>
                )
              })}
              {recommended.length === 0 ? (
                <div className="onboard__option" style={{ cursor: 'default' }}>
                  <Icon name="wifi-slash" />
                  <div>
                    <div className="onboard__option-title">{t('onboarding.models.noCatalogue')}</div>
                    <div className="onboard__option-sub">{t('onboarding.models.noCatalogueHint')}</div>
                  </div>
                </div>
              ) : null}
            </div>

            <div className="onboard__foot">
              <button className="btn btn--accent btn--lg" onClick={() => setStep(2)}>
                <span>
                  {picked.length ? t('onboarding.models.download', { count: picked.length }) : t('onboarding.models.continue')}
                </span>
                <Icon name="arrow-right" />
              </button>
              <button
                className="btn btn--ghost btn--lg"
                onClick={() => {
                  setPicked([])
                  setStep(2)
                }}
              >
                {t('onboarding.models.skip')}
              </button>
              <span className="onboard__promise">{t('onboarding.models.promise')}</span>
            </div>
          </>
        ) : null}

        {step === 2 ? (
          <>
            <h2 className="onboard__title" ref={titleRef} tabIndex={-1}>
              {t('onboarding.defaults.title')}
            </h2>
            <div className="onboard__lede">{t('onboarding.defaults.lede')}</div>

            <div className="card" style={{ marginBottom: 'var(--s6)' }}>
              <Row label={t('onboarding.defaults.offline')} hint={t('onboarding.defaults.offlineHint')}>
                <Toggle
                  checked={settings.privacy.offlineMode}
                  onChange={(v) => void patchSettings({ privacy: { offlineMode: v } })}
                />
              </Row>
              <Row label={t('onboarding.defaults.commands')} hint={t('onboarding.defaults.commandsHint')}>
                <Toggle
                  checked={settings.agent.runCommands !== 'never'}
                  onChange={(v) => void patchSettings({ agent: { runCommands: v ? 'ask' : 'never' } })}
                />
              </Row>
              <Row label={t('onboarding.defaults.warm')} hint={t('onboarding.defaults.warmHint')}>
                <Toggle
                  checked={settings.compute.keepWarm}
                  onChange={(v) => void patchSettings({ compute: { keepWarm: v } })}
                />
              </Row>
            </div>

            <div className="onboard__foot">
              <button className="btn btn--accent btn--lg" onClick={() => void finish()}>
                <span>{t('onboarding.defaults.start')}</span>
                <Icon name="arrow-right" />
              </button>
              <button className="btn btn--ghost btn--lg" onClick={() => setStep(1)}>
                {t('onboarding.defaults.back')}
              </button>
              <span className="onboard__promise">{t('onboarding.models.promise')}</span>
            </div>
          </>
        ) : null}
      </div>
    </div>
  )
}
