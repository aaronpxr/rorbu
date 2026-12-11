import { useEffect, useState } from 'react'
import type { CatalogModel, Fit, QuantVariant } from '@shared/types'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { useBlurb, useFormat, type Formatters } from '../i18n'
import { useStore } from '../state/store'
import { api, attempt, friendlyError } from '../lib/api'
import { Icon } from '../components/ui'
import { isComposing } from '../lib/keys'

/** The fit verdict in the reader's language, from the verdict and its numbers. */
function fitLabel(t: TFunction<'models'>, f: Formatters, fit: Fit): string {
  if (fit.verdict === 'fits') return t('fit.fits', { size: f.gb(fit.requiredBytes, 1) })
  if (fit.verdict === 'tight') return fit.offloadLayers ? t('fit.tight', { count: fit.offloadLayers }) : t('fit.tightPlain')
  return t('fit.wontFit', { size: f.gb(Math.ceil(fit.requiredBytes / 1024 ** 3) * 1024 ** 3, 0) })
}

function FitBadge({ model }: { model: CatalogModel }) {
  const { t } = useTranslation('models')
  const f = useFormat()
  if (!model.fit) return null
  const icon =
    model.fit.verdict === 'fits' ? 'check-circle' : model.fit.verdict === 'tight' ? 'warning-circle' : 'prohibit'
  return (
    <span className={`fit fit--${model.fit.verdict}`}>
      <Icon name={icon} />
      <span>{fitLabel(t, f, model.fit)}</span>
    </span>
  )
}

function DownloadCard() {
  const { t } = useTranslation('models')
  const f = useFormat()
  const downloads = useStore((s) => s.downloads)
  const active = downloads.filter((d) => d.status !== 'done' && d.status !== 'cancelled')
  if (!active.length) return null

  return (
    <>
      {active.map((job) => {
        const pct = job.totalBytes ? (job.receivedBytes / job.totalBytes) * 100 : 0
        return (
          <div className="dl-card" key={job.id}>
            <div className="dl-card__head">
              <Icon
                name={job.status === 'error' ? 'warning-circle' : 'download-simple'}
                style={{ color: job.status === 'error' ? 'var(--danger)' : 'var(--accent-text)' }}
              />
              <span className="dl-card__name">
                {job.status === 'paused'
                  ? t('download.paused', { name: job.modelName })
                  : job.status === 'error'
                    ? t('download.failed', { name: job.modelName })
                    : t('download.downloading', { name: job.modelName })}
              </span>
              <span className="dl-card__meta">
                {job.quant} · {f.bytes(job.totalBytes)}
                {/* A split model is several files; saying so is the difference
                    between "stuck at 34%" and "on file 2 of 3". */}
                {job.partCount > 1 ? ` · ${t('download.part', { index: job.partIndex, count: job.partCount })}` : ''}
              </span>
              <span className="dl-card__rate">
                {job.status === 'error'
                  ? job.error
                    ? friendlyError(job.error)
                    : ''
                  : job.status === 'verifying'
                    ? t('download.verifying')
                    : t('download.rate', { received: f.bytes(job.receivedBytes), speed: f.bytes(job.bytesPerSec), eta: f.eta(job.etaSeconds) })}
              </span>
              {job.status === 'downloading' ? (
                <button
                  className="icon-btn"
                  title={t('download.pause')}
                  aria-label={t('download.pause')}
                  onClick={() => void api.downloads.pause(job.id)}
                >
                  <Icon name="pause" />
                </button>
              ) : job.status === 'paused' ? (
                <button
                  className="icon-btn"
                  title={t('download.resume')}
                  aria-label={t('download.resume')}
                  onClick={() => void api.downloads.resume(job.id)}
                >
                  <Icon name="play" />
                </button>
              ) : null}
              <button
                className="icon-btn"
                title={t('download.cancel')}
                aria-label={t('download.cancel')}
                onClick={() => void api.downloads.cancel(job.id)}
              >
                <Icon name="x" />
              </button>
            </div>
            <span
              className="meter meter--tall"
              role="progressbar"
              aria-label={t('download.progress')}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(pct)}
            >
              <span className="meter__fill" style={{ width: `${pct}%` }} />
            </span>
          </div>
        )
      })}
    </>
  )
}

