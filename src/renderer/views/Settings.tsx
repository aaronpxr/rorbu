import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Backend, LanguageSetting, RuntimeInfo, ShortcutId, ThemeSetting } from '@shared/types'
import { SHORTCUT_KEYS, QUANT_ORDER, DEFAULT_SYSTEM_PROMPT, MAX_PLAN_STEPS, defaultShortcuts } from '@shared/defaults'
import { useStore } from '../state/store'
import { api, attempt } from '../lib/api'
import { useFormat } from '../i18n'
import { LANGUAGES, LANGUAGE_NAMES, resolveLanguage } from '../i18n/language'
import { Icon, Meter, Row, Segmented, Select, Slider, Toggle, useRowAria } from '../components/ui'
import { intIn, listOf, useDraftField } from '../lib/draft'
import { CompanionPanel } from './CompanionPanel'

type Section =
  | 'compute'
  | 'inference'
  | 'storage'
  | 'agent'
  | 'privacy'
  | 'server'
  | 'companion'
  | 'appearance'
  | 'shortcuts'
  | 'about'

const SECTIONS: { id: Section; icon: string }[] = [
  { id: 'compute', icon: 'graphics-card' },
  { id: 'inference', icon: 'sliders-horizontal' },
  { id: 'storage', icon: 'hard-drives' },
  { id: 'agent', icon: 'shield-check' },
  { id: 'privacy', icon: 'lock-simple' },
  { id: 'server', icon: 'broadcast' },
  { id: 'companion', icon: 'device-mobile' },
  { id: 'appearance', icon: 'paint-brush' },
  { id: 'shortcuts', icon: 'keyboard' },
  { id: 'about', icon: 'info' }
]

const BACKEND_LABEL: Record<Backend, string> = {
  cuda: 'CUDA',
  metal: 'Metal',
  vulkan: 'Vulkan',
  rocm: 'ROCm',
  cpu: 'CPU'
}

const RUNTIME_PHASES = ['resolving', 'downloading', 'downloading-runtime-libraries', 'extracting', 'verifying'] as const

