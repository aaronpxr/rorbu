import { memo, useEffect, useRef, useState } from 'react'
import type { ChatMessage, ConversationMeta } from '@shared/types'
import { selectActiveStream, useStore } from '../state/store'
import { api, attempt } from '../lib/api'
import { dayBucket, type DayBucket } from '../i18n/format'
import { useFormat } from '../i18n'
import { Icon, Meter, useAutoGrow } from '../components/ui'
import { Markdown } from '../components/Markdown'
import { ModelChip } from '../components/ModelChip'
import { isComposing, isSendKey } from '../lib/keys'
import { openContextMenu } from '../components/ContextMenu'
import { useStickToBottom } from '../lib/stickToBottom'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'

/** How many messages a long thread renders at once, and how many more per click. */
const PAGE = 60

function groupConversations(list: ConversationMeta[]): ['pinned' | DayBucket, ConversationMeta[]][] {
  const groups = new Map<'pinned' | DayBucket, ConversationMeta[]>()
  for (const c of list) {
    const key = c.pinned ? 'pinned' : dayBucket(c.updatedAt)
    const bucket = groups.get(key) ?? []
    bucket.push(c)
    groups.set(key, bucket)
  }
  return [...groups.entries()]
}

/**
 * One row in the chat list.
 *
 * Pin, rename, archive and delete all existed in the main process; only archive
 * and delete had ever been wired to a button, and those two were unreachable —
 * the actions are a sibling of `.conv`, and the CSS revealed them with a
 * descendant selector.
 */