function CatalogCard({ model, expert }: { model: CatalogModel; expert: boolean }) {
  const { t } = useTranslation('models')
  const f = useFormat()
  const blurb = useBlurb()
  const expandedRepo = useStore((s) => s.expandedRepo)
  const setExpandedRepo = useStore((s) => s.setExpandedRepo)
  const toast = useStore((s) => s.toast)
  const [busy, setBusy] = useState(false)

  const load = (): void => {
    const state = useStore.getState()
    const stem = model.repo.split('/').pop()!.toLowerCase()
    const match =
      state.models.find((m) => m.repo.toLowerCase() === model.repo.toLowerCase()) ??
      state.models.find((m) => m.repo.toLowerCase().includes(stem)) ??
      state.models.find((m) => m.name.toLowerCase() === model.name.toLowerCase())
    if (match) void state.loadModel(match.id)
    else toast('warn', t('card.notInLibrary', { name: model.name }), t('card.notInLibraryBody'))
  }

  const get = async (): Promise<void> => {
    setBusy(true)
    await attempt(
      () => api.downloads.start({ repo: model.repo, modelName: model.name }),
      (message) => toast('error', t('card.startFailed', { name: model.name }), message)
    )
    setBusy(false)
  }

  return (
    <div className={`model-card${model.installed ? ' model-card--installed' : ''}`}>
      <div className="model-card__head">
        <div style={{ minWidth: 0, flex: 1 }}>
          <div className="model-card__name">{model.name}</div>
          <div className="model-card__repo" title={model.repo}>
            {model.repo}
          </div>
        </div>
        {model.installed ? <span className="tag">{t('card.installed')}</span> : null}
      </div>

      <div className="model-card__blurb">{blurb(model.blurb)}</div>

      <div className="model-card__specs">
        <span className="chip">{f.bytes(model.defaultSizeBytes)}</span>
        <span className="chip">{t('card.ctx', { value: f.tokens(model.contextLength) })}</span>
        <span className="chip">
          {model.capabilities
            .filter((c) => c !== 'tools')
            .map((c) => t(`capability.${c}`))
            .join(' · ')}
        </span>
        {model.downloads ? (
          <span className="chip" title={t('card.downloads', { value: f.compact(model.downloads) })}>
            ↓ {f.compact(model.downloads)}
          </span>
        ) : null}
      </div>

      <div className="model-card__foot">
        <FitBadge model={model} />
        {/* The table this opens is rendered only in expert mode, so off, the
            button was a click that did nothing visible. */}
        {expert ? (
          <button
            className="btn"
            title={t('card.quants')}
            aria-label={t('card.quants')}
            aria-expanded={expandedRepo === model.repo}
            onClick={() => setExpandedRepo(expandedRepo === model.repo ? null : model.repo)}
          >
            <Icon name="sliders" />
          </button>
        ) : null}
        {model.installed ? (
          <button className="btn btn--accent" onClick={() => void load()}>
            {t('card.load')}
          </button>
        ) : (
          <button className="btn btn--accent" disabled={busy} onClick={() => void get()}>
            <Icon name={busy ? 'spinner-gap' : 'download-simple'} className={busy ? 'spin' : undefined} />
            <span>{model.fit?.verdict === 'wont-fit' ? t('card.getAnyway') : t('card.get')}</span>
          </button>
        )}
      </div>
    </div>
  )
}

