import { create } from 'zustand'
import type {
  AgentRun,
  Attachment,
  CatalogModel,
  Conversation,
  ConversationMeta,
  DesignProgress,
  DesignProject,
  DesignSummary,
  DownloadJob,
  EngineState,
  FileNode,
  HardwareSnapshot,
  InferenceDefaults,
  InstalledModel,
  Mode,
  Notification,
  ProjectInfo,
  Settings
} from '@shared/types'
import { api, attempt, friendlyError } from '../lib/api'
import { announce } from '../lib/announce'
import { i18n } from '../i18n'

export interface StreamingState {
  messageId: string
  content: string
  reasoning: string
  active: boolean
}

/**
 * In-flight answers, keyed by conversation.
 *
 * A single `streaming` slot meant every event for a conversation that was not
 * on screen was thrown away: switching away mid-answer and back showed an empty
 * thread with no sign that anything was still generating, until `done` finally
 * saved the message. Keeping them all also lets the sidebar mark which chats
 * are busy.
 */
export type StreamingByConversation = Record<string, StreamingState>

interface ServerState {
  running: boolean
  url: string | null
  error: string | null
  requests: number
}

/** A button on a toast: "Retry", "Open settings" — the next step, not just the news. */
export interface ToastAction {
  label: string
  run: () => void
}

export type ToastItem = Notification & { action?: ToastAction }

/** A pending "are you sure", awaited by whoever asked for it. */
export interface ConfirmRequest {
  title: string
  body: string
  /** Bullet points under the body — what exactly is about to be lost. */
  detail?: string[]
  confirmLabel: string
  cancelLabel?: string
  danger?: boolean
}

interface State {
  ready: boolean
  bootError: string | null
  platform: string
  appInfo: { version: string; electron: string; node: string; userData: string } | null

  mode: Mode
  paletteOpen: boolean
  hwOpen: boolean
  sidebarHidden: boolean
  onboarding: boolean
  modelPickerOpen: boolean

  settings: Settings | null
  hardware: HardwareSnapshot | null
  engine: EngineState | null
  server: ServerState

  models: InstalledModel[]
  recommended: CatalogModel[]
  trending: CatalogModel[]
  searchResults: CatalogModel[] | null
  searchQuery: string
  downloads: DownloadJob[]
  expandedRepo: string | null

  conversations: ConversationMeta[]
  activeConversationId: string | null
  conversation: Conversation | null
  streaming: StreamingByConversation
  pendingAttachments: Attachment[]

  project: ProjectInfo | null
  tree: FileNode[]
  run: AgentRun | null
  /**
   * A finished run opened from the history, shown read-only in place of the
   * live one. It used to be written into `run`, and the next `agent:changed`
   * replaced it without a word (L21).
   */
  historyRun: AgentRun | null

  designs: DesignSummary[]
  activeDesignId: string | null
  design: DesignProject | null
  /**
   * Designs the agent is working on, with their progress once there is some.
   * Per design: one flag for "the design on screen" sent a result to whichever
   * design was open when it finished, and showed the spinner of one design on
   * another (U18).
   */
  designBusy: Record<string, DesignProgress | null>

  toasts: ToastItem[]
  confirm: (ConfirmRequest & { resolve: (ok: boolean) => void }) | null

  init(): Promise<void>
  retryInit(): Promise<void>
  setMode(mode: Mode): void
  toast(kind: Notification['kind'], title: string, body?: string, action?: ToastAction): void
  dismissToast(id: string): void
  askConfirm(request: ConfirmRequest): Promise<boolean>
  resolveConfirm(ok: boolean): void

  refreshModels(): Promise<void>
  refreshCatalog(): Promise<void>
  search(query: string): Promise<void>
  setExpandedRepo(repo: string | null): void

  loadModel(id: string): Promise<void>
  unloadModel(): Promise<void>

  openConversation(id: string): Promise<void>
  newConversation(): Promise<void>
  refreshConversations(): Promise<void>
  sendMessage(text: string): Promise<void>
  stopGeneration(): void
  addAttachments(): Promise<void>
  attachPaths(paths: string[]): Promise<void>
  attachPastedImage(name: string, dataUrl: string): Promise<void>
  removeAttachment(id: string): void
  setConversationOverrides(patch: Partial<InferenceDefaults> | null): Promise<void>

