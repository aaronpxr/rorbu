import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useStore } from '../state/store'
import { api, attempt } from '../lib/api'
import { useFormat } from '../i18n'
import { Icon, Modal, Row, Select } from '../components/ui'

interface External {
  id: string
  label: string
  endpoint: string
  kind: string
  models: string[]
}

export function ModelPicker() {
  const { t } = useTranslation('overlays')
  const f = useFormat()
  const open = useStore((s) => s.modelPickerOpen)
  const models = useStore((s) => s.models)
  const engine = useStore((s) => s.engine)
  const settings = useStore((s) => s.settings)
  const loadModel = useStore((s) => s.loadModel)
  const setMode = useStore((s) => s.setMode)
  const [externals, setExternals] = useState<External[]>([])
  const [query, setQuery] = useState('')

  useEffect(() => {
    if (!open) return
    setQuery('')
    void attempt(() => api.engine.probe()).then((list) => setExternals(list ?? []))
  }, [open])

  if (!open) return null

  const close = (): void => useStore.setState({ modelPickerOpen: false })
  const needle = query.trim().toLowerCase()
  const visible = needle
    ? models.filter((m) => `${m.name} ${m.repo} ${m.quant}`.toLowerCase().includes(needle))
    : models
  // An Ollama or LM Studio model can be the one loaded while the library is
  // empty; "no models installed" read as if nothing could be used at all.
  const externalLoaded = Boolean(engine?.modelId?.startsWith('external:'))

  return (
    <Modal
      title={t('picker.title')}
      icon="cube"
      onClose={close}
      footer={
        <>
          <button
            className="btn"
            onClick={() => {
              close()
              setMode('models')
            }}
          >
            <Icon name="download-simple" />
            {t('picker.getMore')}
          </button>
          <button className="btn" onClick={() => void api.models.importFiles()}>
            <Icon name="folder-open" />
            {t('picker.import')}
          </button>
          <span className="spacer" />
          {engine?.modelId ? (
            <button
              className="btn btn--danger"
              onClick={() => {
                void useStore.getState().unloadModel()
                close()
              }}
            >
              <Icon name="eject" />
              {t('picker.unload')}
            </button>
          ) : null}
        </>
      }
    >
      <div className="search-input" style={{ width: '100%', marginBottom: 'var(--s4)' }}>
        <Icon name="magnifying-glass" style={{ fontSize: 12 }} />
        <input
          autoFocus
          value={query}
          aria-label={t('picker.filter')}
          placeholder={t('picker.filter')}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>

      {visible.length === 0 ? (
        <div style={{ color: 'var(--muted-2)', fontSize: 12.5, padding: '12px 0' }}>
          {models.length
            ? t('picker.nothing', { query })
            : externalLoaded || externals.length
              ? t('picker.emptyExternal')
              : t('picker.empty')}
        </div>
      ) : null}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--s2)' }}>
        {visible.map((m) => {
          const active = engine?.modelId === m.id
          return (
            <button
              key={m.id}
              className={`onboard__option${active ? ' is-picked' : ''}`}
              aria-current={active ? 'true' : undefined}
              onClick={() => void loadModel(m.id)}
            >
              <Icon name={active ? 'check-circle' : 'cube'} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="onboard__option-title">
                  {m.name}
                  <span className="chip">{m.quant}</span>
                  {m.capabilities.includes('vision') ? <span className="tag tag--muted">{t('picker.vision')}</span> : null}
                  {m.capabilities.includes('reasoning') ? <span className="tag tag--muted">{t('picker.reasons')}</span> : null}
                </div>
                <div className="onboard__option-sub">
                  {f.bytes(m.sizeBytes)} · {t('picker.ctx', { value: f.tokens(m.maxContextLength) })} · {m.params} · {m.arch}
                  {m.measuredTokensPerSec ? ` · ${t('picker.measured', { value: f.decimal(m.measuredTokensPerSec, 1) })}` : ''}
                </div>
              </div>
            </button>
          )
        })}
      </div>

      {externals.length ? (
        <>
          <div className="section-head" style={{ marginTop: 'var(--s5)' }}>
            <h3 className="section-head__label">{t('picker.alsoRunning')}</h3>
            <span className="section-head__rule" />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--s2)' }}>
            {externals.flatMap((provider) =>
              provider.models.slice(0, 8).map((name) => {
                const id = `external:${provider.id}:${name}`
                const active = engine?.modelId === id
                return (
                  <button
                    key={id}
                    className={`onboard__option${active ? ' is-picked' : ''}`}
                    aria-current={active ? 'true' : undefined}
                    onClick={() => void loadModel(id)}
                  >
                    <Icon name={active ? 'check-circle' : 'plugs-connected'} />
                    <div>
                      <div className="onboard__option-title">{name}</div>
                      <div className="onboard__option-sub">
                        {provider.label} · {provider.endpoint}
                      </div>
                    </div>
                  </button>
                )
              })
            )}
          </div>
        </>
      ) : null}

      {settings ? (
        <div style={{ marginTop: 'var(--s4)', border: '1px solid var(--border)', borderRadius: 'var(--r-xl)' }}>
          <Row label={t('picker.contextLength')} hint={t('picker.contextHint')}>
            <Select
              value={settings.inference.contextLength}
              onChange={(e) =>
                void useStore.getState().patchSettings({ inference: { contextLength: Number(e.target.value) } })
              }
            >
              {[2048, 4096, 8192, 16384, 32768, 65536, 131072].map((n) => (
                <option key={n} value={n}>
                  {f.tokens(n)}
                </option>
              ))}
            </Select>
          </Row>
        </div>
      ) : null}
    </Modal>
  )
}