function QuantTable({ repo }: { repo: string }) {
  const { t } = useTranslation('models')
  const [variants, setVariants] = useState<QuantVariant[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const hardware = useStore((s) => s.hardware)
  const setExpandedRepo = useStore((s) => s.setExpandedRepo)
  const toast = useStore((s) => s.toast)

  useEffect(() => {
    setVariants(null)
    setError(null)
    void attempt(
      () => api.catalog.variants(repo),
      (message) => setError(message)
    ).then((list) => list && setVariants(list))
  }, [repo])

  const gpu = hardware?.gpus[hardware.activeGpuIndex]

  return (
    <div className="quant-table">
      <div className="quant-table__head">
        <Icon name="sliders" style={{ color: 'var(--accent-text)' }} />
        <span>{t('quant.title', { name: repo.split('/').pop() })}</span>
        <span className="spacer" />
        <button className="btn btn--ghost" onClick={() => setExpandedRepo(null)}>
          {t('quant.collapse')}
        </button>
      </div>

      {error ? <div className="quant-table__note" style={{ color: 'var(--danger)' }}>{error}</div> : null}
      {!variants && !error ? <div className="quant-table__note">{t('quant.reading')}</div> : null}

      {variants ? (
        <>
          <div className="quant-table__grid">
            <div className="h">{t('quant.col.quant')}</div>
            <div className="h">{t('quant.col.size')}</div>
            <div className="h">{t('quant.col.memory')}</div>
            <div className="h">{t('quant.col.speed')}</div>
            <div className="h">{t('quant.col.quality')}</div>
            <div className="h" />

            {variants.map((v) => (
              <Row key={v.quant} variant={v} repo={repo} onDownload={() => toast('info', t('quant.downloading', { quant: v.quant }))} />
            ))}
          </div>
          <div className="quant-table__note">
            {t('quant.note', { device: gpu?.model ?? hardware?.cpu.brand ?? t('quant.machine') })}
          </div>
        </>
      ) : null}
    </div>
  )
}

function Row({ variant, repo, onDownload }: { variant: QuantVariant; repo: string; onDownload: () => void }) {
  const { t } = useTranslation('models')
  const f = useFormat()
  const toast = useStore((s) => s.toast)
  const tooBig = variant.fit.verdict === 'wont-fit'

  return (
    <>
      <div className={`mono${variant.recommended ? ' row-rec' : ''}`}>{variant.quant}</div>
      <div className="mono">{f.bytes(variant.sizeBytes)}</div>
      <div className="mono">{f.gb(variant.vramBytes, 0)}</div>
      <div className="mono">{variant.estTokensPerSec === null ? '—' : f.decimal(variant.estTokensPerSec)}</div>
      <div className="mono" style={{ color: variant.qualityDelta < -3 ? 'var(--warn)' : undefined }}>
        {variant.qualityDelta === 0 ? t('quant.lossless') : `${f.decimal(variant.qualityDelta, 1)} %`}
      </div>
      <div>
        {tooBig ? (
          <span style={{ color: 'var(--muted-2)', fontSize: 11 }}>{t('quant.tooLarge')}</span>
        ) : (
          <button
            className={variant.recommended ? 'btn btn--accent' : 'btn'}
            onClick={async () => {
              await attempt(
                () => api.downloads.start({ repo, quant: variant.quant, modelName: repo.split('/').pop() }),
                (message) => toast('error', t('quant.startFailed'), message)
              )
              onDownload()
            }}
          >
            {variant.recommended ? t('quant.recommended') : t('quant.get')}
          </button>
        )}
      </div>
    </>
  )
}

function InstalledSection() {
  const { t } = useTranslation('models')
  const f = useFormat()
  const models = useStore((s) => s.models)
  const engine = useStore((s) => s.engine)
  const loadModel = useStore((s) => s.loadModel)
  const toast = useStore((s) => s.toast)
  const askConfirm = useStore((s) => s.askConfirm)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [draft, setDraft] = useState('')

  const commitRename = async (id: string): Promise<void> => {
    const name = draft.trim()
    setRenaming(null)
    if (!name) return
    await attempt(
      () => api.models.update(id, { name: name.slice(0, 80) }),
      (message) => toast('error', t('installed.renameFailed'), message)
    )
  }

  if (!models.length) return null

  return (
    <div>
      <div className="section-head">
        <h2 className="section-head__label">{t('installed.title')}</h2>
        <span className="section-head__rule" />
        <button className="btn btn--ghost" onClick={() => void api.models.rescan()}>
          <Icon name="arrows-clockwise" />
          {t('installed.rescan')}
        </button>
      </div>

      <div className="model-grid">
        {models.map((m) => {
          const active = engine?.modelId === m.id
          return (
            <div className={`model-card${active ? ' model-card--installed' : ''}`} key={m.id}>
              <div className="model-card__head">
                <div style={{ minWidth: 0, flex: 1 }}>
                  {renaming === m.id ? (
                    <input
                      autoFocus
                      aria-label={t('installed.nameField')}
                      className="conv__rename"
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onBlur={() => void commitRename(m.id)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !isComposing(e)) {
                          e.preventDefault()
                          void commitRename(m.id)
                        } else if (e.key === 'Escape') {
                          e.preventDefault()
                          setRenaming(null)
                        }
                      }}
                    />
                  ) : (
                    <div
                      className="model-card__name"
                      title={t('installed.renameHint')}
                      onDoubleClick={() => {
                        setDraft(m.name)
                        setRenaming(m.id)
                      }}
                    >
                      {m.name}
                    </div>
                  )}
                  <div className="model-card__repo" title={m.path}>
                    {m.repo || m.filename}
                  </div>
                </div>
                {active ? <span className="tag">{t('installed.loaded')}</span> : null}
              </div>

              <div className="model-card__specs">
                <span className="chip">{m.quant}</span>
                <span className="chip">{f.bytes(m.sizeBytes)}</span>
                <span className="chip">{t('card.ctx', { value: f.tokens(m.maxContextLength) })}</span>
                <span className="chip">{m.params}</span>
                {m.measuredTokensPerSec ? (
                  <span className="chip">{t('installed.measured', { value: f.decimal(m.measuredTokensPerSec, 1) })}</span>
                ) : null}
              </div>

              <div className="model-card__foot">
                <span style={{ fontSize: 11, color: 'var(--muted-2)' }}>{m.arch}</span>
                <button
                  className="btn"
                  title={t('installed.rename')}
                  aria-label={t('installed.rename')}
                  onClick={() => {
                    setDraft(m.name)
                    setRenaming(m.id)
                  }}
                >
                  <Icon name="pencil-simple" />
                </button>
                <button
                  className="btn"
                  title={t('installed.reveal')}
                  aria-label={t('installed.reveal')}
                  onClick={() => void api.app.showItemInFolder(m.path)}
                >
                  <Icon name="folder-open" />
                </button>
                <button
                  className="btn btn--danger"
                  title={t('installed.delete')}
                  aria-label={t('installed.delete')}
                  onClick={async () => {
                    const confirmed = await askConfirm({
                      title: t('delete.title', { name: m.name }),
                      body: t('delete.body'),
                      detail: [
                        t('delete.frees', { size: f.bytes(m.sizeBytes) }),
                        m.repo ? t('delete.from', { repo: m.repo }) : m.filename,
                        active
                          ? t('delete.loaded')
                          : t('delete.lastUsed', { when: m.lastUsedAt ? f.relative(m.lastUsedAt) : t('delete.never') })
                      ],
                      confirmLabel: t('delete.confirm'),
                      danger: true
                    })
                    if (!confirmed) return
                    const ok = await attempt(() => api.models.remove(m.id))
                    if (ok) toast('success', t('delete.done', { name: m.name }), t('delete.freed', { size: f.bytes(m.sizeBytes) }))
                  }}
                >
                  <Icon name="trash" />
                </button>
                <button className="btn btn--accent" disabled={active} onClick={() => void loadModel(m.id)}>
                  {active ? t('installed.loaded') : t('installed.load')}
                </button>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function ModelsView() {
  const { t } = useTranslation('models')
  const f = useFormat()
  const blurb = useBlurb()
  const models = useStore((s) => s.models)
  const recommended = useStore((s) => s.recommended)
  const trending = useStore((s) => s.trending)
  const searchResults = useStore((s) => s.searchResults)
  const searchQuery = useStore((s) => s.searchQuery)
  const search = useStore((s) => s.search)
  const expandedRepo = useStore((s) => s.expandedRepo)
  const hardware = useStore((s) => s.hardware)
  const toast = useStore((s) => s.toast)
  const [expert, setExpert] = useState(true)
  const [query, setQuery] = useState(searchQuery)

  useEffect(() => {
    const timer = setTimeout(() => {
      if (query !== searchQuery) void search(query)
    }, 320)
    return () => clearTimeout(timer)
  }, [query, search, searchQuery])

  const totalBytes = models.reduce((n, m) => n + m.sizeBytes, 0)

  return (
    <div className="pane">
      <div className="topbar">
        <h1 className="topbar__title">{t('view.title')}</h1>
        <span style={{ color: 'var(--muted-2)', fontSize: 11.5 }}>
          {t('view.summary', { count: models.length, size: f.gb(totalBytes) })}
          {hardware ? ` · ${t('view.free', { size: f.gb(hardware.storage.diskFreeBytes, 0) })}` : ''}
        </span>
        <span className="spacer" />
        <div className="search-input">
          <Icon name="magnifying-glass" style={{ fontSize: 12 }} />
          <input
            value={query}
            aria-label={t('view.search')}
            placeholder={t('view.search')}
            onChange={(e) => setQuery(e.target.value)}
          />
          {query ? (
            <button
              className="icon-btn"
              style={{ width: 16, height: 16 }}
              title={t('view.clear')}
              aria-label={t('view.clear')}
              onClick={() => {
                setQuery('')
                void search('')
              }}
            >
              <Icon name="x" style={{ fontSize: 11 }} />
            </button>
          ) : null}
        </div>
        <button className="btn" aria-label={t('view.import')} onClick={() => void api.models.importFiles()}>
          <Icon name="folder-open" />
          <span className="btn__label">{t('view.import')}</span>
        </button>
        <button className={`btn${expert ? ' btn--accent' : ''}`} aria-pressed={expert} aria-label={t('view.expert')} onClick={() => setExpert((v) => !v)}>
          <Icon name="sliders" />
          <span className="btn__label">{t('view.expert')}</span>
        </button>
      </div>

      <div className="models">
        <div className="models__inner">
          <DownloadCard />

          {searchResults ? (
            <div>
              <div className="section-head">
                <h2 className="section-head__label">{t('view.results', { query: searchQuery })}</h2>
                <span className="section-head__rule" />
              </div>
              {searchResults.length === 0 ? (
                <div style={{ color: 'var(--muted-2)', fontSize: 12 }}>
                  {t('view.noResults')}
                </div>
              ) : (
                <div className="model-grid">
                  {searchResults.map((m) => (
                    <CatalogCard key={m.repo} model={m} expert={expert} />
                  ))}
                </div>
              )}
              {/* The quantisation table opened from a search result had nowhere
                  to render: it only existed below the recommendations (U22). */}
              {expert && expandedRepo ? <QuantTable repo={expandedRepo} /> : null}
            </div>
          ) : (
            <>
              <InstalledSection />

              <div>
                <div className="section-head">
                  <h2 className="section-head__label">{t('view.recommended')}</h2>
                  <span className="section-head__rule" />
                </div>
                {recommended.length ? (
                  <div className="model-grid">
                    {recommended.map((m) => (
                      <CatalogCard key={m.repo} model={m} expert={expert} />
                    ))}
                  </div>
                ) : (
                  <div style={{ color: 'var(--muted-2)', fontSize: 12 }}>
                    {t('view.noCatalogue')}
                  </div>
                )}
              </div>

              {expert && expandedRepo ? <QuantTable repo={expandedRepo} /> : null}

              <div>
                <div className="section-head">
                  <h2 className="section-head__label">{t('view.trending')}</h2>
                  <span className="section-head__rule" />
                </div>
                {trending.slice(0, 8).map((m) => (
                  <div className="trend-row" key={m.repo}>
                    <Icon name="cube" style={{ color: 'var(--accent-text)' }} />
                    <span className="trend-row__name">{m.name}</span>
                    <span className="trend-row__size">{f.bytes(m.defaultSizeBytes)}</span>
                    <span className="trend-row__blurb">{blurb(m.blurb)}</span>
                    {m.downloads ? (
                      <span className="trend-row__dl" title={t('card.downloads', { value: f.compact(m.downloads) })}>
                        ↓ {f.compact(m.downloads)}
                      </span>
                    ) : null}
                    <button
                      className="btn"
                      disabled={m.installed}
                      onClick={async () => {
                        await attempt(
                          () => api.downloads.start({ repo: m.repo, modelName: m.name }),
                          (message) => toast('error', t('quant.startFailed'), message)
                        )
                      }}
                    >
                      {m.installed ? t('view.installed') : t('view.get')}
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
