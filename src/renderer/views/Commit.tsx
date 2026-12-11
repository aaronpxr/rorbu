import { useEffect, useMemo, useRef, useState } from 'react'
import type { WorkingTreeFile } from '@shared/types'
import { useTranslation } from 'react-i18next'
import { formatShortcut } from '@shared/defaults'
import { useStore } from '../state/store'
import { api, attempt } from '../lib/api'
import { Icon, Modal, useAutoGrow } from '../components/ui'
import { isComposing } from '../lib/keys'

/**
 * Committing the agent's work without leaving the app.
 *
 * The Code workspace showed a branch and a dirty count and stopped there, so
 * every run ended with a trip to a terminal to see what had landed. The two
 * things that were missing are the same two a commit needs: what changed, and a
 * message — and the run already wrote the message when it summarised itself.
 *
 * Deliberately not a git client. No push, no history, no branch switching:
 * anything past "commit what just happened" is better done somewhere else, and
 * pretending otherwise would invite people to rely on it.
 */

function DiffText({ text }: { text: string }) {
  const lines = useMemo(() => text.split('\n').slice(0, 1200), [text])
  return (
    <div className="diff__body">
      {lines.map((line, i) => {
        const type = line.startsWith('+') && !line.startsWith('+++') ? 'add' : line.startsWith('-') && !line.startsWith('---') ? 'del' : 'ctx'
        return (
          <span key={i} className={`diff__line diff__line--${type}`}>
            {line || ' '}
          </span>
        )
      })}
    </div>
  )
}

export function CommitPanel({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('code')
  const project = useStore((s) => s.project)
  const run = useStore((s) => s.run)
  const toast = useStore((s) => s.toast)
  const refreshTree = useStore((s) => s.refreshTree)
  const isMac = useStore((s) => s.platform) === 'darwin'

  const projectPath = project?.path
  const [files, setFiles] = useState<WorkingTreeFile[]>([])
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [message, setMessage] = useState('')
  const [open, setOpen] = useState<{ path: string; staged: boolean } | null>(null)
  const [diff, setDiff] = useState<string>('')
  const [busy, setBusy] = useState(false)
  const ref = useRef<HTMLTextAreaElement>(null)
  const prefilledFor = useRef<string | null>(null)
  useAutoGrow(ref, message, 160)

  useEffect(() => {
    if (!projectPath) return
    void attempt(() => api.project.workingTree(projectPath)).then((list) => {
      setFiles(list ?? [])
      setPicked(new Set((list ?? []).map((f) => f.path)))
    })
  }, [projectPath])

  /**
   * The agent already said what it did, in the closing turn of the run. Reusing
   * that is the difference between a commit message and an empty box.
   */
  useEffect(() => {
    // Once per run, said in code rather than in a lint suppression: the effect
    // depends on the whole run, but must not rewrite the box on every message.
    if (!run || prefilledFor.current === run.id) return
    prefilledFor.current = run.id
    const closing = [...run.messages].reverse().find((m) => m.role === 'assistant' && m.content.startsWith('Done'))
    const changed = run.steps.filter((s) => s.status === 'done' && s.detail)
    const body = changed.map((s) => `- ${s.detail}`).join('\n')
    const subject = run.task.replace(/\s+/g, ' ').trim().slice(0, 72)
    if (closing && body) setMessage(`${subject}\n\n${body}`)
    else if (subject) setMessage(subject)
  }, [run])

  useEffect(() => {
    if (!open || !projectPath) return setDiff('')
    setDiff('')
    void attempt(() => api.project.fileDiff(projectPath, open.path, open.staged)).then((text) => setDiff(text ?? ''))
  }, [open, projectPath])

  const toggle = (path: string): void =>
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })

  const doCommit = async (): Promise<void> => {
    if (!project || !picked.size || !message.trim()) return
    setBusy(true)
    const result = await attempt(
      () => api.project.commit(project.path, message, [...picked]),
      (error) => toast('error', t('commit.failed'), error)
    )
    setBusy(false)
    if (!result) return
    toast('success', t('commit.done', { hash: result.hash }), result.subject)
    void refreshTree()
    onClose()
  }

  return (
    <Modal title={t('commit.title')} icon="git-commit" width={800} onClose={onClose}>
      {files.length === 0 ? (
        <div style={{ color: 'var(--muted-2)', fontSize: 12.5 }}>
          {t('commit.clean')}
        </div>
      ) : (
        <div className="commit">
          <div className="commit__files">
            <div className="commit__head">
              <span>{t('commit.picked', { picked: picked.size, total: files.length })}</span>
              <span className="spacer" />
              <button className="btn btn--ghost" onClick={() => setPicked(new Set(files.map((f) => f.path)))}>
                {t('commit.all')}
              </button>
              <button className="btn btn--ghost" onClick={() => setPicked(new Set())}>
                {t('commit.none')}
              </button>
            </div>
            {files.map((f) => (
              <div className={`commit__file${open?.path === f.path ? ' is-open' : ''}`} key={f.path}>
                <input
                  type="checkbox"
                  checked={picked.has(f.path)}
                  aria-label={t('commit.include', { path: f.path })}
                  onChange={() => toggle(f.path)}
                />
                <button
                  className="commit__name"
                  aria-expanded={open?.path === f.path}
                  onClick={() => setOpen(open?.path === f.path ? null : { path: f.path, staged: f.staged })}
                >
                  <span className={`commit__badge tree__status--${f.status}`}>{f.status}</span>
                  <span>{f.path}</span>
                  <span className="commit__status">{t(`commit.status.${f.status}`)}</span>
                </button>
              </div>
            ))}
          </div>

          {open ? (
            <div className="commit__diff">
              <div className="diff__head">
                <Icon name="file-text" style={{ color: 'var(--accent-text)' }} />
                <span>{open.path}</span>
              </div>
              {diff ? <DiffText text={diff} /> : <div className="quant-table__note">{t('commit.loadingDiff')}</div>}
            </div>
          ) : null}

          <textarea
            ref={ref}
            className="commit__message"
            rows={3}
            value={message}
            placeholder={t('commit.message')}
            aria-label={t('commit.message')}
            onChange={(e) => setMessage(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !isComposing(e)) {
                e.preventDefault()
                void doCommit()
              }
            }}
          />

          <div className="commit__bar">
            <span style={{ fontSize: 11, color: 'var(--muted-2)', flex: 1 }}>
              {t('commit.local')}
            </span>
            <button
              className="btn btn--accent"
              disabled={busy || !picked.size || !message.trim()}
              onClick={() => void doCommit()}
            >
              <Icon name={busy ? 'spinner-gap' : 'git-commit'} className={busy ? 'spin' : undefined} />
              <span>{t('commit.button', { count: picked.size })}</span>
            </button>
            <kbd className="kbd">{formatShortcut('Mod+Enter', isMac)}</kbd>
          </div>
        </div>
      )}
    </Modal>
  )
}
