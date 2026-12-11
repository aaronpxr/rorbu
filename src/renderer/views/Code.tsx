import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { AgentMessage, AgentStep, FileNode, LogEntry, ProjectInfo, RunSummary, StagedEdit } from '@shared/types'
import { useTranslation } from 'react-i18next'
import { formatShortcut } from '@shared/defaults'
import { selectShownRun, useStore } from '../state/store'
import { api, attempt } from '../lib/api'
import { Icon, Modal, Tabs, useAutoGrow, useDialog } from '../components/ui'
import { Markdown } from '../components/Markdown'
import { ModelChip } from '../components/ModelChip'
import { CommitPanel } from './Commit'
import { SearchPanel } from './Search'
import { isSendKey } from '../lib/keys'
import { usePref } from '../lib/prefs'
import { useStickToBottom } from '../lib/stickToBottom'
import { useFormat } from '../i18n'
import { openContextMenu } from '../components/ContextMenu'

const FILE_ICONS: Record<string, string> = {
  ts: 'file-ts',
  tsx: 'file-tsx',
  js: 'file-js',
  jsx: 'file-jsx',
  py: 'file-py',
  css: 'file-css',
  html: 'file-html',
  json: 'brackets-curly',
  md: 'file-text',
  yml: 'file-text',
  yaml: 'file-text',
  lock: 'lock-simple',
  sh: 'terminal-window',
  rs: 'file-code',
  go: 'file-code',
  swift: 'file-code'
}

function iconFor(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  return FILE_ICONS[ext] ?? 'file'
}

function TreeRow({
  node,
  depth,
  onOpen
}: {
  node: FileNode
  depth: number
  onOpen: (node: FileNode) => void
}) {
  const { t } = useTranslation('code')
  const [expanded, setExpanded] = useState(Boolean(node.expanded))

  if (node.isDir) {
    return (
      <>
        <button
          className="tree__row is-dir"
          style={{ paddingLeft: depth * 16.8 + 5.6 }}
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <Icon name={expanded ? 'caret-down' : 'caret-right'} className="tree__caret" />
          <Icon name="folder" style={{ color: 'var(--muted-2)' }} />
          <span className="tree__name">{node.name}</span>
        </button>
        {expanded
          ? node.children?.map((child) => (
              <TreeRow key={child.path} node={child} depth={depth + 1} onOpen={onOpen} />
            ))
          : null}
      </>
    )
  }

  return (
    <button
      className="tree__row"
      style={{ paddingLeft: depth * 16.8 + 22 }}
      onClick={() => onOpen(node)}
      onContextMenu={(e) =>
        openContextMenu(e, [
          { label: t('menu.open'), icon: 'eye', run: () => onOpen(node) },
          { label: t('menu.copyRelative'), icon: 'copy', run: () => void navigator.clipboard.writeText(node.relPath) },
          { label: t('menu.copyPath'), icon: 'copy-simple', run: () => void navigator.clipboard.writeText(node.path) },
          { label: t('menu.reveal'), icon: 'folder-open', run: () => void api.app.showItemInFolder(node.path) }
        ])
      }
    >
      <Icon name={iconFor(node.name)} style={{ color: node.gitStatus ? 'var(--accent-text)' : undefined }} />
      <span className="tree__name">{node.name}</span>
      {node.gitStatus ? <span className={`tree__status tree__status--${node.gitStatus}`}>{node.gitStatus}</span> : null}
    </button>
  )
}