function ComputePanel() {
  const { t } = useTranslation('settings')
  const f = useFormat()
  const settings = useStore((s) => s.settings)!
  const hardware = useStore((s) => s.hardware)
  const models = useStore((s) => s.models)
  const patch = useStore((s) => s.patchSettings)
  const toast = useStore((s) => s.toast)
  const [runtimes, setRuntimes] = useState<RuntimeInfo[]>([])
  const [installing, setInstalling] = useState<Backend | null>(null)
  const [progress, setProgress] = useState<{ received: number; total: number; phase: string } | null>(null)
  const [benching, setBenching] = useState(false)
  // A ref as well as state: the menu can fire again before a re-render lands.
  const benchingRef = useRef(false)

  const refreshRuntimes = (): void => {
    void attempt(() => api.runtimes.list()).then((list) => setRuntimes(list ?? []))
  }

  const phaseLabel = (phase: string): string =>
    (RUNTIME_PHASES as readonly string[]).includes(phase)
      ? t(`compute.phase.${phase as (typeof RUNTIME_PHASES)[number]}`)
      : phase

  // Model → Run benchmark comes through as an event, because the menu can only
  // reach the renderer once this panel is actually on screen.
  const runBenchmark = async (): Promise<void> => {
    if (benchingRef.current) return
    benchingRef.current = true
    setBenching(true)
    const result = await attempt(
      () => api.hardware.benchmark(),
      (message) => toast('warn', t('compute.benchNeedsModel'), message)
    )
    benchingRef.current = false
    setBenching(false)
    if (result) {
      toast(
        'success',
        t('compute.benchResult', { speed: f.decimal(result.tokensPerSec, 1) }),
        t('compute.benchBody', {
          model: result.model,
          gpu: result.gpu,
          tokens: f.count(result.tokens),
          seconds: f.decimal(result.seconds, 1)
        })
      )
    }
  }

  useEffect(() => {
    const onRun = (): void => void runBenchmark()
    window.addEventListener('rorbu:run-benchmark', onRun)
    return () => window.removeEventListener('rorbu:run-benchmark', onRun)
  })

  useEffect(() => {
    refreshRuntimes()
    return api.runtimes.onProgress((p) => {
      if (p.phase === 'list-changed') return refreshRuntimes()
      setProgress({ received: p.received ?? 0, total: p.total ?? 0, phase: p.phase })
      if (p.phase === 'done') {
        setInstalling(null)
        setProgress(null)
        refreshRuntimes()
      }
    })
  }, [])

  if (!hardware) return null
  const gpu = hardware.gpus[hardware.activeGpuIndex]
  const modelBytes = models.reduce((n, m) => n + m.sizeBytes, 0)
  const cacheLimit = settings.storage.cacheLimitGB * 1024 ** 3

  const backendOptions = (['cuda', 'metal', 'rocm', 'vulkan', 'cpu'] as Backend[])
    .filter((b) => hardware.availableBackends.includes(b))
    .map((b) => ({ value: b, label: BACKEND_LABEL[b] }))

  return (
    <>
      <div>
        <h1 className="settings__title">{t('compute.title')}</h1>
        <div className="settings__lede">{t('compute.lede')}</div>
      </div>

      <div className="card card--accent">
        <div className="gpu-row">
          <Icon name={gpu ? 'graphics-card' : 'cpu'} className="gpu-row__icon" />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="gpu-row__name">
              {gpu ? `${gpu.model}${gpu.vramTotalBytes ? ` · ${f.gb(gpu.vramTotalBytes, 0)}` : ''}` : hardware.cpu.brand}
            </div>
            <div className="gpu-row__sub">
              {[gpu?.driver ? t('compute.driver', { version: gpu.driver }) : null, hardware.os.distro, hardware.os.arch]
                .filter(Boolean)
                .join(' · ')}
            </div>
          </div>
          <span className="tag">{t('common.active')}</span>
        </div>

        <div className="usage-grid">
          {gpu ? (
            <div className="usage">
              <div className="usage__row">
                <span>{hardware.os.platform === 'darwin' ? t('compute.unified') : t('compute.vram')}</span>
                <span>
                  {f.gb(gpu.vramUsedBytes)} / {f.gb(gpu.vramTotalBytes, 0)}
                </span>
              </div>
              <Meter value={gpu.vramUsedBytes} max={gpu.vramTotalBytes} />
            </div>
          ) : null}
          <div className="usage">
            <div className="usage__row">
              <span>{t('compute.ram')}</span>
              <span>
                {f.gb(hardware.memory.usedBytes, 0)} / {f.gb(hardware.memory.totalBytes, 0)}
              </span>
            </div>
            <Meter value={hardware.memory.usedBytes} max={hardware.memory.totalBytes} />
          </div>
          <div className="usage">
            <div className="usage__row">
              <span>{t('compute.cache')}</span>
              <span>{t('compute.cacheOf', { used: f.gb(modelBytes), limit: f.gb(cacheLimit, 0) })}</span>
            </div>
            <Meter value={modelBytes} max={cacheLimit} />
          </div>
        </div>
      </div>

      <div className="card">
        <Row
          label={t('compute.backend')}
          hint={hardware.os.platform === 'darwin' ? t('compute.backendHintMac') : t('compute.backendHint')}
        >
          <Segmented
            value={settings.compute.backend === 'auto' ? hardware.recommendedBackend : settings.compute.backend}
            options={backendOptions}
            // Picking a backend is a newer choice than a runtime picked by hand
            // earlier, so a managed pick gives way; a manual binary stays.
            onChange={(v) =>
              void patch({
                compute: { backend: v, ...(settings.compute.runtimeId?.startsWith('llamacpp-') ? { runtimeId: null } : {}) }
              })
            }
          />
        </Row>

        <Row label={t('compute.gpuLayers')} hint={t('compute.gpuLayersHint')}>
          <Slider
            min={0}
            max={100}
            value={settings.compute.gpuLayers === 'auto' ? 100 : settings.compute.gpuLayers}
            display={settings.compute.gpuLayers === 'auto' ? t('common.autoMax') : String(settings.compute.gpuLayers)}
            onChange={(v) => void patch({ compute: { gpuLayers: v >= 100 ? 'auto' : v } })}
          />
        </Row>

        {hardware.gpus.length > 1 ? (
          <Row label={t('compute.gpu')} hint={t('compute.gpuHint')}>
            <Select
              value={settings.compute.gpuIndex}
              onChange={(e) => void patch({ compute: { gpuIndex: Number(e.target.value) } })}
            >
              {hardware.gpus.map((g) => (
                <option key={g.index} value={g.index}>
                  {g.index}: {g.model}
                  {g.vramTotalBytes ? ` · ${f.gb(g.vramTotalBytes, 0)}` : ''}
                </option>
              ))}
            </Select>
          </Row>
        ) : null}

        <Row label={t('compute.threads')} hint={t('compute.threadsHint', { count: hardware.cpu.physicalCores })}>
          <Slider
            min={0}
            max={hardware.cpu.cores}
            value={settings.compute.threads === 'auto' ? 0 : settings.compute.threads}
            display={settings.compute.threads === 'auto' ? t('common.auto') : String(settings.compute.threads)}
            onChange={(v) => void patch({ compute: { threads: v === 0 ? 'auto' : v } })}
          />
        </Row>

        <Row label={t('compute.quant')} hint={t('compute.quantHint')}>
          <Select
            value={settings.storage.defaultQuant}
            onChange={(e) => void patch({ storage: { defaultQuant: e.target.value } })}
          >
            {QUANT_ORDER.map((q) => (
              <option key={q} value={q}>
                {q}
              </option>
            ))}
          </Select>
        </Row>

        <Row label={t('compute.flash')} hint={t('compute.flashHint')}>
          <Toggle
            checked={settings.compute.flashAttention}
            onChange={(v) => void patch({ compute: { flashAttention: v } })}
          />
        </Row>

        <Row label={t('compute.warm')} hint={t('compute.warmHint')}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--s3)' }}>
            {settings.compute.keepWarm ? (
              <NumberField
                min={1}
                max={240}
                value={settings.compute.keepWarmMinutes}
                onCommit={(n) => void patch({ compute: { keepWarmMinutes: n } })}
                title={t('compute.warmMinutes')}
              />
            ) : null}
            <Toggle checked={settings.compute.keepWarm} onChange={(v) => void patch({ compute: { keepWarm: v } })} />
          </div>
        </Row>

        <Row label={t('compute.batch')} hint={t('compute.batchHint')}>
          <Slider
            min={64}
            max={2048}
            step={64}
            value={settings.compute.batchSize}
            display={String(settings.compute.batchSize)}
            onChange={(v) => void patch({ compute: { batchSize: v, ubatchSize: Math.min(settings.compute.ubatchSize, v) } })}
          />
        </Row>

        <Row label={t('compute.ubatch')} hint={t('compute.ubatchHint')}>
          <Slider
            min={32}
            max={settings.compute.batchSize}
            step={32}
            value={Math.min(settings.compute.ubatchSize, settings.compute.batchSize)}
            display={String(Math.min(settings.compute.ubatchSize, settings.compute.batchSize))}
            onChange={(v) => void patch({ compute: { ubatchSize: v } })}
          />
        </Row>

        <Row label={t('compute.mmap')} hint={t('compute.mmapHint')}>
          <Toggle checked={settings.compute.mmap} onChange={(v) => void patch({ compute: { mmap: v } })} />
        </Row>

        <Row label={t('compute.mlock')} hint={t('compute.mlockHint')}>
          <Toggle checked={settings.compute.mlock} onChange={(v) => void patch({ compute: { mlock: v } })} />
        </Row>

        <Row label={t('compute.flags')} hint={t('compute.flagsHint')}>
          <TextField
            value={settings.compute.extraArgs}
            placeholder="--rope-scaling linear --rope-freq-scale 0.5"
            onCommit={(v) => void patch({ compute: { extraArgs: v } })}
          />
        </Row>
      </div>

      <div className="card">
        <div className="card__head">
          <Icon name="cube-transparent" style={{ color: 'var(--accent-text)' }} />
          <h2 className="card__title">{t('compute.runtimes')}</h2>
          <span className="spacer" />
          <button
            className="btn btn--ghost"
            onClick={async () => {
              const path = await attempt(() => api.runtimes.locate())
              if (path) {
                toast('success', t('compute.selected'), path)
                refreshRuntimes()
              }
            }}
          >
            <Icon name="folder-open" />
            {t('compute.locate')}
          </button>
        </div>

        {runtimes.map((r) => (
          <div className="runtime-row" key={r.id}>
            <Icon
              name={r.installed ? 'check-circle' : 'circle-dashed'}
              style={{ color: r.installed ? 'var(--accent-mid)' : 'var(--muted-2)' }}
            />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div>
                {r.label}
                {r.active ? (
                  <span className="tag" style={{ marginLeft: 8 }}>
                    {t('common.active')}
                  </span>
                ) : null}
              </div>
              <div className="runtime-row__meta" title={r.path} aria-live="polite">
                {r.installed
                  ? `${r.version}${r.sizeBytes ? ` · ${f.bytes(r.sizeBytes)}` : ''} · ${t(`compute.source.${r.source}`)}`
                  : t('compute.notInstalled')}
                {installing === r.backend && progress
                  ? ` · ${phaseLabel(progress.phase)} ${progress.total ? `${f.bytes(progress.received)} / ${f.bytes(progress.total)}` : ''}`
                  : ''}
              </div>
            </div>
            {r.installed ? (
              <>
                {r.source === 'managed' ? (
                  <button
                    className="btn btn--danger"
                    title={t('compute.removeRuntime')}
                    aria-label={t('compute.removeRuntime')}
                    onClick={async () => {
                      // Same class as deleting a model: gigabytes, one click,
                      // and only a re-download to get it back.
                      const confirmed = await useStore.getState().askConfirm({
                        title: t('compute.removeTitle', { name: r.label }),
                        body: t('compute.removeBody'),
                        detail: r.sizeBytes ? [t('compute.removeFrees', { size: f.bytes(r.sizeBytes) })] : undefined,
                        confirmLabel: t('compute.removeConfirm'),
                        danger: true
                      })
                      if (!confirmed) return
                      void api.runtimes.remove(r.backend)
                      refreshRuntimes()
                    }}
                  >
                    <Icon name="trash" />
                  </button>
                ) : null}
                <button
                  className="btn"
                  disabled={r.active}
                  onClick={() => {
                    void api.runtimes.select(r.id)
                    refreshRuntimes()
                  }}
                >
                  {r.active ? t('compute.inUse') : t('compute.use')}
                </button>
              </>
            ) : installing === r.backend ? (
              <button
                className="btn btn--danger"
                title={t('compute.cancelInstall')}
                onClick={() => {
                  void api.runtimes.cancelInstall()
                  setInstalling(null)
                  setProgress(null)
                }}
              >
                <Icon name="x" />
                <span>{t('compute.cancel')}</span>
              </button>
            ) : (
              <button
                className="btn btn--accent"
                disabled={installing !== null}
                onClick={async () => {
                  setInstalling(r.backend)
                  await attempt(
                    () => api.runtimes.install(r.backend),
                    (message) => {
                      toast('error', t('compute.installFailed'), message)
                      setInstalling(null)
                    }
                  )
                  setInstalling(null)
                  refreshRuntimes()
                }}
              >
                <Icon name="download-simple" />
                <span>{t('compute.install')}</span>
              </button>
            )}
          </div>
        ))}
      </div>

      <div className="settings__actions">
        <button className="btn btn--lg" onClick={() => useStore.setState({ onboarding: true })}>
          <Icon name="arrow-counter-clockwise" />
          <span>{t('compute.onboarding')}</span>
        </button>
        <button className="btn btn--lg" disabled={benching} onClick={() => void runBenchmark()}>
          <Icon name={benching ? 'spinner-gap' : 'gauge'} className={benching ? 'spin' : undefined} />
          <span>{benching ? t('compute.measuring') : t('compute.benchmark')}</span>
        </button>
        <button className="btn btn--lg" onClick={() => void api.hardware.snapshot(true)}>
          <Icon name="arrows-clockwise" />
          <span>{t('compute.redetect')}</span>
        </button>
      </div>
    </>
  )
}