  openProject(): Promise<void>
  useProject(path: string): Promise<void>
  leaveSession(nextPath: string): Promise<boolean>
  refreshTree(): Promise<void>
  sendToAgent(text: string): Promise<void>
  clearRun(): Promise<void>
  confirmDiscardingEdits(title: string): Promise<boolean>

  openDesign(id: string): Promise<void>
  newDesign(): Promise<void>
  refreshDesigns(): Promise<void>
  promptDesign(text: string, references?: Attachment[]): Promise<void>

  patchSettings(patch: Record<string, unknown>): Promise<void>
}

let unsubscribers: Array<() => void> = []
let searchTicket = 0
/** Per-chat slider saves waiting for the thumb to rest. */
const overrideSaves = new Map<string, ReturnType<typeof setTimeout>>()

export const useStore = create<State>((set, get) => ({
  ready: false,
  bootError: null,
  platform: 'darwin',
  appInfo: null,

  mode: 'chat',
  paletteOpen: false,
  hwOpen: false,
  sidebarHidden: false,
  onboarding: false,
  modelPickerOpen: false,

  settings: null,
  hardware: null,
  engine: null,
  server: { running: false, url: null, error: null, requests: 0 },

  models: [],
  recommended: [],
  trending: [],
  searchResults: null,
  searchQuery: '',
  downloads: [],
  expandedRepo: null,

  conversations: [],
  activeConversationId: null,
  conversation: null,
  streaming: {},
  pendingAttachments: [],

  project: null,
  tree: [],
  run: null,
  historyRun: null,

  designs: [],
  activeDesignId: null,
  design: null,
  designBusy: {},

  toasts: [],
  confirm: null,

  async retryInit() {
    set({ bootError: null })
    await get().init()
  },

  async init() {
    unsubscribers.forEach((fn) => fn())
    unsubscribers = []

    // Every one of these is an IPC call that can fail — an unreadable settings
    // file, a models directory on an unmounted drive. Without this the boot
    // screen simply stayed up for ever, with nothing on it saying why.
    let loaded
    try {
      loaded = await Promise.all([
        api.settings.get(),
        api.app.platform(),
        api.app.info(),
        api.hardware.snapshot(),
        api.engine.state(),
        api.models.list(),
        api.chat.list(),
        api.design.list(),
        api.downloads.list(),
        api.server.state(),
        api.agent.state()
      ])
    } catch (err) {
      set({ bootError: friendlyError((err as Error).message), ready: false })
      return
    }

    const [settings, platform, appInfo, hardware, engine, models, conversations, designs, downloads, server, run] =
      loaded

    set({
      settings,
      platform,
      appInfo,
      hardware,
      engine,
      models,
      conversations,
      designs,
      downloads,
      run,
      server: { running: server.running, url: server.url, error: server.error, requests: server.requests },
      mode: settings.lastMode ?? 'chat',
      onboarding: !settings.onboardingComplete,
      bootError: null,
      ready: true
    })

    unsubscribers.push(
      api.settings.onChange((next) => set({ settings: next })),
      api.hardware.onTick((snapshot) => set({ hardware: snapshot })),
      api.engine.onChange((next) => set({ engine: next })),
      api.models.onChange((list) => set({ models: list })),
      api.downloads.onProgress((job) => {
        const list = get().downloads.filter((d) => d.id !== job.id)
        if (job.status !== 'cancelled') list.unshift(job)
        set({ downloads: list })
        if (job.status === 'done') {
          get().toast('success', i18n.t('models:toast.ready', { name: job.modelName }), i18n.t('models:toast.readyBody', { quant: job.quant }))
          void get().refreshModels()
        }
        if (job.status === 'error') {
          // What arrived so far is kept, so "Try again" resumes rather than restarts.
          get().toast(
            'error',
            i18n.t('models:toast.downloadFailed', { name: job.modelName }),
            job.error ? friendlyError(job.error) : undefined,
            { label: i18n.t('actions.retry'), run: () => void attempt(() => api.downloads.resume(job.id)) }
          )
        }
      }),
      api.chat.onChange((id, list) => {
        set({ conversations: list })
        if (get().activeConversationId !== id) return
        // The list already carries the title and the counts. Refetching the
        // whole conversation — attachments and all — for a rename was three
        // full transfers per turn.
        const meta = list.find((c) => c.id === id)
        const current = get().conversation
        const known = current?.messages.filter((m) => m.role === 'user' || m.role === 'assistant').length ?? -1
        if (!meta || !current || meta.messageCount !== known) void get().openConversation(id)
        else if (meta.title !== current.title) set({ conversation: { ...current, title: meta.title } })
      }),
      api.chat.onStream((conversationId, event) => {
        const all = get().streaming
        const current = all[conversationId]
        const put = (next: StreamingState | null): void => {
          const copy = { ...all }
          if (next) copy[conversationId] = next
          else delete copy[conversationId]
          set({ streaming: copy })
        }

        // Streaming text is not announced token by token — that is noise — but
        // a screen reader user needs to know an answer started and when it is
        // done, which nothing said before.
        const onScreen = get().activeConversationId === conversationId
        if (event.type === 'start') {
          put({ messageId: event.messageId, content: '', reasoning: '', active: true })
          if (onScreen) announce(i18n.t('announce.replying'))
        } else if (event.type === 'delta' && current) {
          put({ ...current, content: current.content + event.delta })
        } else if (event.type === 'reasoning' && current) {
          put({ ...current, reasoning: current.reasoning + event.delta })
        } else if (event.type === 'done') {
          /**
           * The reply is finished but not yet on screen from the store's side:
           * `chat:changed` still has an IPC round trip and a `chat.get` to go.
           * Dropping the streamed bubble here made every single answer blink out
           * of existence and back at the moment it completed.
           *
           * So it stays, inactive — the composer unlocks, nothing animates — and
           * `openConversation` retires it once the saved message has arrived.
           */
          if (event.content.trim()) put({ ...(current ?? { reasoning: '' }), messageId: event.messageId, content: event.content, active: false })
          else put(null)
          if (onScreen) announce(i18n.t('announce.replied'))
        } else if (event.type === 'error') {
          put(null)
          const title = onScreen
            ? i18n.t('chat:toast.generationFailed')
            : i18n.t('chat:toast.generationFailedIn', {
                title: get().conversations.find((c) => c.id === conversationId)?.title ?? i18n.t('chat:toast.aChat')
              })
          get().toast('error', title, friendlyError(event.error))
        }
      }),
      api.agent.onChange((run) => {
        const before = get().run?.approval?.id
        // A run that needs an answer takes over the screen from a past run
        // being read; anything else leaves the reader where they are.
        set(run?.approval && get().historyRun ? { run, historyRun: null } : { run })
        // The run stops until this is answered, and the prompt appears far from
        // wherever the focus is — usually the composer.
        const approval = run?.approval
        if (approval && approval.id !== before) {
          const question =
            approval.kind === 'command'
              ? i18n.t('code:approval.command')
              : approval.kind === 'read'
                ? i18n.t('code:approval.read')
                : i18n.t('code:approval.write')
          announce(i18n.t('announce.approval', { question, summary: approval.summary }), 'assertive')
        }
      }),
      api.design.onProgress((id, progress) => {
        set({ designBusy: { ...get().designBusy, [id]: progress } })
      }),
      api.design.onChange((id, working) => {
        if (typeof working === 'boolean') {
          const busy = { ...get().designBusy }
          if (working) busy[id] = busy[id] ?? null
          else delete busy[id]
          set({ designBusy: busy })
          if (!working && get().activeDesignId === id) announce(i18n.t('announce.designDone'))
        }
        void get().refreshDesigns()
        if (get().activeDesignId === id) void api.design.get(id).then((d) => d && get().activeDesignId === id && set({ design: d }))
      }),
      api.server.onChange((state) =>
        set({ server: { running: state.running, url: state.url, error: state.error, requests: state.requests } })
      )
    )

    void get().refreshCatalog()

    if (conversations.length) void get().openConversation(conversations[0].id)
    if (designs.length) void get().openDesign(designs[0].id)

    const recentProjects = await attempt(() => api.project.recent())
    if (recentProjects?.length) void get().useProject(recentProjects[0].path)
  },

  setMode(mode) {
    set({ mode, paletteOpen: false, hwOpen: false })
    void api.settings.patch({ lastMode: mode })
  },

  toast(kind, title, body, action) {
    const item: ToastItem = { id: crypto.randomUUID(), kind, title, body, ts: Date.now(), action }
    set({ toasts: [...get().toasts, item].slice(-4) })
    // Toasts are the only channel for "the model could not be loaded" or "the
    // download failed"; they were announced to nobody. Errors interrupt, the
    // rest waits its turn. How long one stays on screen is the toast's own
    // business (components/Toasts.tsx) — it pauses while it is being read.
    announce(body ? `${title}. ${body}` : title, kind === 'error' ? 'assertive' : 'polite')
  },

  dismissToast(id) {
    set({ toasts: get().toasts.filter((t) => t.id !== id) })
  },

  askConfirm(request) {
    // A second question while one is open would strand the first caller's
    // promise, so the older one is answered "no" rather than left hanging.
    get().confirm?.resolve(false)
    return new Promise<boolean>((resolve) => set({ confirm: { ...request, resolve } }))
  },

  resolveConfirm(ok) {
    const pending = get().confirm
    set({ confirm: null })
    pending?.resolve(ok)
  },

  /* ------------------------------------------------------------- models */

  async refreshModels() {
    const models = await attempt(() => api.models.list())
    if (models) set({ models })
  },

  async refreshCatalog() {
    const [recommended, trending] = await Promise.all([
      attempt(() => api.catalog.recommended()),
      attempt(() => api.catalog.trending())
    ])
    set({ recommended: recommended ?? [], trending: trending ?? [] })
  },

  async search(query) {
    // Answers can arrive out of order — "qwen" typed quickly fires "q", "qw",
    // … — and the last one to land used to win, not the last one asked (U22).
    const ticket = ++searchTicket
    set({ searchQuery: query })
    if (!query.trim()) {
      set({ searchResults: null })
      return
    }
    const results = await attempt(
      () => api.catalog.search(query),
      (message) =>
        ticket === searchTicket &&
        get().toast('error', i18n.t('models:toast.searchFailed'), message, {
          label: i18n.t('actions.retry'),
          run: () => void get().search(query)
        })
    )
    if (results && ticket === searchTicket) set({ searchResults: results })
  },

  setExpandedRepo(repo) {
    set({ expandedRepo: repo })
  },

  async loadModel(id) {
    set({ modelPickerOpen: false })
    const retry = { label: i18n.t('actions.retry'), run: () => void get().loadModel(id) }
    const state = await attempt(
      () => api.engine.load(id),
      (message) => get().toast('error', i18n.t('models:toast.loadFailed'), message, retry)
    )
    if (state?.status === 'error') {
      get().toast('error', i18n.t('models:toast.loadFailed'), state.error ? friendlyError(state.error) : undefined, retry)
    } else if (state) {
      get().toast(
        'success',
        i18n.t('models:toast.loaded', { name: state.modelName }),
        [state.backend ?? i18n.t('models:toast.local'), state.quant].filter(Boolean).join(' · ')
      )
    }
  },

  async unloadModel() {
    await attempt(() => api.engine.unload())
  },

  /* --------------------------------------------------------------- chat */

  async openConversation(id) {
    const conversation = await attempt(() => api.chat.get(id))
    // `streaming` is deliberately left alone for other conversations: another
    // one may still be generating, and this one may be too. What does get
    // retired is a finished bubble this fetch has now made redundant — the
    // handover that keeps a completed reply from flickering.
    const held = get().streaming[id]
    const landed = Boolean(held && !held.active && conversation?.messages.some((m) => m.id === held.messageId))
    const streaming = landed ? { ...get().streaming } : null
    if (streaming) delete streaming[id]
    set({
      activeConversationId: id,
      conversation,
      pendingAttachments: [],
      ...(streaming ? { streaming } : {})
    })
  },

  async newConversation() {
    const conversation = await attempt(
      () => api.chat.create(),
      (message) => get().toast('error', i18n.t('chat:toast.startFailed'), message)
    )
    if (!conversation) return
    const conversations = await api.chat.list()
    set({ conversations, activeConversationId: conversation.id, conversation, pendingAttachments: [] })
  },

  async refreshConversations() {
    const conversations = await attempt(() => api.chat.list())
    if (conversations) set({ conversations })
  },

  async sendMessage(text) {
    let id = get().activeConversationId
    if (!id) {
      await get().newConversation()
      id = get().activeConversationId
    }
    if (!id) return
    const attachments = get().pendingAttachments
    set({ pendingAttachments: [] })
    await attempt(
      () => api.chat.send({ conversationId: id!, text, attachments }),
      (message) => {
        get().toast('error', i18n.t('chat:toast.sendFailed'), message)
        const copy = { ...get().streaming }
        delete copy[id!]
        set({ streaming: copy })
      }
    )
  },

  stopGeneration() {
    const id = get().activeConversationId
    if (!id) return
    void api.chat.stop(id)
    // Unlock the composer at once, but keep what has already been written on
    // screen: the main process is about to save exactly that as the message,
    // and throwing it away here only to have it reappear is the same flicker in
    // a different place.
    const current = get().streaming[id]
    if (!current) return
    set({ streaming: { ...get().streaming, [id]: { ...current, active: false } } })
  },

  async addAttachments() {
    const files = await attempt(
      () => api.chat.attach(),
      (message) => get().toast('error', i18n.t('chat:toast.attachFailed'), message)
    )
    if (files?.length) set({ pendingAttachments: [...get().pendingAttachments, ...files] })
  },

  /** Files dropped on the composer. */
  async attachPaths(paths) {
    if (!paths.length) return
    const files = await attempt(
      () => api.chat.attachPaths(paths),
      (message) => get().toast('error', i18n.t('chat:toast.attachFailed'), message)
    )
    if (files?.length) set({ pendingAttachments: [...get().pendingAttachments, ...files] })
  },

  /** A screenshot pasted straight into the composer. */
  async attachPastedImage(name, dataUrl) {
    const file = await attempt(
      () => api.chat.attachImage(name, dataUrl),
      (message) => get().toast('error', i18n.t('chat:toast.attachFailed'), message)
    )
    if (file) set({ pendingAttachments: [...get().pendingAttachments, file] })
  },

  removeAttachment(id) {
    set({ pendingAttachments: get().pendingAttachments.filter((a) => a.id !== id) })
  },

  /** Sampling for the open conversation. `null` drops back to the defaults. */
  async setConversationOverrides(patch) {
    const conversation = get().conversation
    if (!conversation) return
    const next = patch === null ? null : { ...(conversation.overrides ?? {}), ...patch }
    // Optimistic: the slider has to track the thumb, not the round trip.
    set({ conversation: { ...conversation, overrides: next ?? undefined } })
    // Saved once the thumb rests. Every input event used to write the whole
    // conversation file — attachments, screenshots and all — dozens of times
    // per drag (U21).
    const id = conversation.id
    const pending = overrideSaves.get(id)
    if (pending) clearTimeout(pending)
    overrideSaves.set(
      id,
      setTimeout(() => {
        overrideSaves.delete(id)
        void attempt(
          () => api.chat.setOverrides(id, next),
          (message) => get().toast('error', i18n.t('saveFailed'), message)
        )
      }, patch === null ? 0 : 300)
    )
  },

  /* ---------------------------------------------------------- code agent */

  async openProject() {
    const project = await attempt(() => api.project.open())
    if (!project) return
    if (!(await get().leaveSession(project.path))) return
    set({ project })
    void get().refreshTree()
  },

  async useProject(path) {
    const project = await attempt(() => api.project.info(path))
    if (!project) return
    if (!(await get().leaveSession(project.path))) return
    set({ project })
    void get().refreshTree()
  },

  /**
   * A session belongs to one project. Switching to another one leaves its diffs
   * pointing at a tree that is no longer on screen, so the session goes with it
   * — after asking, because those diffs may be work worth keeping.
   */
  async leaveSession(nextPath) {
    const run = get().run
    if (!run || run.projectPath === nextPath) return true
    if (!(await get().confirmDiscardingEdits(i18n.t('code:confirm.switchProject')))) return false
    if (['running', 'planning', 'waiting', 'paused'].includes(run.status)) await attempt(() => api.agent.cancel())
    const result = await attempt(() => api.agent.clear())
    if (result && !result.cleared) {
      get().toast('warn', i18n.t('code:toast.stillWorking'), i18n.t('code:toast.stopToSwitch'))
      return false
    }
    set({ run: null, historyRun: null })
    return true
  },

  async refreshTree() {
    const project = get().project
    if (!project) return
    const tree = await attempt(() => api.project.tree(project.path))
    if (tree) set({ tree })
    const info = await attempt(() => api.project.info(project.path))
    if (info) set({ project: info })
  },

  /**
   * Every route that throws a session away goes through here.
   *
   * A message no longer discards anything — it continues the conversation — so
   * this is now only for the two things that genuinely end one: clearing the
   * session, and switching to another project.
   */
  async confirmDiscardingEdits(title) {
    const run = get().run
    if (!run) return true
    const unapplied = (run.pendingEdits ?? []).filter((e) => !e.applied)
    const busy = ['running', 'planning', 'waiting', 'paused'].includes(run.status)
    if (!unapplied.length && !busy) return true

    const detail: string[] = []
    if (busy) detail.push(i18n.t('code:confirm.stopsRun', { task: run.task.slice(0, 60) }))
    for (const edit of unapplied.slice(0, 6)) {
      detail.push(i18n.t('code:confirm.discardsEdit', { path: edit.path, added: edit.added, removed: edit.removed }))
    }
    if (unapplied.length > 6) detail.push(i18n.t('code:confirm.more', { count: unapplied.length - 6 }))

    return get().askConfirm({
      title,
      body: unapplied.length ? i18n.t('code:confirm.pending', { count: unapplied.length }) : i18n.t('code:confirm.busy'),
      detail,
      confirmLabel: unapplied.length ? i18n.t('code:confirm.discard') : i18n.t('code:confirm.restart'),
      cancelLabel: i18n.t('actions.back'),
      danger: unapplied.length > 0
    })
  },

  /**
   * One send for everything the user types at the agent — a question, a job, a
   * correction mid-run. What it turns out to be is the agent's decision, not
   * this function's, and not the user's choice of text box.
   */
  async sendToAgent(text) {
    const project = get().project
    if (!project) {
      get().toast('warn', i18n.t('code:toast.openProjectFirst'), i18n.t('code:toast.openProjectFirstBody'))
      return
    }
    // Typing back at the agent is about the live session, not a past one being read.
    set({ historyRun: null })
    await attempt(
      () => api.agent.send({ text, projectPath: project.path, modelId: get().engine?.modelId ?? null }),
      (message) => get().toast('error', i18n.t('code:toast.agentFailed'), message)
    )
  },

  async clearRun() {
    if (!(await get().confirmDiscardingEdits(i18n.t('code:confirm.discardRun')))) return
    const result = await attempt(
      () => api.agent.clear(),
      (message) => get().toast('error', i18n.t('code:toast.clearFailed'), message)
    )
    if (result && !result.cleared) {
      get().toast('warn', i18n.t('code:toast.stillWorking'), i18n.t('code:toast.stopToStart'))
      return
    }
    set({ run: null, historyRun: null })
    // Let the empty-state composer take the caret.
    setTimeout(() => window.dispatchEvent(new Event('rorbu:focus-composer')), 0)
  },

  /* ------------------------------------------------------------- design */

  async openDesign(id) {
    const design = await attempt(() => api.design.get(id))
    // Its own busy state stays where it is: another design may be generating.
    set({ activeDesignId: id, design })
  },

  async newDesign() {
    const design = await attempt(() => api.design.create())
    if (!design) return
    const designs = await api.design.list()
    set({ designs, activeDesignId: design.id, design })
  },

  async refreshDesigns() {
    const designs = await attempt(() => api.design.list())
    if (designs) set({ designs })
  },

  async promptDesign(text, references = []) {
    let id = get().activeDesignId
    if (!id) {
      await get().newDesign()
      id = get().activeDesignId
    }
    if (!id) return
    set({ designBusy: { ...get().designBusy, [id]: null } })
    const images = references
      .filter((a) => a.dataUrl)
      .map((a) => ({ name: a.name, dataUrl: a.dataUrl! }))
    const design = await attempt(
      () => api.design.prompt(id!, text, get().engine?.modelId ?? null, images),
      (message) => get().toast('error', i18n.t('design:toast.failed'), message)
    )
    // The result belongs to the design it was asked for. If another one is on
    // screen by now, it waits in its own project until that is opened again.
    if (design && get().activeDesignId === id) set({ design })
    const busy = { ...get().designBusy }
    delete busy[id]
    set({ designBusy: busy })
    void get().refreshDesigns()
  },

  /* ----------------------------------------------------------- settings */

  async patchSettings(patch) {
    const next = await attempt(
      () => api.settings.patch(patch),
      (message) => get().toast('error', i18n.t('saveFailed'), message)
    )
    if (next) set({ settings: next })
  }
}))

/** Whether the agent is working on the design on screen. */
export const selectDesignWorking = (state: State): boolean =>
  state.activeDesignId !== null && state.activeDesignId in state.designBusy

/** Its progress, once the agent has reported some. */
export const selectDesignProgress = (state: State): DesignProgress | null =>
  state.activeDesignId ? (state.designBusy[state.activeDesignId] ?? null) : null

/** The run on screen in the code view: a past one being read, else the live one. */
export const selectShownRun = (state: State): AgentRun | null => state.historyRun ?? state.run

/** The answer streaming into the conversation on screen, if any. */
export const selectActiveStream = (state: State): StreamingState | null =>
  state.activeConversationId ? (state.streaming[state.activeConversationId] ?? null) : null