function DiffView({
  edit,
  selected,
  onToggleHunk,
  onAccept
}: {
  edit: StagedEdit
  selected: Set<number>
  onToggleHunk: (index: number) => void
  /** For an edit the step's Accept leaves out: accepts this file alone. */
  onAccept?: () => void
}) {
  const { t } = useTranslation('code')
  // With more than one hunk each becomes tickable, so a file with one good
  // change and one bad one is no longer all-or-nothing.
  const selectable = edit.hunks.length > 1 && !edit.applied
  const held = Boolean(edit.sensitive && !edit.applied)

  return (
    <div className={`diff${held ? ' diff--held' : ''}`}>
      <div className="diff__head">
        <Icon name={iconFor(edit.path)} style={{ color: 'var(--accent-text)' }} />
        <span>{edit.path}</span>
        <span className="add">+{edit.added}</span>
        <span className="del">−{edit.removed}</span>
      </div>
      {held ? (
        <div className="diff__held">
          <Icon name="lock-simple" />
          <span>{t('review.heldNote')}</span>
          {onAccept ? (
            <span className="diff__held-actions">
              <button className="btn" onClick={onAccept}>
                <Icon name="check" />
                <span>{t('review.acceptOne')}</span>
              </button>
              <button className="btn" onClick={() => void api.agent.rejectEdit(edit.id)}>
                <Icon name="x" />
                <span>{t('review.reject')}</span>
              </button>
            </span>
          ) : null}
        </div>
      ) : null}
      <div className="diff__body">
        {edit.hunks.map((hunk, hi) => (
          <div key={hi} className={selectable && !selected.has(hi) ? 'diff__hunk-off' : undefined}>
            {edit.hunks.length > 1 ? (
              <div className="diff__hunk">
                {selectable ? (
                  <label className="diff__pick">
                    <input
                      type="checkbox"
                      checked={selected.has(hi)}
                      aria-label={t('review.pickHunk')}
                      onChange={() => onToggleHunk(hi)}
                    />
                    <span>{hunk.header}</span>
                  </label>
                ) : (
                  hunk.header
                )}
              </div>
            ) : null}
            {hunk.lines.map((line, li) => (
              <span key={li} className={`diff__line diff__line--${line.type}`}>
                <span className="diff__no">
                  {line.type === 'add' ? `+${line.newNo}` : line.type === 'del' ? `−${line.oldNo}` : line.oldNo}
                </span>
                {line.text || ' '}
              </span>
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}

function StepCard({ step, index }: { step: AgentStep; index: number }) {
  const { t } = useTranslation('code')
  const f = useFormat()
  const run = useStore(selectShownRun)
  const settings = useStore((s) => s.settings)
  const askConfirm = useStore((s) => s.askConfirm)
  const edits = (run?.pendingEdits ?? []).filter((e) => step.editIds?.includes(e.id))
  const unapplied = edits.filter((e) => !e.applied)
  // Secrets files and `.git` are left out of Accept, as they are of Accept all:
  // the step's button wrote a `.git/hooks/pre-commit` along with the rest (M3).
  const acceptable = unapplied.filter((e) => !e.sensitive)
  const held = unapplied.filter((e) => e.sensitive)
  const autoApply = settings?.agent.writeFiles === 'always'

  // Every hunk starts ticked: Accept still means "all of it" unless you say
  // otherwise. Keyed by edit id so a republished run does not reset the picks.
  const [dropped, setDropped] = useState<Record<string, number[]>>({})
  const selectionFor = (edit: StagedEdit): Set<number> => {
    const off = new Set(dropped[edit.id] ?? [])
    return new Set(edit.hunks.map((_, i) => i).filter((i) => !off.has(i)))
  }
  const toggleHunk = (editId: string, index: number): void =>
    setDropped((prev) => {
      const off = new Set(prev[editId] ?? [])
      if (off.has(index)) off.delete(index)
      else off.add(index)
      return { ...prev, [editId]: [...off] }
    })

  const acceptOne = async (edit: StagedEdit): Promise<void> => {
    const ok = await askConfirm({
      title: t('review.confirmTitle', { path: edit.path }),
      body: t('review.confirmBody'),
      confirmLabel: t('review.acceptOne'),
      danger: true
    })
    if (ok) void api.agent.acceptEdit(edit.id, [...selectionFor(edit)].sort((a, b) => a - b))
  }

  const icon =
    step.status === 'done'
      ? 'check-circle'
      : step.status === 'running'
        ? 'spinner-gap'
        : step.status === 'error'
          ? 'x-circle'
          : 'circle-dashed'

  return (
    <div className={`step step--${step.status}`}>
      <div className="step__head">
        <Icon
          name={icon}
          className={`step__icon step__icon--${step.status}${step.status === 'running' ? ' spin' : ''}`}
        />
        <span className="step__title">{step.title}</span>
        <span className={`step__time${step.status === 'running' ? ' step__time--running' : ''}`}>
          {step.status === 'running'
            ? t('step.running')
            : step.status === 'queued'
              ? t('step.queued')
              : step.durationMs
                ? f.duration(step.durationMs)
                : ''}
        </span>
      </div>

      {step.detail ? <div className="step__detail">{step.detail}</div> : null}
      {step.error ? (
        <div className="step__detail" style={{ color: 'var(--danger)' }}>
          {step.error}
        </div>
      ) : null}

      {step.files?.length ? (
        <div className="step__files">
          {step.files.map((f) => (
            <span className="step__file" key={f.path}>
              {f.path} <span className="add">+{f.added}</span> <span className="del">−{f.removed}</span>
            </span>
          ))}
        </div>
      ) : null}

      {edits.length ? (
        <div className="step__body">
          {edits.map((edit) => (
            <DiffView
              key={edit.id}
              edit={edit}
              selected={selectionFor(edit)}
              onToggleHunk={(i) => toggleHunk(edit.id, i)}
              onAccept={() => void acceptOne(edit)}
            />
          ))}

          <div className="review-row">
            {autoApply ? (
              <span className="review-row__note">
                <Icon name="lightning" style={{ color: 'var(--accent-text)' }} />
                <span>{t('review.autoApply')}</span>
              </span>
            ) : unapplied.length ? (
              <>
                {acceptable.length ? (
                  <button
                    className="btn btn--accent"
                    onClick={() =>
                      acceptable.forEach((e) => void api.agent.acceptEdit(e.id, [...selectionFor(e)].sort((a, b) => a - b)))
                    }
                  >
                    <Icon name="check" />
                    <span>{t('review.accept')}</span>
                  </button>
                ) : null}
                <button className="btn" onClick={() => unapplied.forEach((e) => void api.agent.rejectEdit(e.id))}>
                  <Icon name="x" />
                  <span>{t('review.reject')}</span>
                </button>
                {acceptable.length ? (
                  <span className="review-row__pending">
                    {(() => {
                      const picked = acceptable.reduce((n, e) => n + selectionFor(e).size, 0)
                      const total = acceptable.reduce((n, e) => n + e.hunks.length, 0)
                      // The row counted hunks while Accept worked on whole files.
                      // Now the count is what Accept will actually write.
                      return picked === total ? t('review.pending', { count: total }) : t('review.selected', { picked, total })
                    })()}
                  </span>
                ) : null}
                {held.length ? (
                  <span className="review-row__held">
                    <Icon name="lock-simple" />
                    <span>{t('review.held', { count: held.length })}</span>
                  </span>
                ) : null}
              </>
            ) : (
              <span className="review-row__note">
                <Icon name="check-circle" style={{ color: 'var(--accent-mid)' }} />
                <span>{t('review.applied')}</span>
              </span>
            )}
          </div>
        </div>
      ) : null}

      <span style={{ display: 'none' }}>{index}</span>
    </div>
  )
}

function LogRow({ entry }: { entry: LogEntry }) {
  const f = useFormat()
  return (
    <div className={`log-row log-row--${entry.level ?? 'normal'} log-row--${entry.kind}`}>
      <div>
        <span className="log-row__time">{f.clock(entry.ts)}</span>{' '}
        <span className="log-row__kind">{entry.kind}</span> {entry.text}
      </div>
      {entry.detail && entry.kind !== 'output' ? <div className="log-row__detail">{entry.detail}</div> : null}
    </div>
  )
}

/** The agent's reasoning, folded away until asked for — as in Chat. */
function AgentReasoning({ text }: { text: string }) {
  const { t } = useTranslation('code')
  const [open, setOpen] = useState(false)
  if (!text.trim()) return null
  return (
    <div className="reasoning">
      <button className="reasoning__head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Icon name={open ? 'caret-down' : 'caret-right'} style={{ fontSize: 10 }} />
        <Icon name="brain" style={{ color: 'var(--accent-text)' }} />
        <span>{t('reasoning')}</span>
      </button>
      {open ? <div className="reasoning__body">{text}</div> : null}
    </div>
  )
}

function AgentTurn({ message }: { message: AgentMessage }) {
  const { t } = useTranslation('code')
  if (message.role === 'user') {
    return (
      <div className="agent-turn agent-turn--user">
        <div className="agent-turn__bubble">{message.content}</div>
      </div>
    )
  }
  return (
    <div className="agent-turn">
      <div className="agent-turn__avatar">
        <Icon name="diamond" />
      </div>
      <div className="agent-turn__body">
        {message.reasoning ? <AgentReasoning text={message.reasoning} /> : null}
        {message.pending && !message.content ? (
          <span className="agent-turn__pending">
            <Icon name="spinner-gap" className="spin" /> {t('thinking')}
          </span>
        ) : (
          <Markdown text={message.content} />
        )}
      </div>
    </div>
  )
}

/**
 * The one place the user types.
 *
 * There were two: a task box that started a run and an ask box that only
 * talked, in two different columns, each with its own idea of what Enter meant.
 * That put a decision on the user — is this sentence a job or a question? —
 * before they had any way of knowing, and got it wrong constantly: a question
 * typed into the task box planned and executed against the repository.
 *
 * Now the agent reads the sentence and decides. This is a composer, and it
 * behaves like every other composer in the app.
 */
function Composer({ autoFocus = false }: { autoFocus?: boolean }) {
  const [text, setText] = useState('')
  const ref = useRef<HTMLTextAreaElement>(null)
  const send = useStore((s) => s.sendToAgent)
  const project = useStore((s) => s.project)
  const run = useStore(selectShownRun)
  const isMac = useStore((s) => s.platform) === 'darwin'
  const { t } = useTranslation('code')
  useAutoGrow(ref, text, 160)

  useEffect(() => {
    if (autoFocus) ref.current?.focus()
    const focus = (): void => ref.current?.focus()
    window.addEventListener('rorbu:focus-composer', focus)
    return () => window.removeEventListener('rorbu:focus-composer', focus)
  }, [autoFocus])

  const busy = run?.status === 'running' || run?.status === 'planning' || run?.status === 'waiting'

  const submit = (): void => {
    const value = text.trim()
    if (!value) return
    setText('')
    void send(value)
  }

  return (
    <div className="agent-composer">
      <div className="agent-composer__box">
        <Icon name="sparkle" style={{ color: 'var(--accent-text)' }} />
        <textarea
          ref={ref}
          rows={1}
          value={text}
          disabled={!project}
          aria-label={t('composer.field')}
          placeholder={!project ? t('composer.noProject') : busy ? t('composer.busy') : t('composer.placeholder')}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (isSendKey(e)) {
              e.preventDefault()
              submit()
            }
          }}
        />
        <button
          className="icon-btn"
          title={t('composer.send')}
          aria-label={t('composer.send')}
          disabled={!project || !text.trim()}
          onClick={submit}
        >
          <Icon name="arrow-up" />
        </button>
      </div>
      <div className="agent-composer__hint">
        {t('composer.hint', { send: formatShortcut('Enter', isMac), newline: formatShortcut('Shift+Enter', isMac) })}
      </div>
    </div>
  )
}

/** The conversation: everything the agent has said, and the one way to reply. */
function Conversation() {
  const { t } = useTranslation('code')
  const run = useStore(selectShownRun)
  const project = useStore((s) => s.project)
  const openProject = useStore((s) => s.openProject)
  const bodyRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)
  const messages = run?.messages ?? []
  // Follows the conversation while the reader is at the end of it (U20); a
  // question from the agent always comes into view.
  const { follow } = useStickToBottom(bodyRef, innerRef)
  const approvalId = run?.approval?.id
  useEffect(() => {
    if (approvalId) follow()
  }, [approvalId, follow])

  return (
    <div className="convo">
      <div className="convo__body" ref={bodyRef}>
        {messages.length ? (
          <div ref={innerRef}>
            {messages.map((m) => (
              <AgentTurn key={m.id} message={m} />
            ))}
            {run?.status === 'planning' ? (
              <div className="agent-turn">
                <div className="agent-turn__avatar">
                  <Icon name="diamond" />
                </div>
                <span className="agent-turn__pending">
                  <Icon name="spinner-gap" className="spin" /> {t('planning')}
                </span>
              </div>
            ) : null}
            <Approval />
          </div>
        ) : (
          <div className="empty" style={{ padding: 0, paddingTop: 64 }}>
            <div>
              <h2>{project ? t('empty.title', { name: project.name }) : t('empty.noProject')}</h2>
              <p>{t('empty.body')}</p>
              {!project ? (
                <button className="btn btn--accent btn--lg" onClick={() => void openProject()}>
                  <Icon name="folder-open" />
                  {t('empty.open')}
                </button>
              ) : null}
            </div>
          </div>
        )}
      </div>
      <Composer autoFocus />
    </div>
  )
}

/**
 * What the agent actually did: the steps, the diffs, the commands, the log.
 *
 * This is the half of the old middle column that was worth keeping. The plan
 * and the prose used to share one scrolling surface with the review buttons,
 * which meant a diff you were reading moved every time the agent said anything.
 */
function ActivityPanel({ onHide, drawer = false }: { onHide: () => void; drawer?: boolean }) {
  const { t } = useTranslation('code')
  const run = useStore(selectShownRun)
  const panelRef = useRef<HTMLDivElement>(null)
  // As a drawer it sits over the conversation: Esc folds it, focus goes back.
  useDialog(panelRef, onHide, { active: drawer, trap: false })
  const f = useFormat()
  const engine = useStore((s) => s.engine)
  const hardware = useStore((s) => s.hardware)
  const [tab, setTab] = useState<'changes' | 'terminal' | 'log'>('changes')
  const bodyRef = useRef<HTMLDivElement>(null)
  const innerRef = useRef<HTMLDivElement>(null)

  const entries = useMemo(() => run?.log ?? [], [run?.log])
  const terminal = useMemo(() => entries.filter((e) => e.kind === 'bash' || e.kind === 'output'), [entries])

  // A diff being read no longer moves when a log line arrives (U20); a fresh
  // tab starts at its newest entry.
  const { follow } = useStickToBottom(bodyRef, innerRef)
  useEffect(() => follow(), [tab, follow])

  /**
   * Steps, grouped by the message that produced them.
   *
   * A session is several turns now, and a flat list of eleven steps across four
   * separate instructions is unreadable — the grouping is what says which of
   * them belongs to what you asked for.
   */
  const turns = useMemo(() => {
    const out: { turn: number; task: string; steps: AgentStep[] }[] = []
    for (const step of run?.steps ?? []) {
      const turn = step.turn ?? 1
      const last = out[out.length - 1]
      if (last && last.turn === turn) last.steps.push(step)
      else out.push({ turn, task: run?.turns[turn - 1] ?? '', steps: [step] })
    }
    return out
  }, [run?.steps, run?.turns])

  const gpu = hardware?.gpus[hardware.activeGpuIndex]
  const busy = run?.status === 'running' || run?.status === 'planning'
  const pending = (run?.pendingEdits ?? []).filter((e) => !e.applied).length

  return (
    <div
      className={`activity${drawer ? ' activity--drawer' : ''}`}
      ref={panelRef}
      tabIndex={drawer ? -1 : undefined}
      role={drawer ? 'dialog' : 'region'}
      aria-label={t('activity.label')}
      data-overlay={drawer ? '' : undefined}
    >
      <div className="activity__head">
      <Tabs
        className="activity__tabs"
        tabClassName="activity__tab"
        label={t('activity.label')}
        value={tab}
        onChange={setTab}
        panelId="activity-panel"
        tabs={[
          { id: 'changes', label: pending ? t('activity.workPending', { count: pending }) : t('activity.work') },
          { id: 'terminal', label: t('activity.terminal') },
          { id: 'log', label: t('activity.log') }
        ]}
      />
        <button className="icon-btn" onClick={onHide} title={t('activity.hide')} aria-label={t('activity.hide')}>
          <Icon name={drawer ? 'x' : 'caret-double-right'} />
        </button>
      </div>

      {busy && run ? (
        <div className="activity__progress">
          <span className="meter">
            <span className="meter__fill" style={{ width: `${run.progress}%` }} />
          </span>
          <span className="run__pct">{run.progress}%</span>
        </div>
      ) : null}

      <div
        className={`activity__body${tab === 'changes' ? ' activity__body--changes' : ''}`}
        ref={bodyRef}
        id="activity-panel"
        role="tabpanel"
        aria-labelledby={`activity-panel-tab-${tab}`}
        tabIndex={0}
      >
        <div ref={innerRef}>
        {tab === 'changes' ? (
          turns.length ? (
            turns.map((group) => (
              <div key={group.turn} className="activity__turn">
                {group.task ? (
                  <div className="activity__turn-head" title={group.task}>
                    <Icon name="arrow-bend-down-right" />
                    <span>{group.task}</span>
                  </div>
                ) : null}
                {group.steps.map((step, i) => (
                  <StepCard key={step.id} step={step} index={i} />
                ))}
              </div>
            ))
          ) : (
            <div className="activity__empty">
              {run ? t('activity.onlyTalking') : t('activity.empty')}
            </div>
          )
        ) : null}

        {tab === 'terminal' ? (
          terminal.length ? (
            terminal.map((e) => (
              <div key={e.id} style={{ marginBottom: 6 }}>
                {e.kind === 'bash' ? (
                  <div>
                    <span className="log-row__kind">$</span> {e.text}
                  </div>
                ) : (
                  <div className="log-row__detail">{e.detail ?? e.text}</div>
                )}
              </div>
            ))
          ) : (
            <div className="activity__empty">{t('activity.noCommands')}</div>
          )
        ) : null}

        {tab === 'log' ? (
          entries.length ? (
            entries.map((e) => <LogRow key={e.id} entry={e} />)
          ) : (
            <div className="activity__empty">{t('activity.nothing')}</div>
          )
        ) : null}
        </div>
      </div>

      <div className="activity__foot">
        <span>
          {t('activity.context', {
            used: f.tokens(run?.contextUsed ?? engine?.contextUsed ?? 0),
            total: f.tokens(run?.contextTotal ?? engine?.contextLength ?? 0)
          })}
        </span>
        <span>·</span>
        <span>{t('activity.speed', { value: f.decimal(engine?.tokensPerSec ?? 0) })}</span>
        {gpu ? (
          <>
            <span>·</span>
            <span>{t('activity.vram', { value: f.gb(gpu.vramUsedBytes) })}</span>
          </>
        ) : null}
      </div>
    </div>
  )
}

/** Below this the conversation and a docked activity panel do not both fit. */
const NARROW = 540
const ACTIVITY_MIN = 260
const CONVO_MIN = 240

/**
 * The conversation and the activity panel side by side.
 *
 * The panel was a fixed 460 px; with the 360 px minimum of the conversation,
 * the rail and the tree, the view needed 1 114 px in a window whose minimum is
 * 1 040 — and at 130 % zoom 314 of the panel's 460 px, Accept included, were
 * off screen. Now it has a splitter (mouse or arrow keys), folds into a strip,
 * and when even a strip leaves the conversation too little, opens as a drawer
 * over it instead.
 */
function Workbench() {
  const { t } = useTranslation('code')
  const run = useStore(selectShownRun)
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = usePref('rorbu.activity.width', 420)
  const [open, setOpen] = usePref('rorbu.activity.open', true)
  const [space, setSpace] = useState(0)
  const [drawer, setDrawer] = useState(false)
  const [dragging, setDragging] = useState(false)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const observer = new ResizeObserver(([entry]) => setSpace(entry.contentRect.width))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const narrow = space > 0 && space < NARROW
  const max = Math.max(ACTIVITY_MIN, space - CONVO_MIN)
  const shown = Math.min(Math.max(width, ACTIVITY_MIN), max)
  const pending = (run?.pendingEdits ?? []).filter((e) => !e.applied).length

  const resizeTo = (next: number): void => setWidth(Math.round(Math.min(max, Math.max(ACTIVITY_MIN, next))))

  return (
    <div className="workbench" ref={ref} style={{ '--activity-w': `${shown}px` } as React.CSSProperties}>
      <Conversation />
      {open && !narrow ? (
        <>
          <div
            className={`splitter${dragging ? ' is-dragging' : ''}`}
            role="separator"
            aria-orientation="vertical"
            aria-label={t('activity.resize')}
            aria-valuenow={shown}
            aria-valuemin={ACTIVITY_MIN}
            aria-valuemax={max}
            tabIndex={0}
            onDoubleClick={() => setWidth(420)}
            onKeyDown={(e) => {
              // Arrow left widens the panel: the splitter moves left with it.
              const step = e.shiftKey ? 64 : 16
              if (e.key === 'ArrowLeft') resizeTo(shown + step)
              else if (e.key === 'ArrowRight') resizeTo(shown - step)
              else if (e.key === 'Home') resizeTo(max)
              else if (e.key === 'End') resizeTo(ACTIVITY_MIN)
              else return
              e.preventDefault()
            }}
            onPointerDown={(e) => {
              const box = ref.current?.getBoundingClientRect()
              if (!box) return
              e.currentTarget.setPointerCapture(e.pointerId)
              setDragging(true)
              const move = (ev: PointerEvent): void => resizeTo(box.right - ev.clientX)
              const up = (): void => {
                setDragging(false)
                window.removeEventListener('pointermove', move)
                window.removeEventListener('pointerup', up)
              }
              window.addEventListener('pointermove', move)
              window.addEventListener('pointerup', up)
            }}
          />
          <ActivityPanel onHide={() => setOpen(false)} />
        </>
      ) : (
        <>
          <div className="activity-rail">
            <button
              className="icon-btn"
              title={t('activity.show')}
              aria-label={t('activity.show')}
              aria-expanded={narrow ? drawer : false}
              onClick={() => (narrow ? setDrawer(true) : setOpen(true))}
            >
              <Icon name="caret-double-left" />
            </button>
            <span className="activity-rail__label" aria-hidden>
              {t('activity.label')}
            </span>
            {pending ? (
              <span className="tag" title={t('activity.pending', { count: pending })}>
                {pending}
              </span>
            ) : null}
          </div>
          {narrow && drawer ? <ActivityPanel drawer onHide={() => setDrawer(false)} /> : null}
        </>
      )}
    </div>
  )
}

/**
 * The prompt that stops a run.
 *
 * "Allow once" is the wrong granularity for an agent that calls `npm run build`
 * a dozen times in one run. The allow list is the intended way out of that, but
 * it could only be edited as free text in Settings — not in the one moment you
 * know what to put in it.
 */
/**
 * Runs that have already finished.
 *
 * A run is minutes of work and a full transcript, and until now all of it went
 * when the app closed. Opening one puts it back on screen read-only: the plan,
 * the log and everything the agent said. Staged edits are deliberately not kept
 * — an edit accepted days later, against a tree that has moved on, is a footgun,
 * and `applyEdit` would refuse it anyway.
 */
function RunHistory({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('code')
  const f = useFormat()
  const [runs, setRuns] = useState<RunSummary[]>([])
  const toast = useStore((s) => s.toast)
  const askConfirm = useStore((s) => s.askConfirm)

  const refresh = (): void => {
    void attempt(() => api.agent.history()).then((list) => setRuns(list ?? []))
  }
  useEffect(refresh, [])

  return (
    <Modal
      title={t('runs.title')}
      icon="clock-counter-clockwise"
      width={720}
      onClose={onClose}
      footer={
        runs.length ? (
          <>
            <span style={{ fontSize: 11, color: 'var(--muted-2)', flex: 1 }}>
              {t('runs.kept', { count: runs.length })}
            </span>
            <button
              className="btn btn--danger"
              onClick={async () => {
                const ok = await askConfirm({
                  title: t('runs.clearTitle'),
                  body: t('runs.clearBody', { count: runs.length }),
                  confirmLabel: t('runs.clearConfirm'),
                  danger: true
                })
                if (!ok) return
                await attempt(() => api.agent.historyClear())
                refresh()
              }}
            >
              <Icon name="trash" />
              <span>{t('runs.clearAll')}</span>
            </button>
          </>
        ) : undefined
      }
    >
      {runs.length === 0 ? (
        <div style={{ color: 'var(--muted-2)', fontSize: 12.5 }}>
          {t('runs.empty')}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--s2)' }}>
          {runs.map((r) => (
            <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 'var(--s2)' }}>
              <button
                className="onboard__option"
                style={{ flex: 1 }}
                onClick={async () => {
                  const full = await attempt(() => api.agent.historyGet(r.id))
                  if (!full) return toast('warn', t('runs.gone'))
                  // Read-only, and beside the live run rather than in its place:
                  // written into `run`, the next update from the agent replaced
                  // it without a word (L21).
                  useStore.setState({ historyRun: full })
                  onClose()
                  toast('info', t('runs.opened'), t('runs.openedBody'))
                }}
              >
                <Icon
                  name={r.status === 'done' ? 'check-circle' : r.status === 'error' ? 'x-circle' : 'minus-circle'}
                  style={{
                    color:
                      r.status === 'done' ? 'var(--accent-mid)' : r.status === 'error' ? 'var(--danger)' : 'var(--muted-2)'
                  }}
                />
                <div style={{ minWidth: 0 }}>
                  <div className="onboard__option-title">{r.task}</div>
                  <div className="onboard__option-sub">
                    {r.projectName} · {f.relative(r.startedAt)} · {t('runs.steps', { count: r.steps })}
                    {r.filesChanged ? ` · ${t('runs.files', { count: r.filesChanged })}` : ''}
                    {r.endedAt ? ` · ${f.duration(r.endedAt - r.startedAt)}` : ''}
                  </div>
                </div>
              </button>
              <button
                className="icon-btn"
                title={t('runs.remove')}
                aria-label={t('runs.remove')}
                onClick={async () => {
                  await attempt(() => api.agent.historyRemove(r.id))
                  refresh()
                }}
              >
                <Icon name="trash" />
              </button>
            </div>
          ))}
        </div>
      )}
    </Modal>
  )
}

/**
 * How long the buttons stay inert after a prompt appears. The agent asks
 * again within milliseconds of an answer, in the same place: a double-click on
 * "Allow once" answered the next prompt too, before anyone had read it.
 */
const APPROVAL_ARM_MS = 600

function Approval() {
  const { t } = useTranslation('code')
  const run = useStore(selectShownRun)
  const settings = useStore((s) => s.settings)
  const patchSettings = useStore((s) => s.patchSettings)
  const toast = useStore((s) => s.toast)
  const ref = useRef<HTMLDivElement>(null)
  const approvalId = run?.approval?.id ?? null
  const [armedFor, setArmedFor] = useState<string | null>(null)
  const [answered, setAnswered] = useState<string | null>(null)

  useEffect(() => {
    if (!approvalId) return
    const timer = setTimeout(() => setArmedFor(approvalId), APPROVAL_ARM_MS)
    return () => clearTimeout(timer)
  }, [approvalId])

  if (!run?.approval || !approvalId) return null
  const { kind, summary, detail } = run.approval
  const ready = armedFor === approvalId && answered !== approvalId

  // The command minus its arguments: `npm run build --silent` offers `npm run
  // build`, which is the shape allow-list entries already take.
  const prefixFor = (command: string): string => command.trim().split(/\s+/).slice(0, 3).join(' ')
  const prefix = kind === 'command' ? prefixFor(summary) : ''
  const alreadyListed = settings?.agent.allowList.some((a) => a.trim() === prefix) ?? false

  /** One answer per prompt; focus moves off the button so the next Enter does nothing. */
  const answer = (act: () => void): void => {
    if (!ready) return
    setAnswered(approvalId)
    ref.current?.focus()
    act()
  }

  const remember = async (list: 'allowList' | 'denyList'): Promise<void> => {
    const current = settings?.agent[list] ?? []
    if (!current.some((entry) => entry.trim() === prefix)) {
      await patchSettings({ agent: { [list]: [...current, prefix] } })
    }
    toast(
      'info',
      list === 'allowList' ? t('approval.allowed', { prefix }) : t('approval.denied', { prefix }),
      t('approval.whereToChange')
    )
    void api.agent.answerApproval(list === 'allowList')
  }

  return (
    // An alert dialog in the flow of the conversation: the run is stopped until
    // it is answered. The store announces it as it appears (see `agent.onChange`).
    <div
      className="approval"
      ref={ref}
      tabIndex={-1}
      role="alertdialog"
      aria-labelledby="approval-title"
      aria-describedby="approval-cmd"
    >
      <div className="approval__title">
        <Icon name="hand-palm" style={{ color: 'var(--accent-bright)' }} />
        <h2 id="approval-title">{t(`approval.${kind}`)}</h2>
      </div>
      <div className="approval__cmd" id="approval-cmd">
        {summary}
      </div>
      {detail ? <div className="approval__why">{detail.slice(0, 300)}</div> : null}
      <div style={{ display: 'flex', gap: 'var(--s3)', flexWrap: 'wrap' }}>
        <button
          className="btn btn--accent"
          aria-disabled={!ready}
          onClick={() => answer(() => void api.agent.answerApproval(true))}
        >
          <Icon name="check" />
          {t('approval.once')}
        </button>
        {kind === 'command' && prefix && !alreadyListed ? (
          <button
            className="btn"
            aria-disabled={!ready}
            aria-describedby="approval-always-note"
            onClick={() => answer(() => void remember('allowList'))}
          >
            <Icon name="check-circle" />
            {t('approval.always')}
          </button>
        ) : null}
        <button className="btn" aria-disabled={!ready} onClick={() => answer(() => void api.agent.answerApproval(false))}>
          <Icon name="x" />
          {t('approval.skip')}
        </button>
        {kind === 'command' && prefix ? (
          <button
            className="btn btn--danger"
            aria-disabled={!ready}
            title={t('approval.neverHint', { prefix })}
            onClick={() => answer(() => void remember('denyList'))}
          >
            <Icon name="prohibit" />
            {t('approval.never')}
          </button>
        ) : null}
      </div>
      {kind === 'command' && prefix && !alreadyListed ? (
        // "Always" stores a prefix, not this exact command: `bash deploy.sh`
        // then runs unasked whatever the script says next week (L22).
        <div className="approval__note" id="approval-always-note">
          {t('approval.alwaysNote', { prefix })}
        </div>
      ) : null}
    </div>
  )
}

export function CodeView() {
  const { t } = useTranslation('code')
  const f = useFormat()
  const historyRun = useStore((s) => s.historyRun)
  const project = useStore((s) => s.project)
  const tree = useStore((s) => s.tree)
  const run = useStore(selectShownRun)
  const openProject = useStore((s) => s.openProject)
  const openRecentProject = useStore((s) => s.useProject)
  const refreshTree = useStore((s) => s.refreshTree)
  const [recent, setRecent] = useState<ProjectInfo[]>([])
  const settings = useStore((s) => s.settings)
  const patchSettings = useStore((s) => s.patchSettings)
  const clearRun = useStore((s) => s.clearRun)
  const [preview, setPreview] = useState<{ name: string; content: string } | null>(null)
  const [committing, setCommitting] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)

  // The recent list was written on every open and read only once, to auto-open
  // the top entry; switching always meant the file dialog.
  useEffect(() => {
    void attempt(() => api.project.recent()).then((list) => setRecent(list ?? []))
  }, [project?.path])

  useEffect(() => {
    if (!project) return
    // Rebuilding the tree is a recursive stat walk plus two git subprocesses.
    // On a timer it was the standing cost of having this tab open; refresh when
    // the window comes back instead, with a slow safety net behind it.
    const onFocus = (): void => void refreshTree()
    window.addEventListener('focus', onFocus)
    const timer = setInterval(() => {
      if (document.hasFocus()) void refreshTree()
    }, 60_000)
    return () => {
      window.removeEventListener('focus', onFocus)
      clearInterval(timer)
    }
  }, [project, refreshTree])

  // The agent is the other thing that changes files under us.
  const runStatus = run?.status
  useEffect(() => {
    if (runStatus === 'done' || runStatus === 'error' || runStatus === 'cancelled') void refreshTree()
  }, [runStatus, refreshTree])

  const openFileAt = async (path: string, label?: string): Promise<void> => {
    const content = await attempt(
      () => api.project.readFile(path),
      (message) => useStore.getState().toast('error', t('project.openFailed', { name: label ?? path }), message)
    )
    if (content !== null) setPreview({ name: label ?? path, content })
  }

  // The command palette lists project files; opening one lands here. Through
  // a ref, so the listener is added once and still opens with today's labels.
  const openFileAtRef = useRef(openFileAt)
  useLayoutEffect(() => {
    openFileAtRef.current = openFileAt
  })
  useEffect(() => {
    const onOpen = (e: Event): void => void openFileAtRef.current((e as CustomEvent<string>).detail)
    window.addEventListener('rorbu:open-file', onOpen)
    return () => window.removeEventListener('rorbu:open-file', onOpen)
  }, [])

  const openFile = async (node: FileNode): Promise<void> => {
    const content = await attempt(
      () => api.project.readFile(node.path),
      (message) => useStore.getState().toast('error', t('project.openFailed', { name: node.name }), message)
    )
    if (content !== null) setPreview({ name: node.relPath, content })
  }

  const busy = run?.status === 'running' || run?.status === 'planning'
  const finished = run?.status === 'done' || run?.status === 'cancelled' || run?.status === 'error'

  const statusDot =
    run?.status === 'done'
      ? ' agent-status__dot--done'
      : run?.status === 'error'
        ? ' agent-status__dot--error'
        : busy || run?.status === 'waiting'
          ? ''
          : ' agent-status__dot--idle'

  const statusText = t(`status.${!run || run.status === 'idle' ? 'idle' : run.status}`)

  return (
    <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
      <aside className="sidebar" aria-label={t('project.label')}>
        <div className="proj-head">
          {project ? (
            <>
              <div className="proj-head__name">
                <Icon name="folder-open" style={{ color: 'var(--accent-text)' }} />
                <span>{project.name}</span>
              </div>
              <div className="proj-head__meta">
                {project.isGit ? (
                  <>
                    <Icon name="git-branch" />
                    <span>{project.branch ?? t('project.detached')}</span>
                    <span style={{ color: 'var(--dim)' }}>·</span>
                    {/* The dirty count was a dead readout; it is the way in now. */}
                    <button
                      className="proj-head__commit"
                      disabled={!project.dirtyCount}
                      title={project.dirtyCount ? t('project.commitHint') : t('project.nothingToCommit')}
                      onClick={() => setCommitting(true)}
                    >
                      {t('project.dirty', { count: project.dirtyCount })}
                    </button>
                  </>
                ) : (
                  <span>{t('project.notGit')}</span>
                )}
              </div>
            </>
          ) : (
            <div className="proj-head__name" style={{ color: 'var(--muted-2)' }}>
              <Icon name="folder-dashed" />
              <span>{t('project.none')}</span>
            </div>
          )}
        </div>

        <div className="tree">
          {tree.map((node) => (
            <TreeRow key={node.path} node={node} depth={0} onOpen={(n) => void openFile(n)} />
          ))}
          {!project ? (
            <div style={{ padding: 'var(--s3)', color: 'var(--muted-2)', fontFamily: 'var(--font)' }}>
              {t('project.openHint')}
            </div>
          ) : null}
        </div>

        <div className="proj-switch">
          {recent.length > 1 ? (
            <select
              className="select"
              value={project?.path ?? ''}
              title={t('project.recent')}
              aria-label={t('project.recent')}
              onChange={(e) => e.target.value && void openRecentProject(e.target.value)}
            >
              {recent.map((r) => (
                <option key={r.path} value={r.path}>
                  {r.name}
                </option>
              ))}
            </select>
          ) : null}
          <button className="sidebar__foot" onClick={() => void openProject()}>
            <Icon name="folder-open" />
            <span>{project ? t('project.other') : t('project.open')}</span>
          </button>
        </div>
      </aside>

      <div className="pane">
        <div className="topbar topbar--tight">
          <span className="agent-status">
            <span className={`agent-status__dot${statusDot}`} />
            <span style={{ fontWeight: 500 }}>{statusText}</span>
            {busy && run && run.steps.length ? (
              <span style={{ color: 'var(--muted-2)' }}>
                {t('status.step', { current: Math.min(run.currentStepIndex + 1, run.steps.length), total: run.steps.length })}
              </span>
            ) : null}
          </span>
          <span className="spacer" />
          <button
            className="icon-btn"
            title={t('toolbar.search')}
            aria-label={t('toolbar.search')}
            disabled={!project}
            onClick={() => setSearchOpen(true)}
          >
            <Icon name="magnifying-glass" />
          </button>
          <button
            className="icon-btn"
            title={t('toolbar.history')}
            aria-label={t('toolbar.history')}
            aria-haspopup="dialog"
            onClick={() => setHistoryOpen(true)}
          >
            <Icon name="clock-counter-clockwise" />
          </button>
          <button
            className="btn"
            title={t('toolbar.acceptAllHint')}
            aria-label={t('toolbar.acceptAll')}
            disabled={!run?.pendingEdits.some((e) => !e.applied)}
            onClick={() => void api.agent.acceptAll()}
          >
            <Icon name="checks" />
            <span className="btn__label">{t('toolbar.acceptAll')}</span>
          </button>
          <button
            className="btn"
            title={t('toolbar.autoApplyHint')}
            aria-pressed={settings?.agent.writeFiles === 'always'}
            aria-label={t('toolbar.autoApply')}
            onClick={() =>
              void patchSettings({ agent: { writeFiles: settings?.agent.writeFiles === 'always' ? 'ask' : 'always' } })
            }
          >
            <Icon name="lightning" style={{ color: settings?.agent.writeFiles === 'always' ? 'var(--accent-text)' : undefined }} />
            <span className="btn__label">
              {settings?.agent.writeFiles === 'always' ? t('toolbar.autoApplyOn') : t('toolbar.autoApplyOff')}
            </span>
          </button>
          <ModelChip compact />
          {run?.status === 'paused' ? (
            <button className="btn" aria-label={t('toolbar.resume')} onClick={() => void api.agent.resume()}>
              <Icon name="play" />
              <span className="btn__label">{t('toolbar.resume')}</span>
            </button>
          ) : busy ? (
            <button className="btn" aria-label={t('toolbar.pause')} onClick={() => void api.agent.pause()}>
              <Icon name="pause" />
              <span className="btn__label">{t('toolbar.pause')}</span>
            </button>
          ) : null}
          {busy || run?.status === 'waiting' || run?.status === 'paused' ? (
            <button className="btn btn--danger" aria-label={t('toolbar.stop')} onClick={() => void api.agent.cancel()}>
              <Icon name="stop" />
              <span className="btn__label">{t('toolbar.stop')}</span>
            </button>
          ) : null}
          {finished && project?.isGit && project.dirtyCount > 0 ? (
            <button className="btn" onClick={() => setCommitting(true)} title={t('toolbar.commitHint')} aria-label={t('toolbar.commit')}>
              <Icon name="git-commit" />
              <span className="btn__label">{t('toolbar.commit')}</span>
            </button>
          ) : null}
          {run ? (
            <button
              className="btn"
              disabled={busy || run.status === 'waiting'}
              onClick={() => void clearRun()}
              title={t('toolbar.newSessionHint')}
              aria-label={t('toolbar.newSession')}
            >
              <Icon name="plus" />
              <span className="btn__label">{t('toolbar.newSession')}</span>
            </button>
          ) : null}
        </div>

        {historyRun ? (
          <div className="history-banner" role="status">
            <Icon name="clock-counter-clockwise" />
            <span>{t('history.banner', { when: f.relative(historyRun.startedAt) })}</span>
            <span className="spacer" />
            <button className="btn btn--ghost" onClick={() => useStore.setState({ historyRun: null })}>
              {t('history.back')}
            </button>
          </div>
        ) : null}

        <Workbench />
      </div>

      {committing ? <CommitPanel onClose={() => setCommitting(false)} /> : null}
      {historyOpen ? <RunHistory onClose={() => setHistoryOpen(false)} /> : null}
      {searchOpen ? <SearchPanel onClose={() => setSearchOpen(false)} /> : null}

      {preview ? (
        <Modal title={preview.name} icon={iconFor(preview.name)} onClose={() => setPreview(null)} width={760}>
          <pre
            style={{
              margin: 0,
              fontFamily: 'var(--mono)',
              fontSize: 11.5,
              lineHeight: 1.7,
              color: 'var(--text-2)',
              whiteSpace: 'pre-wrap',
              userSelect: 'text'
            }}
          >
            {preview.content.slice(0, 200_000)}
          </pre>
        </Modal>
      ) : null}
    </div>
  )
}