function InferencePanel() {
  const { t } = useTranslation('settings')
  const f = useFormat()
  const settings = useStore((s) => s.settings)!
  const patch = useStore((s) => s.patchSettings)
  const i = settings.inference
  const two = (n: number): string => f.decimal(n, 2)

  return (
    <>
      <div>
        <h1 className="settings__title">{t('inference.title')}</h1>
        <div className="settings__lede">{t('inference.lede')}</div>
      </div>

      <div className="card">
        <Row label={t('inference.temperature')} hint={t('inference.temperatureHint')}>
          <Slider min={0} max={2} step={0.05} value={i.temperature} display={two(i.temperature)} onChange={(v) => void patch({ inference: { temperature: v } })} />
        </Row>
        <Row label={t('inference.topP')} hint={t('inference.topPHint')}>
          <Slider min={0} max={1} step={0.01} value={i.topP} display={two(i.topP)} onChange={(v) => void patch({ inference: { topP: v } })} />
        </Row>
        <Row label={t('inference.topK')} hint={t('inference.topKHint')}>
          <Slider min={0} max={200} value={i.topK} display={String(i.topK)} onChange={(v) => void patch({ inference: { topK: v } })} />
        </Row>
        <Row label={t('inference.minP')} hint={t('inference.minPHint')}>
          <Slider min={0} max={0.5} step={0.01} value={i.minP} display={two(i.minP)} onChange={(v) => void patch({ inference: { minP: v } })} />
        </Row>
        <Row label={t('inference.repeat')} hint={t('inference.repeatHint')}>
          <Slider min={1} max={1.5} step={0.01} value={i.repeatPenalty} display={two(i.repeatPenalty)} onChange={(v) => void patch({ inference: { repeatPenalty: v } })} />
        </Row>
        <Row label={t('inference.repeatWindow')} hint={t('inference.repeatWindowHint')}>
          <Slider min={0} max={512} step={16} value={i.repeatLastN} display={String(i.repeatLastN)} onChange={(v) => void patch({ inference: { repeatLastN: v } })} />
        </Row>
        <Row label={t('inference.presence')} hint={t('inference.presenceHint')}>
          <Slider min={0} max={2} step={0.05} value={i.presencePenalty} display={two(i.presencePenalty)} onChange={(v) => void patch({ inference: { presencePenalty: v } })} />
        </Row>
        <Row label={t('inference.frequency')} hint={t('inference.frequencyHint')}>
          <Slider min={0} max={2} step={0.05} value={i.frequencyPenalty} display={two(i.frequencyPenalty)} onChange={(v) => void patch({ inference: { frequencyPenalty: v } })} />
        </Row>
      </div>

      <div className="card">
        <Row label={t('inference.context')} hint={t('inference.contextHint')}>
          <Select value={i.contextLength} onChange={(e) => void patch({ inference: { contextLength: Number(e.target.value) } })}>
            {[2048, 4096, 8192, 16384, 32768, 65536, 131072].map((n) => (
              <option key={n} value={n}>
                {f.tokens(n)}
              </option>
            ))}
          </Select>
        </Row>
        <Row label={t('inference.maxTokens')} hint={t('inference.maxTokensHint')}>
          <NumberField min={64} max={32768} value={i.maxTokens} onCommit={(n) => void patch({ inference: { maxTokens: n } })} />
        </Row>
        <Row label={t('inference.seed')} hint={t('inference.seedHint')}>
          <NumberField min={-1} max={2 ** 31 - 1} value={i.seed} onCommit={(n) => void patch({ inference: { seed: n } })} />
        </Row>
        <Row label={t('inference.reasoning')} hint={t('inference.reasoningHint')}>
          <Toggle checked={i.showReasoning} onChange={(v) => void patch({ inference: { showReasoning: v } })} />
        </Row>
        <Row label={t('inference.structured')} hint={t('inference.structuredHint')}>
          <Toggle checked={i.structuredOutput} onChange={(v) => void patch({ inference: { structuredOutput: v } })} />
        </Row>
        <Row label={t('inference.stop')} hint={t('inference.stopHint')}>
          <ListField
            separator=","
            value={i.stopStrings}
            placeholder="</s>, User:"
            onCommit={(list) => void patch({ inference: { stopStrings: list } })}
          />
        </Row>
      </div>

      <div className="card">
        <div className="card__head">
          <Icon name="chat-text" style={{ color: 'var(--accent-text)' }} />
          <h2 className="card__title">{t('inference.systemPrompt')}</h2>
          <span className="spacer" />
          <button className="btn btn--ghost" onClick={() => void patch({ inference: { systemPrompt: DEFAULT_SYSTEM_PROMPT } })}>
            {t('common.reset')}
          </button>
        </div>
        <div className="card__body">
          <TextField
            multiline
            rows={5}
            label={t('inference.systemPrompt')}
            value={i.systemPrompt}
            onCommit={(v) => void patch({ inference: { systemPrompt: v } })}
          />
        </div>
      </div>
    </>
  )
}