function ConversationRow({ conv, active, tabbable }: { conv: ConversationMeta; active: boolean; tabbable: boolean }) {
  const { t } = useTranslation('chat')
  const open = useStore((s) => s.openConversation)
  // Now that answers survive a tab switch, the list can say which ones are live.
  const busy = useStore((s) => Boolean(s.streaming[conv.id]?.active))
  const refresh = useStore((s) => s.refreshConversations)
  const askConfirm = useStore((s) => s.askConfirm)
  const [renaming, setRenaming] = useState(false)
  const [draft, setDraft] = useState(conv.title)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (renaming) inputRef.current?.select()
  }, [renaming])

  const commit = async (): Promise<void> => {
    const title = draft.trim()
    setRenaming(false)
    if (!title || title === conv.title) return
    await attempt(() => api.chat.rename(conv.id, title.slice(0, 120)))
    void refresh()
  }

  const startRename = (): void => {
    setDraft(conv.title)
    setRenaming(true)
  }

  const togglePin = async (): Promise<void> => {
    await attempt(() => api.chat.pin(conv.id, !conv.pinned))
    void refresh()
  }

  const toggleArchive = async (): Promise<void> => {
    await attempt(() => api.chat.archive(conv.id, !conv.archived))
    void refresh()
  }

  const remove = async (): Promise<void> => {
    const confirmed = await askConfirm({
      title: t('delete.title'),
      body: t('delete.body', { title: conv.title }),
      detail: [
        t('delete.messages', { count: conv.messageCount }),
        ...(conv.attachmentCount ? [t('delete.attachments', { count: conv.attachmentCount })] : [])
      ],
      confirmLabel: t('delete.confirm'),
      danger: true
    })
    if (!confirmed) return
    await attempt(() => api.chat.remove(conv.id))
    void refresh()
    if (active) useStore.setState({ conversation: null, activeConversationId: null })
  }

  if (renaming) {
    return (
      <div className="conv-row">
        <input
          ref={inputRef}
          className="conv__rename"
          aria-label={t('row.renameField')}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => void commit()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !isComposing(e)) {
              e.preventDefault()
              void commit()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              setDraft(conv.title)
              setRenaming(false)
            }
          }}
        />
      </div>
    )
  }

  return (
    // The menu belongs to the whole row: the hover actions cover the right
    // half of the button, and a right-click there has to mean the same thing.
    <div className="conv-row" onContextMenu={(e) =>
      openContextMenu(e, [
        { label: t('menu.rename'), icon: 'pencil-simple', hint: 'F2', run: startRename },
        { label: conv.pinned ? t('menu.unpin') : t('menu.pin'), icon: conv.pinned ? 'push-pin-slash' : 'push-pin', run: () => void togglePin() },
        { label: conv.archived ? t('menu.unarchive') : t('menu.archive'), icon: conv.archived ? 'tray-arrow-up' : 'archive', run: () => void toggleArchive() },
        { label: t('menu.delete'), icon: 'trash', hint: t('menu.deleteKey'), danger: true, run: () => void remove() }
      ])
    }>
      <button
        className={`conv${active ? ' is-active' : ''}`}
        aria-current={active ? 'true' : undefined}
        // The list is one Tab stop; the arrows move inside it (see Sidebar).
        // Seven chats with four actions each used to be 35 stops on the way
        // to the composer.
        tabIndex={tabbable ? 0 : -1}
        aria-keyshortcuts="F2 Delete"
        onClick={() => void open(conv.id)}
        onDoubleClick={startRename}
        onKeyDown={(e) => {
          if (e.key === 'F2') {
            e.preventDefault()
            startRename()
          } else if (e.key === 'Delete') {
            e.preventDefault()
            void remove()
          }
        }}
      >
        <div className="conv__title">
          {conv.pinned ? <Icon name="push-pin" className="conv__pin" /> : null}
          {conv.title}
        </div>
        <div className="conv__meta">
          {busy ? (
            <>
              <Icon name="spinner-gap" className="spin" style={{ color: 'var(--accent-text)' }} />
              <span style={{ color: 'var(--accent-text)' }}> {t('row.writing')}</span>
              <span> · </span>
            </>
          ) : null}
          {conv.modelName ?? t('row.noModel')} · {t('row.messages', { count: conv.messageCount })}
          {conv.attachmentCount ? ` · ${t('row.files', { count: conv.attachmentCount })}` : ''}
        </div>
      </button>

      <div className="conv__actions">
        <button
          className="icon-btn"
          tabIndex={-1}
          title={conv.pinned ? t('row.unpin') : t('row.pin')}
          aria-label={conv.pinned ? t('row.unpin') : t('row.pin')}
          onClick={() => void togglePin()}
        >
          <Icon name={conv.pinned ? 'push-pin-slash' : 'push-pin'} />
        </button>
        <button className="icon-btn" tabIndex={-1} title={t('row.rename')} aria-label={t('row.rename')} onClick={startRename}>
          <Icon name="pencil-simple" />
        </button>
        <button
          className="icon-btn"
          tabIndex={-1}
          title={conv.archived ? t('row.unarchive') : t('row.archive')}
          aria-label={conv.archived ? t('row.unarchive') : t('row.archive')}
          onClick={() => void toggleArchive()}
        >
          <Icon name={conv.archived ? 'tray-arrow-up' : 'archive'} />
        </button>
        <button className="icon-btn" tabIndex={-1} title={t('row.delete')} aria-label={t('row.delete')} onClick={() => void remove()}>
          <Icon name="trash" />
        </button>
      </div>
    </div>
  )
}

function groupLabel(t: TFunction<'chat'>, key: 'pinned' | DayBucket): string {
  return t(`groups.${key}`)
}

