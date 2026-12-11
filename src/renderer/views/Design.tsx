import { useEffect, useMemo, useRef, useState } from 'react'
import hljs from '../lib/highlight'
import type { Attachment, DesignProgress, DesignProject, DesignSummary, Viewport } from '@shared/types'
import { withPreviewCsp } from '@shared/preview'
import { resolveVersion } from '@shared/design'
import { selectDesignProgress, selectDesignWorking, useStore } from '../state/store'
import { api, attempt } from '../lib/api'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { useFormat } from '../i18n'
import { Icon, Modal, Tabs, useAutoGrow } from '../components/ui'
import { ModelChip } from '../components/ModelChip'
import { isComposing, isSendKey } from '../lib/keys'

/**
 * The generated page runs from a blob URL rather than srcdoc: a blob document
 * has its own CSP, so the design's own inline script actually works, while the
 * sandbox attribute still keeps it away from our origin.
 *
 * No allow-popups: the main process turns window.open into shell.openExternal,
 * which would let a generated page open a URL of its choosing in the user's
 * real browser. Nothing a design needs is worth that.
 */
function Preview({ html, viewport }: { html: string; viewport: Viewport }) {
  const { t } = useTranslation('design')
  const [url, setUrl] = useState<string | null>(null)

  useEffect(() => {
    // Re-applied here as well as on save, so versions written before the
    // policy existed render under it too.
    const blob = new Blob([withPreviewCsp(html)], { type: 'text/html' })
    const objectUrl = URL.createObjectURL(blob)
    setUrl(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [html])

  return (
    <div className="canvas">
      <div className={`canvas__frame${viewport === 'desktop' ? '' : ` canvas__frame--${viewport}`}`}>
        {url ? <iframe src={url} sandbox="allow-scripts allow-forms" title={t('preview.title')} /> : null}
      </div>
    </div>
  )
}

function CodeTab() {
  const { t } = useTranslation('design')
  const design = useStore((s) => s.design)
  const version = design ? resolveVersion(design.versions, design.currentVersion) : undefined
  const files = version?.files ?? []
  const [active, setActive] = useState(0)
  const file = files[Math.min(active, files.length - 1)]

  const highlighted = useMemo(() => {
    if (!file) return ''
    try {
      return hljs.highlight(file.content, {
        language: file.language === 'tsx' || file.language === 'jsx' ? 'javascript' : file.language,
        ignoreIllegals: true
      }).value
    } catch {
      return file.content.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`)
    }
  }, [file])

  if (!files.length) {
    return (
      <div className="empty">
        <div>
          <h2>{t('code.emptyTitle')}</h2>
          <p>{t('code.emptyBody')}</p>
        </div>
      </div>
    )
  }

  return (
    <div className="design-code">
      <div className="design-code__files" role="group" aria-label={t('code.files')}>
        {files.map((f, i) => (
          <button
            key={f.path}
            className={`design-code__file${i === active ? ' is-active' : ''}`}
            aria-pressed={i === active}
            onClick={() => setActive(i)}
          >
            <Icon
              name={f.language === 'css' ? 'file-css' : f.language === 'tsx' ? 'file-tsx' : 'file-code'}
              style={{ color: i === active ? 'var(--accent-text)' : undefined }}
            />
            <span>{f.path}</span>
          </button>
        ))}
      </div>
      <div className="design-code__view">
        <button
          className="design-code__copy"
          title={t('code.copy')}
          aria-label={t('code.copy')}
          onClick={() => {
            void navigator.clipboard.writeText(file.content)
            useStore.getState().toast('success', t('code.copied'), file.path)
          }}
        >
          <Icon name="copy" />
        </button>
        <pre>
          <code className="hljs" dangerouslySetInnerHTML={{ __html: highlighted }} />
        </pre>
      </div>
    </div>
  )
}

function Composer() {
  const { t } = useTranslation('design')
  const [text, setText] = useState('')
  const [references, setReferences] = useState<Attachment[]>([])
  const ref = useRef<HTMLTextAreaElement>(null)
  const working = useStore(selectDesignWorking)
  const promptDesign = useStore((s) => s.promptDesign)
  const activeDesignId = useStore((s) => s.activeDesignId)
  const engine = useStore((s) => s.engine)
  const models = useStore((s) => s.models)
  const toast = useStore((s) => s.toast)
  useAutoGrow(ref, text, 160)

  const canSee = models.find((m) => m.id === engine?.modelId)?.capabilities.includes('vision') ?? false

  const submit = (): void => {
    const value = text.trim()
    if (!value || working) return
    setText('')
    const attached = references
    setReferences([])
    void promptDesign(value, attached)
  }

  const addReference = async (): Promise<void> => {
    const files = await attempt(
      () => api.chat.attach(),
      (message) => toast('error', t('composer.attachFailed'), message)
    )
    const images = (files ?? []).filter((f) => f.dataUrl)
    if (files?.length && !images.length) toast('warn', t('composer.imagesOnly'), t('composer.imagesOnlyBody'))
    if (!images.length) return
    if (!canSee) toast('warn', t('composer.blind'), t('composer.blindBody'))
    setReferences((prev) => [...prev, ...images])
  }

  return (
    <div className="design-composer">
      <div className="design-composer__box">
        {references.length ? (
          <div className="attach-row" style={{ padding: 'var(--s3) var(--s3) 0' }}>
            {references.map((a) => (
              <span className="attach" key={a.id}>
                <img src={a.dataUrl} alt="" />
                <span>{a.name}</span>
                <button
                  onClick={() => setReferences((prev) => prev.filter((r) => r.id !== a.id))}
                  title={t('composer.remove', { name: a.name })}
                  aria-label={t('composer.remove', { name: a.name })}
                >
                  <Icon name="x" />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <textarea
          ref={ref}
          rows={1}
          value={text}
          placeholder={t('composer.placeholder')}
          aria-label={t('composer.field')}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (isSendKey(e)) {
              e.preventDefault()
              submit()
            }
          }}
        />
        <div className="design-composer__bar">
          <button
            className="btn btn--ghost"
            title={canSee ? t('composer.reference') : t('composer.referenceBlind')}
            onClick={() => void addReference()}
          >
            <Icon name="image" style={{ color: references.length ? 'var(--accent-text)' : undefined }} />
            <span>
              {references.length ? t('composer.referenceCount', { count: references.length }) : t('composer.referenceButton')}
            </span>
          </button>
          <button
            className="btn btn--ghost"
            title={t('composer.tokensHint')}
            onClick={() => setText((v) => `${v}${v ? ' ' : ''}${t('composer.tokensPrompt')}`)}
          >
            <Icon name="swatches" />
            <span>{t('composer.tokens')}</span>
          </button>
          <span className="spacer" />
          {working ? (
            <button
              className="design-composer__send"
              style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
              onClick={() => activeDesignId && void api.design.stop(activeDesignId)}
              title={t('composer.stop')}
              aria-label={t('composer.stop')}
            >
              <Icon name="stop" />
            </button>
          ) : (
            <button
              className="design-composer__send"
              onClick={submit}
              disabled={!text.trim()}
              title={t('composer.send')}
              aria-label={t('composer.send')}
            >
              <Icon name="arrow-up" />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

/** The progress line: a key from the main process, with its count. */
function progressLabel(t: TFunction<'design'>, progress: DesignProgress): string {
  return t(`progress.${progress.phase}`, { count: progress.count ?? 0 })
}

export function DesignView() {
  const { t } = useTranslation('design')
  const f = useFormat()
  const design = useStore((s) => s.design)
  const designs = useStore((s) => s.designs)
  const working = useStore(selectDesignWorking)
  const progress = useStore(selectDesignProgress)
  const newDesign = useStore((s) => s.newDesign)
  const openDesign = useStore((s) => s.openDesign)
  const toast = useStore((s) => s.toast)
  const [tab, setTab] = useState<'preview' | 'code'>('preview')
  const [viewport, setViewport] = useState<Viewport>('desktop')
  const [historyOpen, setHistoryOpen] = useState(false)
  const [renaming, setRenaming] = useState<string | null>(null)
  const askConfirm = useStore((s) => s.askConfirm)
  const refreshDesigns = useStore((s) => s.refreshDesigns)
  const threadRef = useRef<HTMLDivElement>(null)

  const commitRename = async (): Promise<void> => {
    const name = (renaming ?? '').trim()
    setRenaming(null)
    if (!design || !name || name === design.name) return
    const next = await attempt(() => api.design.rename(design.id, name.slice(0, 80)))
    if (next) useStore.setState({ design: next })
    void refreshDesigns()
  }

  /**
   * `design.remove` was wired through service, IPC and preload and called from
   * nowhere, so a design could never be deleted — and each one holds up to
   * forty complete HTML documents.
   */
  /** Takes a summary or the open project — the counts are all it needs from either. */
  const removeDesign = async (target: DesignSummary | DesignProject): Promise<void> => {
    const versionCount = 'versionCount' in target ? target.versionCount : target.versions.length
    const messageCount = 'messageCount' in target ? target.messageCount : target.messages.length
    const confirmed = await askConfirm({
      title: t('remove.title', { name: target.name }),
      body: t('remove.body'),
      detail: [t('remove.versions', { count: versionCount }), t('remove.messages', { count: messageCount })],
      confirmLabel: t('remove.confirm'),
      danger: true
    })
    if (!confirmed) return
    await attempt(() => api.design.remove(target.id))
    setHistoryOpen(false)
    const rest = (await attempt(() => api.design.list())) ?? []
    useStore.setState({ designs: rest })
    if (useStore.getState().activeDesignId === target.id) {
      const next = rest[0]
      if (next) void openDesign(next.id)
      else useStore.setState({ design: null, activeDesignId: null })
    }
  }

  useEffect(() => {
    const el = threadRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [design?.messages.length, working])

  const version = design ? resolveVersion(design.versions, design.currentVersion) : undefined

  return (
    <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
      <aside className="design-side" aria-label={t('side.label')}>
        <div className="topbar topbar--tight" style={{ height: 'var(--topbar-h)' }}>
          <Icon name="palette" style={{ color: 'var(--accent-text)' }} />
          {renaming !== null && design ? (
            <input
              autoFocus
              aria-label={t('side.nameField')}
              className="conv__rename"
              style={{ fontSize: 12.5, padding: '2px 6px' }}
              value={renaming}
              onChange={(e) => setRenaming(e.target.value)}
              onBlur={() => void commitRename()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isComposing(e)) {
                  e.preventDefault()
                  void commitRename()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setRenaming(null)
                }
              }}
            />
          ) : (
            <span style={{ fontSize: 12.5, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {design?.name ?? t('side.none')}
            </span>
          )}
          <span className="spacer" />
          {design ? <span style={{ color: 'var(--muted-2)', fontSize: 11 }}>v{design.currentVersion}</span> : null}
          <button
            className="icon-btn"
            title={t('side.rename')}
            aria-label={t('side.rename')}
            disabled={!design}
            onClick={() => design && setRenaming(design.name)}
          >
            <Icon name="pencil-simple" />
          </button>
          <button
            className="icon-btn"
            title={t('side.history')}
            aria-label={t('side.history')}
            aria-haspopup="dialog"
            onClick={() => setHistoryOpen(true)}
            disabled={!design}
          >
            <Icon name="clock-counter-clockwise" />
          </button>
          <button
            className="icon-btn"
            title={t('side.delete')}
            aria-label={t('side.delete')}
            disabled={!design}
            onClick={() => design && void removeDesign(design)}
          >
            <Icon name="trash" />
          </button>
          <button className="icon-btn" title={t('side.new')} aria-label={t('side.new')} onClick={() => void newDesign()}>
            <Icon name="plus" />
          </button>
        </div>

        <div className="design-thread" ref={threadRef}>
          {design?.messages.length ? (
            design.messages.map((m) => (
              <div key={m.id}>
                <div className="design-turn__label">
                  {m.role === 'user'
                    ? t('turn.you')
                    : m.version !== undefined
                      ? t('turn.rorbuVersion', { version: m.version })
                      : t('turn.rorbu')}
                </div>
                {m.role === 'user' ? (
                  <div className="design-turn__user">{m.content}</div>
                ) : (
                  <>
                    <div className="design-turn__ai">{m.content}</div>
                    {m.files?.length ? (
                      <div className="design-turn__files">
                        {m.files.map((f) => (
                          <span className="chip" key={f}>
                            {f}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    {m.version !== undefined && m.version !== design.currentVersion ? (
                      <button
                        className="design-turn__revert"
                        onClick={async () => {
                          const next = await attempt(() => api.design.revert(design.id, m.version!))
                          if (next) {
                            useStore.setState({ design: next })
                            toast('info', t('turn.backTo', { version: m.version }))
                          }
                        }}
                      >
                        {t('turn.revert', { version: m.version })}
                      </button>
                    ) : null}
                  </>
                )}
              </div>
            ))
          ) : (
            <div style={{ color: 'var(--muted-2)', fontSize: 12.5 }}>
              {t('intro')}
              <div style={{ marginTop: 'var(--s4)', display: 'flex', flexDirection: 'column', gap: 'var(--s2)' }}>
                {[t('examples.pricing'), t('examples.settings'), t('examples.hero')].map((example) => (
                  <button
                    key={example}
                    className="design-turn__user"
                    style={{ cursor: 'pointer', textAlign: 'left' }}
                    onClick={() => void useStore.getState().promptDesign(example)}
                  >
                    {example}
                  </button>
                ))}
              </div>
            </div>
          )}

          {working ? (
            <div className="design-working" role="status">
              <Icon name="spinner-gap" className="spin" />
              <span>
                {progress
                  ? t('working.progress', { phase: progressLabel(t, progress), tokens: f.tokens(progress.tokens) })
                  : t('working.reading')}
              </span>
            </div>
          ) : null}
        </div>

        <Composer />
      </aside>

      <div className="pane" style={{ background: 'var(--bg)' }}>
        <div className="topbar topbar--tight">
          <Tabs
            className="segmented"
            label={t('top.view')}
            value={tab}
            onChange={setTab}
            panelId="design-panel"
            tabs={[
              { id: 'preview', label: t('top.preview') },
              { id: 'code', label: t('top.code') }
            ]}
          />
          <span className="spacer" />
          <ModelChip compact />
          <div style={{ display: 'flex', gap: 'var(--s1)' }}>
            {(
              [
                { id: 'desktop', icon: 'monitor' },
                { id: 'tablet', icon: 'device-tablet' },
                { id: 'mobile', icon: 'device-mobile' }
              ] as const
            ).map((v) => (
              <button
                key={v.id}
                className={`icon-btn${viewport === v.id ? ' is-active' : ''}`}
                title={t(`top.viewport.${v.id}`)}
                aria-label={t(`top.viewport.${v.id}`)}
                aria-pressed={viewport === v.id}
                onClick={() => setViewport(v.id)}
              >
                <Icon name={v.icon} />
              </button>
            ))}
          </div>
          <button
            className="btn btn--accent"
            aria-label={t('top.export')}
            disabled={!design || !version?.html}
            title={version?.files.length ? t('top.exportHint') : t('top.exportPageOnly')}
            onClick={async () => {
              if (!design) return
              const result = await attempt(
                () => api.design.exportTo(design.id),
                (message) => toast('error', t('top.exportFailed'), message)
              )
              if (result) toast('success', t('top.exported', { count: result.files.length }), result.dir)
            }}
          >
            <Icon name="export" />
            <span className="btn__label">{t('top.export')}</span>
          </button>
        </div>

        {!design ? (
          <div className="empty">
            <div>
              <h2>{t('empty.title')}</h2>
              <p>{t('empty.body')}</p>
              <button className="btn btn--accent btn--lg" onClick={() => void newDesign()}>
                <Icon name="plus" />
                {t('empty.new')}
              </button>
            </div>
          </div>
        ) : (
          <div id="design-panel" role="tabpanel" aria-labelledby={`design-panel-tab-${tab}`} className="design-panel">
            {tab === 'preview' ? <Preview html={version?.html ?? ''} viewport={viewport} /> : <CodeTab />}
          </div>
        )}
      </div>

      {historyOpen && design ? (
        <Modal title={t('history.title')} icon="clock-counter-clockwise" onClose={() => setHistoryOpen(false)}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--s2)' }}>
            {[...design.versions].reverse().map((v) => (
              <button
                key={`${v.version}-${v.createdAt}`}
                className={`onboard__option${v.version === design.currentVersion ? ' is-picked' : ''}`}
                aria-current={v.version === design.currentVersion ? 'true' : undefined}
                onClick={async () => {
                  const next = await attempt(() => api.design.revert(design.id, v.version))
                  if (next) useStore.setState({ design: next })
                  setHistoryOpen(false)
                }}
              >
                <Icon name={v.version === design.currentVersion ? 'check-circle' : 'circle'} />
                <div>
                  <div className="onboard__option-title">v{v.version}</div>
                  <div className="onboard__option-sub">
                    {v.summary} · {t('history.files', { count: v.files.length })}
                  </div>
                </div>
              </button>
            ))}
          </div>

          {designs.length > 1 ? (
            <>
              <div className="section-head" style={{ marginTop: 'var(--s5)' }}>
                <h3 className="section-head__label">{t('history.others')}</h3>
                <span className="section-head__rule" />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--s2)' }}>
                {designs
                  .filter((d) => d.id !== design.id)
                  .map((d) => (
                    <div key={d.id} style={{ display: 'flex', alignItems: 'center', gap: 'var(--s2)' }}>
                      <button
                        className="onboard__option"
                        style={{ flex: 1 }}
                        onClick={() => {
                          void openDesign(d.id)
                          setHistoryOpen(false)
                        }}
                      >
                        <Icon name="palette" />
                        <div>
                          <div className="onboard__option-title">{d.name}</div>
                          <div className="onboard__option-sub">v{d.currentVersion}</div>
                        </div>
                      </button>
                      <button
                        className="icon-btn"
                        title={t('history.delete')}
                        aria-label={t('history.delete')}
                        onClick={() => void removeDesign(d)}
                      >
                        <Icon name="trash" />
                      </button>
                    </div>
                  ))}
              </div>
            </>
          ) : null}
        </Modal>
      ) : null}
    </div>
  )
}