function StoragePanel() {
  const { t } = useTranslation('settings')
  const f = useFormat()
  const settings = useStore((s) => s.settings)!
  const hardware = useStore((s) => s.hardware)
  const models = useStore((s) => s.models)
  const patch = useStore((s) => s.patchSettings)
  const toast = useStore((s) => s.toast)
  const modelBytes = models.reduce((n, m) => n + m.sizeBytes, 0)

  const pick = async (key: 'modelsDir' | 'runtimesDir'): Promise<void> => {
    const dir = await attempt(() => api.settings.pickDir(t('storage.pickFolder')))
    if (!dir) return
    await patch({ storage: { [key]: dir } })
    toast('info', t('storage.folderChanged'), t('storage.folderChangedBody'))
    void api.models.rescan()
  }

  return (
    <>
      <div>
        <h1 className="settings__title">{t('storage.title')}</h1>
        <div className="settings__lede">{t('storage.lede')}</div>
      </div>

      <div className="card">
        <Row label={t('storage.models')} hint={t('storage.modelsHint', { count: models.length, size: f.gb(modelBytes) })}>
          <div className="path-row">
            <code title={settings.storage.modelsDir}>{settings.storage.modelsDir}</code>
            <button
              className="btn"
              aria-label={t('common.openFolder')}
              title={t('common.openFolder')}
              onClick={() => void api.settings.openPath(settings.storage.modelsDir)}
            >
              <Icon name="folder-open" />
            </button>
            <button className="btn" onClick={() => void pick('modelsDir')}>
              {t('common.change')}
            </button>
          </div>
        </Row>

        <Row label={t('storage.runtimes')} hint={t('storage.runtimesHint')}>
          <div className="path-row">
            <code title={settings.storage.runtimesDir}>{settings.storage.runtimesDir}</code>
            <button
              className="btn"
              aria-label={t('common.openFolder')}
              title={t('common.openFolder')}
              onClick={() => void api.settings.openPath(settings.storage.runtimesDir)}
            >
              <Icon name="folder-open" />
            </button>
            <button className="btn" onClick={() => void pick('runtimesDir')}>
              {t('common.change')}
            </button>
          </div>
        </Row>

        <Row
          label={t('storage.cache')}
          hint={
            hardware
              ? t('storage.cacheHint', { free: f.gb(hardware.storage.diskFreeBytes, 0) })
              : t('storage.cacheHintPlain')
          }
        >
          <Slider
            min={10}
            max={2000}
            step={10}
            value={settings.storage.cacheLimitGB}
            display={`${f.count(settings.storage.cacheLimitGB)} GB`}
            onChange={(v) => void patch({ storage: { cacheLimitGB: v } })}
          />
        </Row>

        <Row label={t('storage.rescanTitle')} hint={t('storage.rescanHint')}>
          <button className="btn" onClick={() => void api.models.rescan().then(() => toast('success', t('storage.rescanned')))}>
            <Icon name="arrows-clockwise" />
            {t('storage.rescan')}
          </button>
        </Row>
      </div>
    </>
  )
}