function Sidebar() {
  const { t } = useTranslation('chat')
  const conversations = useStore((s) => s.conversations)
  const activeId = useStore((s) => s.activeConversationId)
  const create = useStore((s) => s.newConversation)
  const [showArchived, setShowArchived] = useState(false)
  const [query, setQuery] = useState('')

  const needle = query.trim().toLowerCase()
  const visible = conversations
    .filter((c) => c.archived === showArchived)
    .filter((c) => !needle || `${c.title} ${c.modelName ?? ''}`.toLowerCase().includes(needle))
  const archivedCount = conversations.filter((c) => c.archived).length

  return (
    <aside className="sidebar" aria-label={t('sidebar.label')}>
      <div className="sidebar__head">
        <button className="btn btn--accent btn--lg btn--block" onClick={() => void create()}>
          <Icon name="plus" />
          <span>{t('sidebar.newChat')}</span>
        </button>
        {conversations.length > 6 ? (
          <div className="search-input" style={{ width: '100%', marginTop: 'var(--s3)' }}>
            <Icon name="magnifying-glass" style={{ fontSize: 12 }} />
            <input
              value={query}
              placeholder={t('sidebar.search')}
              aria-label={t('sidebar.search')}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query ? (
              <button
                className="icon-btn"
                style={{ width: 16, height: 16 }}
                title={t('sidebar.clearSearch')}
                aria-label={t('sidebar.clearSearch')}
                onClick={() => setQuery('')}
              >
                <Icon name="x" style={{ fontSize: 11 }} />
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div
        className="chat-list"
        onKeyDown={(e) => {
          const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0
          const edge = e.key === 'Home' ? 'first' : e.key === 'End' ? 'last' : null
          if (!step && !edge) return
          const rows = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button.conv')]
          const at = rows.indexOf(document.activeElement as HTMLButtonElement)
          if (at < 0) return
          e.preventDefault()
          const next = edge === 'first' ? 0 : edge === 'last' ? rows.length - 1 : Math.min(rows.length - 1, Math.max(0, at + step))
          rows[next]?.focus()
        }}
      >
        {groupConversations(visible).map(([label, items]) => (
          <section key={label} aria-label={groupLabel(t, label)}>
            <h2 className="chat-list__group">{groupLabel(t, label)}</h2>
            {items.map((c) => (
              <ConversationRow
                key={c.id}
                conv={c}
                active={c.id === activeId}
                tabbable={activeId && visible.some((v) => v.id === activeId) ? c.id === activeId : c.id === visible[0]?.id}
              />
            ))}
          </section>
        ))}
        {visible.length === 0 ? (
          <div style={{ padding: 'var(--s4)', fontSize: 11.5, color: 'var(--muted-2)' }}>
            {needle ? t('sidebar.nothing', { query }) : showArchived ? t('sidebar.nothingArchived') : t('sidebar.empty')}
          </div>
        ) : null}
      </div>

      <button className="sidebar__foot" onClick={() => setShowArchived((v) => !v)}>
        <Icon name={showArchived ? 'arrow-left' : 'archive'} />
        <span>
          {showArchived
            ? t('sidebar.back')
            : archivedCount
              ? t('sidebar.archivedCount', { count: archivedCount })
              : t('sidebar.archived')}
        </span>
      </button>
    </aside>
  )
}

function Reasoning({ text, streaming }: { text: string; streaming?: boolean }) {
  const { t } = useTranslation('chat')
  const [open, setOpen] = useState(false)
  if (!text.trim()) return null
  return (
    <div className="reasoning">
      <button className="reasoning__head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Icon name={open ? 'caret-down' : 'caret-right'} style={{ fontSize: 10 }} />
        <Icon name="brain" style={{ color: 'var(--accent-text)' }} />
        <span>{streaming ? t('reasoning.thinking') : t('reasoning.done')}</span>
      </button>
      {open ? <div className="reasoning__body">{text}</div> : null}
    </div>
  )
}

/**
 * Memoised: the thread re-renders on every streamed token, and without this
 * every finished message in the conversation is reconciled again each time.
 */
const AssistantMessage = memo(function AssistantMessage({
  message,
  isLast
}: {
  message: ChatMessage
  isLast: boolean
}) {
  const { t } = useTranslation('chat')
  const f = useFormat()
  const conversationId = useStore((s) => s.activeConversationId)
  const toast = useStore((s) => s.toast)
  const copy = (): void => {
    void navigator.clipboard.writeText(message.content)
    toast('success', t('message.copied'))
  }
  const regenerate = isLast && conversationId ? () => void api.chat.regenerate(conversationId, message.id) : null

  return (
    <div
      className="msg-ai"
      onContextMenu={(e) =>
        openContextMenu(e, [
          { label: t('menu.copy'), icon: 'copy', run: copy },
          ...(regenerate ? [{ label: t('menu.regenerate'), icon: 'arrow-clockwise', run: regenerate }] : [])
        ])
      }
    >
      <div className="msg-ai__avatar">
        <Icon name="diamond" />
      </div>
      <div className="msg-ai__body">
        {message.reasoning ? <Reasoning text={message.reasoning} /> : null}
        <Markdown text={message.content} />
        {message.error ? (
          <div style={{ color: 'var(--danger)', fontSize: 12, marginTop: 'var(--s2)' }}>{message.error}</div>
        ) : null}

        <div className="msg-actions">
          <button title={t('message.copy')} aria-label={t('message.copy')} onClick={copy}>
            <Icon name="copy" />
          </button>
          {regenerate ? (
            <button title={t('message.regenerate')} aria-label={t('message.regenerate')} onClick={regenerate}>
              <Icon name="arrow-clockwise" />
            </button>
          ) : null}
          {message.stats ? (
            <span className="msg-actions__stats">
              {t('message.stats', {
                tokens: f.count(message.stats.tokens),
                speed: f.decimal(message.stats.tokensPerSec, 1),
                ttft: f.decimal(message.stats.ttftMs / 1000, 1)
              })}
            </span>
          ) : null}
          {/* Both used to happen without a word: an answer that stops mid-sentence
              looked finished, and a long chat forgot its start unnoticed (C11, C3). */}
          {message.finishReason === 'length' && !message.error ? (
            <span className="msg-actions__note" title={t('message.cutOffHint')}>
              <Icon name="scissors" />
              {t('message.cutOff')}
              <span className="sr-only">{`. ${t('message.cutOffHint')}`}</span>
            </span>
          ) : null}
          {message.stats?.trimmedMessages ? (
            <span className="msg-actions__note" title={t('message.trimmedHint')}>
              <Icon name="clock-counter-clockwise" />
              {t('message.trimmed', { count: message.stats.trimmedMessages })}
              <span className="sr-only">{`. ${t('message.trimmedHint')}`}</span>
            </span>
          ) : null}
        </div>
      </div>
    </div>
  )
})

/**
 * `chat.editMessage` has been wired through service, IPC and preload from the
 * start; nothing ever called it, so a typo in a prompt meant retyping the whole
 * turn. Editing rewrites the turn in place and regenerates from there.
 */
const UserMessage = memo(function UserMessage({ message }: { message: ChatMessage }) {
  const { t } = useTranslation('chat')
  const conversationId = useStore((s) => s.activeConversationId)
  // A boolean, not the stream: `selectActiveStream` hands back a new object on
  // every token, and every user bubble in the thread re-rendered with it (L19).
  const streamingActive = useStore((s) => Boolean(selectActiveStream(s)?.active))
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(message.content)
  const ref = useRef<HTMLTextAreaElement>(null)
  useAutoGrow(ref, draft, 260)

  useEffect(() => {
    if (editing) ref.current?.focus()
  }, [editing])

  const commit = (): void => {
    const text = draft.trim()
    setEditing(false)
    if (!text || text === message.content || !conversationId) return
    void attempt(() => api.chat.editMessage(conversationId, message.id, text))
  }

  if (editing) {
    return (
      <div className="msg-user">
        <div className="msg-user__edit">
          <textarea
            ref={ref}
            rows={1}
            aria-label={t('edit.field')}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (isSendKey(e)) {
                e.preventDefault()
                commit()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                setDraft(message.content)
                setEditing(false)
              }
            }}
          />
          <div className="msg-user__edit-bar">
            <span>{t('edit.note')}</span>
            <button
              className="btn btn--ghost"
              onClick={() => {
                setDraft(message.content)
                setEditing(false)
              }}
            >
              {t('edit.cancel')}
            </button>
            <button className="btn btn--accent" onClick={commit}>
              <Icon name="arrow-clockwise" />
              <span>{t('edit.send')}</span>
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div>
      {message.attachments?.length ? (
        <div className="attach-row" style={{ justifyContent: 'flex-end' }}>
          {message.attachments.map((a) => (
            <span className="attach" key={a.id}>
              {a.dataUrl ? <img src={a.dataUrl} alt="" /> : <Icon name="paperclip" />}
              <span>{a.name}</span>
              {a.pages ? <span style={{ color: 'var(--dim)' }}>{t('message.pages', { count: a.pages })}</span> : null}
            </span>
          ))}
        </div>
      ) : null}
      <div
        className="msg-user"
        onContextMenu={(e) =>
          openContextMenu(e, [
            ...(!streamingActive
              ? [{ label: t('menu.edit'), icon: 'pencil-simple', run: () => { setDraft(message.content); setEditing(true) } }]
              : []),
            { label: t('menu.copy'), icon: 'copy', run: () => void navigator.clipboard.writeText(message.content) }
          ])
        }
      >
        <div className="msg-user__bubble">{message.content}</div>
        {!streamingActive ? (
          <div className="msg-user__actions">
            <button
              title={t('message.edit')}
              aria-label={t('message.edit')}
              onClick={() => {
                setDraft(message.content)
                setEditing(true)
              }}
            >
              <Icon name="pencil-simple" />
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
})

/**
 * Sampling for one conversation.
 *
 * `chatService` has merged `conv.overrides` over the defaults since it was
 * written, and the Inference panel tells people "a chat can override them
 * without changing what is here" — but nothing ever wrote the field. This is
 * the missing half.
 */
function ChatTuning({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation('chat')
  const f = useFormat()
  const conversation = useStore((s) => s.conversation)
  const settings = useStore((s) => s.settings)
  const setOverrides = useStore((s) => s.setConversationOverrides)
  if (!conversation || !settings) return null

  const current = { ...settings.inference, ...(conversation.overrides ?? {}) }
  const overridden = (key: keyof typeof current): boolean => conversation.overrides?.[key] !== undefined

  const rows: { key: 'temperature' | 'topP' | 'maxTokens'; label: string; min: number; max: number; step: number }[] = [
    { key: 'temperature', label: t('tuning.temperature'), min: 0, max: 2, step: 0.05 },
    { key: 'topP', label: t('tuning.topP'), min: 0, max: 1, step: 0.01 },
    { key: 'maxTokens', label: t('tuning.maxTokens'), min: 256, max: 32768, step: 256 }
  ]

  return (
    <div className="chat-tuning">
      <div className="chat-tuning__head">
        <Icon name="sliders-horizontal" style={{ color: 'var(--accent-text)' }} />
        <span>{t('tuning.title')}</span>
        <span className="spacer" />
        {conversation.overrides ? (
          <button className="btn btn--ghost" onClick={() => void setOverrides(null)}>
            {t('tuning.reset')}
          </button>
        ) : null}
        <button className="icon-btn" title={t('tuning.close')} aria-label={t('tuning.close')} onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      {rows.map((row) => (
        <div className="chat-tuning__row" key={row.key}>
          <span className={overridden(row.key) ? 'is-overridden' : undefined} id={`tuning-${row.key}`}>
            {row.label}
          </span>
          <input
            type="range"
            aria-labelledby={`tuning-${row.key}`}
            aria-valuetext={row.key === 'maxTokens' ? f.count(current[row.key]) : f.decimal(current[row.key], 2)}
            className="slider"
            min={row.min}
            max={row.max}
            step={row.step}
            value={current[row.key]}
            onChange={(e) => void setOverrides({ [row.key]: Number(e.target.value) })}
          />
          <span className="chat-tuning__value" aria-hidden>
            {row.key === 'maxTokens' ? f.count(current[row.key]) : f.decimal(current[row.key], 2)}
          </span>
        </div>
      ))}
      <div className="chat-tuning__note">{t('tuning.note')}</div>
    </div>
  )
}

function Composer() {
  const { t } = useTranslation('chat')
  const f = useFormat()
  const [text, setText] = useState('')
  const ref = useRef<HTMLTextAreaElement>(null)
  const streaming = useStore(selectActiveStream)
  const attachments = useStore((s) => s.pendingAttachments)
  const engine = useStore((s) => s.engine)
  const settings = useStore((s) => s.settings)
  const overrides = useStore((s) => s.conversation?.overrides)
  const [tuning, setTuning] = useState(false)
  const send = useStore((s) => s.sendMessage)
  const stop = useStore((s) => s.stopGeneration)
  const addAttachments = useStore((s) => s.addAttachments)
  const attachPaths = useStore((s) => s.attachPaths)
  const attachPastedImage = useStore((s) => s.attachPastedImage)
  const removeAttachment = useStore((s) => s.removeAttachment)
  const [dragging, setDragging] = useState(false)

  useAutoGrow(ref, text)

  useEffect(() => {
    const onFocus = (): void => ref.current?.focus()
    window.addEventListener('rorbu:focus-composer', onFocus)
    return () => window.removeEventListener('rorbu:focus-composer', onFocus)
  }, [])

  const submit = (): void => {
    const value = text.trim()
    if (!value || streaming?.active) return
    setText('')
    void send(value)
  }

  const contextUsed = engine?.contextUsed ?? 0
  const contextTotal = engine?.contextLength || settings?.inference.contextLength || 8192
  const temperature = overrides?.temperature ?? settings?.inference.temperature ?? 0.7

  /**
   * Dropping files and pasting a screenshot: the two gestures anyone reaches for
   * in a tool with vision models and a design agent that takes reference images.
   * Both used to do nothing at all — attaching went through the file dialog only.
   */
  const onDrop = (e: React.DragEvent): void => {
    e.preventDefault()
    setDragging(false)
    const paths = [...e.dataTransfer.files].map((f) => api.chat.pathForFile(f)).filter(Boolean)
    if (paths.length) void attachPaths(paths)
  }

  const onPaste = (e: React.ClipboardEvent): void => {
    const image = [...e.clipboardData.items].find((i) => i.type.startsWith('image/'))
    if (!image) return
    const file = image.getAsFile()
    if (!file) return
    e.preventDefault()
    const reader = new FileReader()
    reader.onload = () => void attachPastedImage(file.name, String(reader.result))
    reader.readAsDataURL(file)
  }

  return (
    <div className="composer-wrap">
      <div
        className={`composer${dragging ? ' is-dragging' : ''}`}
        onDragOver={(e) => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node)) return
          setDragging(false)
        }}
        onDrop={onDrop}
      >
        {dragging ? (
          <div className="composer__drop">
            <Icon name="paperclip" />
            <span>{t('composer.drop')}</span>
          </div>
        ) : null}
        {attachments.length ? (
          <div className="attach-row" style={{ padding: 'var(--s3) var(--s4) 0' }}>
            {attachments.map((a) => (
              <span className="attach" key={a.id}>
                {a.dataUrl ? <img src={a.dataUrl} alt="" /> : <Icon name="file" />}
                <span>{a.name}</span>
                <span style={{ color: 'var(--dim)' }}>
                  {a.tokens ? t('composer.tokens', { value: f.tokens(a.tokens) }) : f.bytes(a.sizeBytes)}
                </span>
                <button
                  onClick={() => removeAttachment(a.id)}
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
          className="composer__input"
          rows={1}
          value={text}
          aria-label={t('composer.field')}
          placeholder={streaming?.active ? t('composer.replying') : t('composer.placeholder')}
          onChange={(e) => setText(e.target.value)}
          onPaste={onPaste}
          onKeyDown={(e) => {
            if (isSendKey(e)) {
              e.preventDefault()
              submit()
            }
          }}
        />

        {tuning ? <ChatTuning onClose={() => setTuning(false)} /> : null}

        <div className="composer__bar">
          <button className="btn btn--ghost" onClick={() => void addAttachments()}>
            <Icon name="paperclip" />
            <span>{t('composer.attach')}</span>
          </button>
          <button
            className={`btn btn--ghost${overrides ? ' is-active' : ''}`}
            title={overrides ? t('tuning.buttonActive') : t('tuning.button')}
            aria-expanded={tuning}
            onClick={() => setTuning((v) => !v)}
          >
            <Icon name="sliders-horizontal" style={{ color: overrides ? 'var(--accent-text)' : undefined }} />
            <span>{t('tuning.temp', { value: f.decimal(temperature, 1) })}</span>
          </button>

          <span className="spacer" />

          <div className="composer__ctx" title={t('composer.context', { used: f.count(contextUsed), total: f.count(contextTotal) })}>
            <span>
              {f.tokens(contextUsed)} / {f.tokens(contextTotal)}
            </span>
            <Meter value={contextUsed} max={contextTotal} />
          </div>

          {streaming?.active ? (
            <button className="composer__send composer__send--stop" onClick={stop} title={t('composer.stop')} aria-label={t('composer.stop')}>
              <Icon name="stop" />
            </button>
          ) : (
            <button className="composer__send" onClick={submit} disabled={!text.trim()} title={t('composer.send')} aria-label={t('composer.send')}>
              <Icon name="arrow-up" />
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

export function ChatView() {
  const { t } = useTranslation('chat')
  const conversation = useStore((s) => s.conversation)
  const streaming = useStore(selectActiveStream)
  const models = useStore((s) => s.models)
  const activeId = useStore((s) => s.activeConversationId)
  const setMode = useStore((s) => s.setMode)
  const toast = useStore((s) => s.toast)
  const threadRef = useRef<HTMLDivElement>(null)

  const innerRef = useRef<HTMLDivElement>(null)
  // Follows the answer while the reader is at the end of the thread, however
  // big each chunk is (U20); a new conversation, or a reply starting, brings
  // the end back into view.
  const { follow } = useStickToBottom(threadRef, innerRef)
  const starting = Boolean(streaming?.active && !streaming.content)
  useEffect(() => {
    if (starting) follow()
  }, [starting, follow])
  useEffect(() => follow(), [activeId, follow])

  const messages = conversation?.messages ?? []
  const lastAssistantId = [...messages].reverse().find((m) => m.role === 'assistant')?.id

  /**
   * The streamed bubble outlives the last token by one round trip — the saved
   * message has to come back over IPC before it can replace it. Keying off the
   * message id rather than off `active` is what makes that handover seamless
   * instead of a blink.
   */
  const pendingReply = streaming && !messages.some((m) => m.id === streaming.messageId) ? streaming : null

  /**
   * Long threads render a window, not the whole history.
   *
   * Every message re-reconciles on each streamed token, and a thousand-turn
   * conversation made that the most expensive thing on screen. A cap plus a way
   * back is the same answer a virtualiser gives, without the dependency.
   */
  const [visibleCount, setVisibleCount] = useState(PAGE)
  useEffect(() => setVisibleCount(PAGE), [activeId])
  const hidden = Math.max(0, messages.length - visibleCount)
  const shown = hidden ? messages.slice(hidden) : messages

  return (
    <div style={{ flex: 1, display: 'flex', minWidth: 0 }}>
      <Sidebar />

      <div className="pane">
        <div className="topbar">
          <h1 className="topbar__title">{conversation?.title ?? t('view.newChat')}</h1>
          <span className="spacer" />
          <ModelChip />
          <button
            className="icon-btn"
            title={t('view.export')}
            aria-label={t('view.export')}
            disabled={!activeId}
            onClick={async () => {
              if (!activeId) return
              const path = await attempt(() => api.chat.exportMarkdown(activeId))
              if (path) toast('success', t('view.exported'), path)
            }}
          >
            <Icon name="export" />
          </button>
        </div>

        {messages.length === 0 && !pendingReply ? (
          <div className="empty">
            <div>
              <h2>{models.length ? t('view.emptyTitle') : t('view.noModelsTitle')}</h2>
              <p>{models.length ? t('view.emptyBody') : t('view.noModelsBody')}</p>
              {models.length ? null : (
                <button className="btn btn--accent btn--lg" onClick={() => setMode('models')}>
                  <Icon name="cube" />
                  {t('view.browse')}
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="thread" ref={threadRef} role="log" aria-label={t('view.messages')}>
            <div className="thread__inner" ref={innerRef}>
              {hidden ? (
                <button className="thread__more" onClick={() => setVisibleCount((n) => n + PAGE)}>
                  <Icon name="arrow-up" />
                  <span>{t('view.older', { count: hidden })}</span>
                </button>
              ) : null}
              {shown.map((m) =>
                m.role === 'user' ? (
                  <UserMessage key={m.id} message={m} />
                ) : m.role === 'assistant' ? (
                  <AssistantMessage key={m.id} message={m} isLast={m.id === lastAssistantId && !streaming} />
                ) : null
              )}

              {pendingReply ? (
                <div className="msg-ai">
                  <div className="msg-ai__avatar">
                    <Icon name="diamond" />
                  </div>
                  <div className="msg-ai__body">
                    {pendingReply.reasoning ? (
                      <Reasoning text={pendingReply.reasoning} streaming={pendingReply.active} />
                    ) : null}
                    <Markdown text={pendingReply.content} live={pendingReply.active} />
                    {pendingReply.active ? <span className="caret-blink" /> : null}
                  </div>
                </div>
              ) : null}
            </div>
          </div>
        )}

        <Composer />
      </div>
    </div>
  )
}
