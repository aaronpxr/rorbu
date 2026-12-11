import { useCallback, useEffect, useRef, useState } from 'react'
import type { IndexStatus, RetrievalHit } from '@shared/types'
import { useStore } from '../state/store'
import { api, attempt } from '../lib/api'
import { Trans, useTranslation } from 'react-i18next'
import { useFormat } from '../i18n'
import { Icon, Modal } from '../components/ui'
import { isComposing } from '../lib/keys'

/**
 * Building and querying the project's search index.
 *
 * The catalogue has shipped an embedding model since the first release, blurbed
 * "Embeddings for file search", and nothing consumed it. This is the surface
 * that makes it true — and the same index is what `search_project` gives the
 * agent, which is where most of the value is.
 */
const PHASES = ['scanning', 'embedding', 'writing'] as const

export function SearchPanel({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('code')
  const f = useFormat()
  const phase = (p?: string): string =>
    p && (PHASES as readonly string[]).includes(p) ? t(`search.phase.${p as (typeof PHASES)[number]}`) : (p ?? '')
  const project = useStore((s) => s.project)
  const models = useStore((s) => s.models)
  const toast = useStore((s) => s.toast)
  const setMode = useStore((s) => s.setMode)

  const projectPath = project?.path
  const [status, setStatus] = useState<IndexStatus | null>(null)
  const [progress, setProgress] = useState<{ phase: string; done: number; total: number } | null>(null)
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<RetrievalHit[] | null>(null)
  const [searching, setSearching] = useState(false)
  const input = useRef<HTMLInputElement>(null)

  const hasEmbedder = models.some((m) => m.capabilities.includes('embedding'))

  const refresh = useCallback((): void => {
    if (!projectPath) return
    void attempt(() => api.index.status(projectPath)).then((s) => s && setStatus(s))
  }, [projectPath])

  useEffect(refresh, [refresh])

  useEffect(
    () =>
      api.index.onProgress((p) => {
        if (p.phase === 'changed' || p.phase === 'done') {
          setProgress(null)
          refresh()
          return
        }
        setProgress({ phase: p.phase, done: p.done ?? 0, total: p.total ?? 0 })
      }),
    [refresh]
  )

  const build = async (): Promise<void> => {
    if (!projectPath) return
    setProgress({ phase: 'scanning', done: 0, total: 0 })
    const result = await attempt(
      () => api.index.build(projectPath),
      (message) => {
        setProgress(null)
        toast('error', t('search.indexFailed'), message)
      }
    )
    setProgress(null)
    if (result) {
      setStatus(result)
      toast('success', t('search.built'), t('search.builtBody', { chunks: f.count(result.chunks), files: f.count(result.files) }))
    }
  }

  const search = async (): Promise<void> => {
    if (!projectPath || !query.trim()) return
    setSearching(true)
    const result = await attempt(
      () => api.index.search(projectPath, query.trim(), 12),
      (message) => toast('error', t('search.failed'), message)
    )
    setSearching(false)
    setHits(result ?? [])
  }

  const building = Boolean(progress)

  return (
    <Modal title={t('search.title')} icon="magnifying-glass" width={820} onClose={onClose}>
      {!hasEmbedder ? (
        <div className="search-setup">
          <Icon name="cube" style={{ color: 'var(--accent-text)', fontSize: 20 }} />
          <div>
            <div className="search-setup__title">{t('search.needModel')}</div>
            <p>
              <Trans t={t} i18nKey="search.needModelBody" components={{ strong: <strong /> }} />
            </p>
          </div>
          <button
            className="btn btn--accent"
            onClick={() => {
              setMode('models')
              onClose()
            }}
          >
            <Icon name="download-simple" />
            <span>{t('search.openCatalogue')}</span>
          </button>
        </div>
      ) : (
        <>
          <div className="search-status">
            <Icon
              name={status?.exists ? 'check-circle' : 'circle-dashed'}
              style={{ color: status?.exists ? 'var(--accent-mid)' : 'var(--muted-2)' }}
            />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div className="search-status__line">
                {status?.exists
                  ? t('search.status', { chunks: f.count(status.chunks), files: f.count(status.files) })
                  : t('search.noIndex')}
              </div>
              <div className="search-status__sub">
                {building
                  ? progress?.total
                    ? t('search.progress', { phase: phase(progress.phase), done: f.count(progress.done), total: f.count(progress.total) })
                    : phase(progress?.phase)
                  : status?.builtAt
                    ? t('search.builtAt', { when: f.relative(status.builtAt) })
                    : t('search.buildOnce')}
              </div>
              {building && progress?.total ? (
                <span className="meter meter--tall" style={{ marginTop: 'var(--s2)' }}>
                  <span className="meter__fill" style={{ width: `${(progress.done / progress.total) * 100}%` }} />
                </span>
              ) : null}
            </div>
            {building ? (
              <button className="btn btn--danger" onClick={() => void api.index.cancel()}>
                <Icon name="x" />
                <span>{t('search.cancel')}</span>
              </button>
            ) : (
              <>
                {status?.exists ? (
                  <button
                    className="btn"
                    title={t('search.remove')}
                    aria-label={t('search.remove')}
                    onClick={async () => {
                      if (!projectPath) return
                      await attempt(() => api.index.remove(projectPath))
                      setHits(null)
                      refresh()
                    }}
                  >
                    <Icon name="trash" />
                  </button>
                ) : null}
                <button className="btn btn--accent" onClick={() => void build()}>
                  <Icon name="arrows-clockwise" />
                  <span>{status?.exists ? t('search.rebuild') : t('search.build')}</span>
                </button>
              </>
            )}
          </div>

          {/* The index knew it had fallen behind (A8) and nothing showed it:
              hits quoted old text at old line numbers without a word. */}
          {status?.exists && status.stale && !building ? (
            <div className="search-stale" role="status">
              <Icon name="warning" />
              <span>{t('search.stale', { count: status.changedFiles })}</span>
              <button className="btn" onClick={() => void build()}>
                <Icon name="arrows-clockwise" />
                <span>{t('search.update')}</span>
              </button>
            </div>
          ) : null}

          {status?.exists ? (
            <>
              <div className="search-input" style={{ width: '100%', margin: 'var(--s4) 0' }}>
                <Icon name="magnifying-glass" style={{ fontSize: 12 }} />
                <input
                  ref={input}
                  autoFocus
                  value={query}
                  placeholder={t('search.placeholder')}
                  aria-label={t('search.title')}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !isComposing(e)) {
                      e.preventDefault()
                      void search()
                    }
                  }}
                />
                {searching ? <Icon name="spinner-gap" className="spin" /> : null}
              </div>

              {hits === null ? (
                <div className="quant-table__note">{t('search.hint')}</div>
              ) : hits.length === 0 ? (
                <div className="quant-table__note">{t('search.nothing')}</div>
              ) : (
                <div className="search-hits">
                  {hits.map((hit) => (
                    <div className={`search-hit${hit.stale ? ' search-hit--stale' : ''}`} key={`${hit.path}:${hit.startLine}`}>
                      <div className="search-hit__head">
                        <Icon name="file-code" style={{ color: 'var(--accent-text)' }} />
                        <span>
                          {hit.path}:{hit.startLine}–{hit.endLine}
                        </span>
                        {hit.stale ? (
                          <span className="search-hit__stale" title={t('search.hitStaleHint')}>
                            <Icon name="warning" />
                            {t('search.hitStale')}
                            <span className="sr-only">{`. ${t('search.hitStaleHint')}`}</span>
                          </span>
                        ) : null}
                        <span className="spacer" />
                        <span className="search-hit__score">{f.decimal(hit.score, 2)}</span>
                      </div>
                      <pre>{hit.text.slice(0, 1400)}</pre>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : null}
        </>
      )}
    </Modal>
  )
}