function AgentPanel() {
  const { t } = useTranslation('settings')
  const settings = useStore((s) => s.settings)!
  const patch = useStore((s) => s.patchSettings)
  const models = useStore((s) => s.models)
  const a = settings.agent
  const embedders = models.filter((m) => m.capabilities.includes('embedding'))

  return (
    <>
      <div>
        <h1 className="settings__title">{t('agent.title')}</h1>
        <div className="settings__lede">{t('agent.lede')}</div>
      </div>

      <div className="card">
        <Row label={t('agent.read')} hint={t('agent.readHint')}>
          <Toggle checked={a.readFiles} onChange={(v) => void patch({ agent: { readFiles: v } })} />
        </Row>
        <Row label={t('agent.write')} hint={t('agent.writeHint')}>
          <Segmented
            value={a.writeFiles}
            options={[
              { value: 'never', label: t('agent.never') },
              { value: 'ask', label: t('agent.review') },
              { value: 'always', label: t('agent.direct') }
            ]}
            onChange={(v) => void patch({ agent: { writeFiles: v } })}
          />
        </Row>
        <Row label={t('agent.commands')} hint={t('agent.commandsHint')}>
          <Segmented
            value={a.runCommands}
            options={[
              { value: 'never', label: t('agent.never') },
              { value: 'ask', label: t('agent.ask') },
              { value: 'always', label: t('agent.always') }
            ]}
            onChange={(v) => void patch({ agent: { runCommands: v } })}
          />
        </Row>
        <Row label={t('agent.workspace')} hint={t('agent.workspaceHint')}>
          <Toggle checked={a.workspaceOnly} onChange={(v) => void patch({ agent: { workspaceOnly: v } })} />
        </Row>
        <Row label={t('agent.network')} hint={t('agent.networkHint')}>
          <Toggle checked={a.networkAccess} onChange={(v) => void patch({ agent: { networkAccess: v } })} />
        </Row>
        <Row label={t('agent.search')} hint={t('agent.searchHint')}>
          <Toggle checked={settings.retrieval.agentSearch} onChange={(v) => void patch({ retrieval: { agentSearch: v } })} />
        </Row>
        {embedders.length > 1 ? (
          <Row label={t('agent.embedder')} hint={t('agent.embedderHint')}>
            <Select
              value={settings.retrieval.embeddingModelId ?? ''}
              onChange={(e) => void patch({ retrieval: { embeddingModelId: e.target.value || null } })}
            >
              <option value="">{t('agent.embedderAuto')}</option>
              {embedders.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </Select>
          </Row>
        ) : null}
      </div>

      <div className="card">
        <Row label={t('agent.steps')} hint={t('agent.stepsHint')}>
          <Slider min={1} max={MAX_PLAN_STEPS} value={a.maxSteps} display={String(a.maxSteps)} onChange={(v) => void patch({ agent: { maxSteps: v } })} />
        </Row>
        <Row label={t('agent.tools')} hint={t('agent.toolsHint')}>
          <Slider min={3} max={40} value={a.maxToolCallsPerStep} display={String(a.maxToolCallsPerStep)} onChange={(v) => void patch({ agent: { maxToolCallsPerStep: v } })} />
        </Row>
        <Row label={t('agent.timeout')} hint={t('agent.timeoutHint')}>
          <Slider
            min={10}
            max={900}
            step={10}
            value={Math.round(a.commandTimeoutMs / 1000)}
            display={t('agent.seconds', { value: Math.round(a.commandTimeoutMs / 1000) })}
            onChange={(v) => void patch({ agent: { commandTimeoutMs: v * 1000 } })}
          />
        </Row>
      </div>

      <div className="card">
        <div className="card__head">
          <Icon name="check-circle" style={{ color: 'var(--accent-mid)' }} />
          <h2 className="card__title">{t('agent.allow')}</h2>
        </div>
        <div className="card__body">
          <ListField
            separator={'\n'}
            value={a.allowList}
            label={t('agent.allowField')}
            onCommit={(list) => void patch({ agent: { allowList: list } })}
          />
        </div>
      </div>

      <div className="card">
        <div className="card__head">
          <Icon name="prohibit" style={{ color: 'var(--danger)' }} />
          <h2 className="card__title">{t('agent.deny')}</h2>
        </div>
        <div className="card__body">
          <ListField
            separator={'\n'}
            value={a.denyList}
            label={t('agent.denyField')}
            onCommit={(list) => void patch({ agent: { denyList: list } })}
          />
          <div style={{ fontSize: 11, color: 'var(--muted-2)', marginTop: 'var(--s2)' }}>{t('agent.builtIn')}</div>
        </div>
      </div>
    </>
  )
}

function PrivacyPanel() {
  const { t } = useTranslation('settings')
  const settings = useStore((s) => s.settings)!
  const patch = useStore((s) => s.patchSettings)
  const p = settings.privacy

  return (
    <>
      <div>
        <h1 className="settings__title">{t('privacy.title')}</h1>
        <div className="settings__lede">{t('privacy.lede')}</div>
      </div>

      <div className="card">
        <Row label={t('privacy.offline')} hint={t('privacy.offlineHint')}>
          <Toggle checked={p.offlineMode} onChange={(v) => void patch({ privacy: { offlineMode: v } })} />
        </Row>
        <Row label={t('privacy.telemetry')} hint={t('privacy.telemetryHint')}>
          <span style={{ fontSize: 11.5, color: 'var(--muted-2)' }}>{t('privacy.none')}</span>
        </Row>
        <Row label={t('privacy.token')} hint={t('privacy.tokenHint')}>
          <TextField
            type="password"
            value={p.huggingFaceToken}
            placeholder="hf_…"
            onCommit={(v) => void patch({ privacy: { huggingFaceToken: v } })}
          />
        </Row>
      </div>
    </>
  )
}

function ServerPanel() {
  const { t } = useTranslation('settings')
  const settings = useStore((s) => s.settings)!
  const server = useStore((s) => s.server)
  const patch = useStore((s) => s.patchSettings)
  const toast = useStore((s) => s.toast)
  const [log, setLog] = useState<string[]>([])

  useEffect(() => api.server.onLog((line) => setLog((prev) => [...prev, line].slice(-120))), [])

  const s = settings.server

  return (
    <>
      <div>
        <h1 className="settings__title">{t('server.title')}</h1>
        <div className="settings__lede">{t('server.lede')}</div>
      </div>

      <div className={`card${server.running ? ' card--accent' : ''}`}>
        <Row
          label={t('server.server')}
          hint={server.running ? t('server.listening', { url: server.url }) : (server.error ?? t('server.stopped'))}
        >
          <Toggle
            checked={server.running}
            onChange={async (v) => {
              await patch({ server: { enabled: v } })
              if (v) {
                await attempt(
                  () => api.server.start(),
                  (message) => toast('error', t('server.startFailed'), message)
                )
              } else {
                await api.server.stop()
              }
            }}
          />
        </Row>
        <Row label={t('server.host')} hint={t('server.hostHint')}>
          <Segmented
            value={s.host}
            options={[
              { value: '127.0.0.1', label: t('server.localOnly') },
              { value: '0.0.0.0', label: t('server.network') }
            ]}
            onChange={(v) => void patch({ server: { host: v } })}
          />
        </Row>
        <Row label={t('server.port')} hint={t('server.portHint')}>
          <NumberField min={1024} max={65535} value={s.port} onCommit={(n) => void patch({ server: { port: n } })} />
        </Row>
        <Row label={t('server.apiKey')} hint={t('server.apiKeyHint')}>
          <TextField
            type="password"
            value={s.apiKey}
            placeholder={t('server.apiKeyPlaceholder')}
            onCommit={(v) => void patch({ server: { apiKey: v } })}
          />
        </Row>
        <Row label={t('server.cors')} hint={t('server.corsHint')}>
          <Toggle checked={s.cors} onChange={(v) => void patch({ server: { cors: v } })} />
        </Row>
      </div>

      <div className="card">
        <div className="card__head">
          <Icon name="terminal-window" style={{ color: 'var(--accent-text)' }} />
          <h2 className="card__title">{t('server.log')}</h2>
          <span className="spacer" />
          <span style={{ fontFamily: 'var(--mono)', fontSize: 10.5, color: 'var(--muted-2)' }}>
            {t('server.requests', { count: server.requests })}
          </span>
        </div>
        <div
          role="log"
          aria-label={t('server.log')}
          style={{
            padding: 'var(--s4)',
            fontFamily: 'var(--mono)',
            fontSize: 10.5,
            lineHeight: 1.8,
            color: 'var(--muted)',
            maxHeight: 220,
            overflowY: 'auto',
            userSelect: 'text'
          }}
        >
          {log.length ? log.map((line, i) => <div key={i}>{line}</div>) : <span>{t('common.nothingYet')}</span>}
        </div>
      </div>

      <div className="card">
        <div className="card__head">
          <Icon name="code" style={{ color: 'var(--accent-text)' }} />
          <h2 className="card__title">{t('server.tryIt')}</h2>
        </div>
        <div className="card__body">
          <pre
            style={{
              margin: 0,
              fontFamily: 'var(--mono)',
              fontSize: 11,
              lineHeight: 1.7,
              color: 'var(--text-2)',
              overflowX: 'auto',
              userSelect: 'text'
            }}
          >{`curl ${server.url ?? `http://${s.host}:${s.port}`}/v1/chat/completions \\
  -H "Content-Type: application/json" \\${s.apiKey ? `\n  -H "Authorization: Bearer $RORBU_API_KEY" \\` : ''}
  -d '{"model":"local","messages":[{"role":"user","content":"hello"}]}'`}</pre>
          {s.apiKey ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--s3)', marginTop: 'var(--s3)' }}>
              <span style={{ fontSize: 11, color: 'var(--muted-2)', flex: 1 }}>{t('server.keyPlaceholder')}</span>
              <button
                className="btn btn--ghost"
                onClick={() => {
                  void navigator.clipboard.writeText(
                    `curl ${server.url ?? `http://${s.host}:${s.port}`}/v1/chat/completions -H "Content-Type: application/json" -H "Authorization: Bearer ${s.apiKey}" -d '{"model":"local","messages":[{"role":"user","content":"hello"}]}'`
                  )
                  toast('success', t('server.copied'), t('server.copiedBody'))
                }}
              >
                <Icon name="copy" />
                <span>{t('server.copyWithKey')}</span>
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </>
  )
}

function AppearancePanel() {
  const { t } = useTranslation('settings')
  const f = useFormat()
  const settings = useStore((s) => s.settings)!
  const patch = useStore((s) => s.patchSettings)
  const a = settings.appearance
  const systemLanguage = LANGUAGE_NAMES[resolveLanguage('system', navigator.languages)]

  return (
    <>
      <div>
        <h1 className="settings__title">{t('appearance.title')}</h1>
        <div className="settings__lede">{t('appearance.lede')}</div>
      </div>

      <div className="card">
        <Row label={t('appearance.theme.label')} hint={t('appearance.theme.hint')}>
          <Segmented<ThemeSetting>
            value={a.theme}
            options={[
              { value: 'system', label: t('appearance.theme.system') },
              { value: 'light', label: t('appearance.theme.light') },
              { value: 'dark', label: t('appearance.theme.dark') }
            ]}
            onChange={(v) => void patch({ appearance: { theme: v } })}
          />
        </Row>
        <Row label={t('appearance.accent')} hint={t('appearance.accentHint')}>
          <AccentPicker value={a.accent} onChange={(c) => void patch({ appearance: { accent: c } })} />
        </Row>
        <Row label={t('appearance.scale')} hint={t('appearance.scaleHint')}>
          <Slider
            min={0.85}
            max={2}
            step={0.05}
            value={a.uiScale}
            display={`${f.decimal(a.uiScale * 100)} %`}
            onChange={(v) => void patch({ appearance: { uiScale: v } })}
          />
        </Row>
        <Row label={t('appearance.language.label')} hint={t('appearance.language.hint')}>
          <Select
            value={a.language}
            onChange={(e) => void patch({ appearance: { language: e.target.value as LanguageSetting } })}
          >
            <option value="system">{t('appearance.language.system', { name: systemLanguage })}</option>
            {LANGUAGES.map((l) => (
              <option key={l} value={l} lang={l}>
                {LANGUAGE_NAMES[l]}
              </option>
            ))}
          </Select>
        </Row>
        <Row label={t('appearance.statusBar')} hint={t('appearance.statusBarHint')}>
          <Toggle checked={a.showStatusBar} onChange={(v) => void patch({ appearance: { showStatusBar: v } })} />
        </Row>
        <Row label={t('appearance.motion')} hint={t('appearance.motionHint')}>
          <Toggle checked={a.reduceMotion} onChange={(v) => void patch({ appearance: { reduceMotion: v } })} />
        </Row>
      </div>
    </>
  )
}

function ShortcutsPanel() {
  const { t } = useTranslation('settings')
  // Straight from the table App.tsx implements, rather than a stored copy of it
  // that nothing kept in step.
  const platform = useStore((s) => s.platform)
  const shortcuts = defaultShortcuts(platform === 'darwin')
  return (
    <>
      <div>
        <h1 className="settings__title">{t('shortcuts.title')}</h1>
        <div className="settings__lede">{t('shortcuts.lede')}</div>
      </div>
      <div className="card">
        <dl className="shortcut-list">
          {(Object.keys(SHORTCUT_KEYS) as ShortcutId[]).map((id) => (
            <div className="shortcut-row" key={id}>
              <dt>{t(`shortcuts.${id}`)}</dt>
              <dd>
                <kbd>{shortcuts[id]}</kbd>
              </dd>
            </div>
          ))}
        </dl>
      </div>
    </>
  )
}

function AboutPanel() {
  const { t } = useTranslation('settings')
  const info = useStore((s) => s.appInfo)
  const hardware = useStore((s) => s.hardware)
  const settings = useStore((s) => s.settings)!
  const toast = useStore((s) => s.toast)

  return (
    <>
      <div>
        <h1 className="settings__title">{t('about.title')}</h1>
        <div className="settings__lede">{t('about.lede')}</div>
      </div>

      <div className="card">
        <dl className="kv">
          <dt>{t('about.version')}</dt>
          <dd>{info?.version}</dd>
          <dt>Electron</dt>
          <dd>{info?.electron}</dd>
          <dt>Node</dt>
          <dd>{info?.node}</dd>
          <dt>{t('about.platform')}</dt>
          <dd>
            {hardware?.os.distro} · {hardware?.os.arch}
          </dd>
          <dt>{t('about.appData')}</dt>
          <dd title={info?.userData}>{info?.userData}</dd>
          <dt>{t('about.models')}</dt>
          <dd title={settings.storage.modelsDir}>{settings.storage.modelsDir}</dd>
        </dl>
      </div>

      <div className="settings__actions">
        <button className="btn btn--lg" onClick={() => void api.app.checkForUpdates()}>
          <Icon name="arrows-clockwise" />
          {t('about.checkUpdates')}
        </button>
        <button className="btn btn--lg" onClick={() => void api.app.openLogsFolder()}>
          <Icon name="file-text" />
          {t('about.openLogs')}
        </button>
        <button className="btn btn--lg" onClick={() => void api.app.openExternal('https://github.com/ggml-org/llama.cpp')}>
          <Icon name="arrow-square-out" />
          llama.cpp
        </button>
        <button className="btn btn--lg" onClick={() => void api.app.openExternal('https://huggingface.co/models?library=gguf')}>
          <Icon name="arrow-square-out" />
          {t('about.gguf')}
        </button>
        <button
          className="btn btn--lg btn--danger"
          onClick={async () => {
            const confirmed = await useStore.getState().askConfirm({
              title: t('about.resetTitle'),
              body: t('about.resetBody'),
              detail: [
                t('about.resetDetail.prompt'),
                t('about.resetDetail.lists'),
                t('about.resetDetail.token'),
                t('about.resetDetail.server'),
                t('about.resetDetail.folders')
              ],
              confirmLabel: t('about.resetConfirm'),
              danger: true
            })
            if (!confirmed) return
            await api.settings.reset()
            toast('info', t('about.resetDone'), t('about.resetDoneBody'))
          }}
        >
          <Icon name="arrow-counter-clockwise" />
          {t('about.reset')}
        </button>
      </div>
    </>
  )
}

export function SettingsView() {
  const { t } = useTranslation('settings')
  const settings = useStore((s) => s.settings)
  const [section, setSection] = useState<Section>('compute')
  if (!settings) return null

  return (
    <div className="settings">
      <nav className="settings__nav" aria-labelledby="settings-nav-label">
        <div className="settings__nav-label" id="settings-nav-label">
          {t('nav.label')}
        </div>
        {SECTIONS.map((s) => (
          <button
            key={s.id}
            className={section === s.id ? 'is-active' : ''}
            aria-current={section === s.id ? 'page' : undefined}
            onClick={() => setSection(s.id)}
          >
            <Icon name={s.icon} style={{ fontSize: 13, color: section === s.id ? 'var(--accent-text)' : undefined }} />
            <span>{t(`nav.${s.id}`)}</span>
          </button>
        ))}
      </nav>

      <div className="settings__body">
        <div className="settings__inner">
          {section === 'compute' ? <ComputePanel /> : null}
          {section === 'inference' ? <InferencePanel /> : null}
          {section === 'storage' ? <StoragePanel /> : null}
          {section === 'agent' ? <AgentPanel /> : null}
          {section === 'privacy' ? <PrivacyPanel /> : null}
          {section === 'server' ? <ServerPanel /> : null}
          {section === 'companion' ? <CompanionPanel /> : null}
          {section === 'appearance' ? <AppearancePanel /> : null}
          {section === 'shortcuts' ? <ShortcutsPanel /> : null}
          {section === 'about' ? <AboutPanel /> : null}
        </div>
      </div>
    </div>
  )
}

const ACCENTS = [
  { value: '#9184d9', name: 'violet' },
  { value: '#84b6d9', name: 'blue' },
  { value: '#84d9a4', name: 'green' },
  { value: '#d9c184', name: 'yellow' },
  { value: '#d98484', name: 'red' }
] as const

/** Five swatches as one radio group, each with a name: they were five unlabeled buttons. */
function AccentPicker({ value, onChange }: { value: string; onChange: (accent: string) => void }) {
  const { t } = useTranslation('settings')
  const aria = useRowAria()
  const refs = useRef<(HTMLButtonElement | null)[]>([])
  const at = Math.max(0, ACCENTS.findIndex((a) => a.value === value))
  return (
    <div
      role="radiogroup"
      {...aria}
      style={{ display: 'flex', gap: 'var(--s2)' }}
      onKeyDown={(e) => {
        const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0
        if (!step) return
        e.preventDefault()
        const next = (at + step + ACCENTS.length) % ACCENTS.length
        onChange(ACCENTS[next].value)
        refs.current[next]?.focus()
      }}
    >
      {ACCENTS.map((c, i) => (
        <button
          key={c.value}
          ref={(el) => {
            refs.current[i] = el
          }}
          role="radio"
          aria-checked={value === c.value}
          aria-label={t(`appearance.accents.${c.name}`)}
          tabIndex={i === at ? 0 : -1}
          onClick={() => onChange(c.value)}
          title={t(`appearance.accents.${c.name}`)}
          className="swatch"
          style={{
            background: c.value,
            border: value === c.value ? '2px solid var(--text)' : '1px solid var(--border-strong)'
          }}
        />
      ))}
    </div>
  )
}

/**
 * A free-text setting: the system prompt, extra llama.cpp flags, the tokens.
 *
 * Bound straight to the setting, every keystroke went over IPC and back, and
 * the round trip re-set the field's value — the caret jumped to the end, and
 * typing in the middle of the system prompt came out as a jumble. The field
 * keeps its own text while it is being edited and saves after a pause, on
 * leaving the field, or when it goes away with an edit pending.
 */
function TextField({
  value,
  onCommit,
  multiline = false,
  rows,
  type = 'text',
  placeholder,
  label
}: {
  value: string
  onCommit: (value: string) => void
  multiline?: boolean
  rows?: number
  type?: 'text' | 'password'
  placeholder?: string
  label?: string
}) {
  const field = useDraftField(value, (v: string) => v, (text) => text, onCommit, 400)
  const aria = useRowAria(label)
  return multiline ? (
    <textarea className="input" rows={rows} placeholder={placeholder} aria-label={label} {...aria} {...field} />
  ) : (
    <input
      className="input input--wide"
      type={type}
      placeholder={placeholder}
      aria-label={label}
      spellCheck={type === 'password' ? false : undefined}
      autoComplete="off"
      {...aria}
      {...field}
    />
  )
}

/** A whole-number setting that only saves values inside its range. */
function NumberField({
  value,
  min,
  max,
  onCommit,
  title
}: {
  value: number
  min: number
  max: number
  onCommit: (n: number) => void
  title?: string
}) {
  const field = useDraftField(value, String, intIn(min, max), onCommit)
  const aria = useRowAria(title)
  return (
    <input className="input input--num" type="number" min={min} max={max} title={title} aria-label={title} {...aria} {...field} />
  )
}

/** A list setting edited as text: one entry per line, or comma separated. */
function ListField({
  value,
  separator,
  onCommit,
  placeholder,
  label
}: {
  value: string[]
  separator: ',' | '\n'
  onCommit: (list: string[]) => void
  placeholder?: string
  /** For a list outside a settings row, which would otherwise have no name. */
  label?: string
}) {
  const join = (list: string[]): string => list.join(separator === ',' ? ', ' : '\n')
  const field = useDraftField(value, join, listOf(separator), onCommit)
  const aria = useRowAria(label)
  return separator === ',' ? (
    <input className="input input--wide" placeholder={placeholder} aria-label={label} {...aria} {...field} />
  ) : (
    <textarea className="input" rows={4} placeholder={placeholder} aria-label={label} {...aria} {...field} />
  )
}
