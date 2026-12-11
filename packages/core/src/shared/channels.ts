import type {
  AgentRun,
  AppInfo,
  Attachment,
  Backend,
  BenchmarkResult,
  CatalogModel,
  Conversation,
  ConversationMeta,
  DesignProgress,
  DesignProject,
  DesignSummary,
  DownloadJob,
  EngineState,
  ExternalProviderInfo,
  FileNode,
  HardwareSnapshot,
  IndexProgress,
  IndexStatus,
  InferenceDefaults,
  InstalledModel,
  IpcError,
  LocalServerState,
  OsPlatform,
  ProjectInfo,
  QuantVariant,
  RetrievalHit,
  RunSummary,
  RuntimeInfo,
  RuntimeProgress,
  Settings,
  StreamEvent,
  WorkingTreeFile
} from './types'
import type { CompanionState, PairingOffer } from './companion'

/** Every IPC channel name, in one place, so main and preload can't drift. */
export const CH = {
  // window
  windowMinimize: 'window:minimize',
  windowMaximize: 'window:maximize',
  windowClose: 'window:close',
  windowIsMaximized: 'window:isMaximized',
  windowState: 'window:state',
  windowSetZoom: 'window:setZoom',
  platform: 'app:platform',
  appInfo: 'app:info',

  // settings
  settingsGet: 'settings:get',
  settingsPatch: 'settings:patch',
  settingsReset: 'settings:reset',
  settingsChanged: 'settings:changed',
  settingsPickDir: 'settings:pickDir',
  settingsOpenPath: 'settings:openPath',

  // hardware
  hwSnapshot: 'hw:snapshot',
  hwTick: 'hw:tick',
  hwBenchmark: 'hw:benchmark',

  // models
  modelsList: 'models:list',
  modelsRescan: 'models:rescan',
  modelsDelete: 'models:delete',
  modelsImport: 'models:import',
  modelsUpdate: 'models:update',
  modelsChanged: 'models:changed',
  catalogRecommended: 'catalog:recommended',
  catalogTrending: 'catalog:trending',
  catalogSearch: 'catalog:search',
  catalogVariants: 'catalog:variants',
  downloadStart: 'download:start',
  downloadPause: 'download:pause',
  downloadResume: 'download:resume',
  downloadCancel: 'download:cancel',
  downloadList: 'download:list',
  downloadProgress: 'download:progress',

  // runtimes
  runtimeList: 'runtime:list',
  runtimeInstall: 'runtime:install',
  runtimeCancelInstall: 'runtime:cancelInstall',
  runtimeRemove: 'runtime:remove',
  runtimeSelect: 'runtime:select',
  runtimeLocate: 'runtime:locate',
  runtimeProgress: 'runtime:progress',

  // engine
  engineState: 'engine:state',
  engineLoad: 'engine:load',
  engineUnload: 'engine:unload',
  engineChanged: 'engine:changed',
  engineProbe: 'engine:probe',

  // chat
  chatList: 'chat:list',
  chatGet: 'chat:get',
  chatCreate: 'chat:create',
  chatDelete: 'chat:delete',
  chatRename: 'chat:rename',
  chatArchive: 'chat:archive',
  chatPin: 'chat:pin',
  chatOverrides: 'chat:overrides',
  chatSend: 'chat:send',
  chatRegenerate: 'chat:regenerate',
  chatEditMessage: 'chat:editMessage',
  chatStop: 'chat:stop',
  chatStream: 'chat:stream',
  chatChanged: 'chat:changed',
  chatAttach: 'chat:attach',
  chatAttachPaths: 'chat:attachPaths',
  chatAttachImage: 'chat:attachImage',
  chatExport: 'chat:export',

  // code agent
  projectOpen: 'project:open',
  projectRecent: 'project:recent',
  projectInfo: 'project:info',
  projectTree: 'project:tree',
  projectReadFile: 'project:readFile',
  projectWorkingTree: 'project:workingTree',
  projectFileDiff: 'project:fileDiff',
  projectCommit: 'project:commit',
  indexStatus: 'index:status',
  indexBuild: 'index:build',
  indexCancel: 'index:cancel',
  indexRemove: 'index:remove',
  indexSearch: 'index:search',
  indexProgress: 'index:progress',
  agentSend: 'agent:send',
  agentPause: 'agent:pause',
  agentResume: 'agent:resume',
  agentCancel: 'agent:cancel',
  agentClear: 'agent:clear',
  agentState: 'agent:state',
  agentChanged: 'agent:changed',
  agentHistory: 'agent:history',
  agentHistoryGet: 'agent:historyGet',
  agentHistoryDelete: 'agent:historyDelete',
  agentHistoryClear: 'agent:historyClear',
  agentAcceptEdit: 'agent:acceptEdit',
  agentRejectEdit: 'agent:rejectEdit',
  agentAcceptAll: 'agent:acceptAll',
  agentApproval: 'agent:approval',

  // design
  designList: 'design:list',
  designGet: 'design:get',
  designCreate: 'design:create',
  designDelete: 'design:delete',
  designRename: 'design:rename',
  designPrompt: 'design:prompt',
  designStop: 'design:stop',
  designChanged: 'design:changed',
  designProgress: 'design:progress',
  designExport: 'design:export',
  designRevert: 'design:revert',

  // local server
  serverStart: 'server:start',
  serverStop: 'server:stop',
  serverState: 'server:state',
  serverChanged: 'server:changed',
  serverLog: 'server:log',

  // companion API (the phone app)
  companionState: 'companion:state',
  companionSetEnabled: 'companion:setEnabled',
  companionPair: 'companion:pair',
  companionCancelPairing: 'companion:cancelPairing',
  companionRevoke: 'companion:revoke',
  companionChanged: 'companion:changed',

  // misc
  openExternal: 'app:openExternal',
  showItemInFolder: 'app:showItemInFolder',
  checkForUpdates: 'app:checkForUpdates',
  openLogsFolder: 'app:openLogsFolder'
} as const

/**
 * What every invoke channel takes and gives back — the one place main and
 * preload agree on it.
 *
 * The names were shared, the types were not: the preload declared its own
 * return types by hand, and nothing checked them against what the main process
 * actually returned (`models:update` said `InstalledModel` and could return
 * `undefined`). Both sides are now typed from this, so a drift is a compile
 * error instead of a surprise in the renderer.
 */
export interface IpcInvoke {
  [CH.windowMinimize]: () => void
  [CH.windowMaximize]: () => boolean
  [CH.windowClose]: () => void
  [CH.windowIsMaximized]: () => boolean
  [CH.windowSetZoom]: (factor: number) => number
  [CH.platform]: () => OsPlatform
  [CH.appInfo]: () => AppInfo

  [CH.settingsGet]: () => Settings
  [CH.settingsPatch]: (patch: Record<string, unknown>) => Settings
  [CH.settingsReset]: (section?: keyof Settings) => Settings
  [CH.settingsPickDir]: (title?: string) => string | null
  [CH.settingsOpenPath]: (path: string) => string

  [CH.hwSnapshot]: (force?: boolean) => HardwareSnapshot
  [CH.hwBenchmark]: () => BenchmarkResult

  [CH.modelsList]: () => InstalledModel[]
  [CH.modelsRescan]: () => InstalledModel[]
  [CH.modelsDelete]: (id: string) => boolean
  [CH.modelsUpdate]: (id: string, patch: Record<string, unknown>) => InstalledModel | undefined
  [CH.modelsImport]: () => InstalledModel[]
  [CH.catalogRecommended]: () => CatalogModel[]
  [CH.catalogTrending]: () => CatalogModel[]
  [CH.catalogSearch]: (query: string) => CatalogModel[]
  [CH.catalogVariants]: (repo: string) => QuantVariant[]
  [CH.downloadStart]: (input: { repo: string; quant?: string; modelName?: string }) => DownloadJob
  [CH.downloadPause]: (id: string) => void
  [CH.downloadResume]: (id: string) => void
  [CH.downloadCancel]: (id: string) => void
  [CH.downloadList]: () => DownloadJob[]

  [CH.runtimeList]: () => RuntimeInfo[]
  [CH.runtimeInstall]: (backend: Backend) => RuntimeInfo
  [CH.runtimeCancelInstall]: () => void
  [CH.runtimeRemove]: (backend: Backend) => void
  [CH.runtimeSelect]: (id: string) => void
  [CH.runtimeLocate]: () => string | null

  [CH.engineState]: () => EngineState
  [CH.engineLoad]: (modelId: string, contextLength?: number) => EngineState
  [CH.engineUnload]: () => EngineState
  [CH.engineProbe]: () => ExternalProviderInfo[]

  [CH.chatList]: () => ConversationMeta[]
  [CH.chatGet]: (id: string) => Conversation | null
  [CH.chatCreate]: (input?: { title?: string; modelId?: string | null }) => Conversation
  [CH.chatDelete]: (id: string) => boolean
  [CH.chatRename]: (id: string, title: string) => Conversation | null
  [CH.chatArchive]: (id: string, archived: boolean) => Conversation | null
  [CH.chatPin]: (id: string, pinned: boolean) => Conversation | null
  [CH.chatOverrides]: (id: string, overrides: Partial<InferenceDefaults> | null) => Conversation | null
  [CH.chatSend]: (input: { conversationId: string; text: string; attachments?: Attachment[]; modelId?: string | null }) => void
  [CH.chatRegenerate]: (id: string, messageId?: string) => void
  [CH.chatEditMessage]: (id: string, messageId: string, text: string) => void
  [CH.chatStop]: (id: string) => void
  [CH.chatAttach]: () => Attachment[]
  [CH.chatAttachPaths]: (paths: string[]) => Attachment[]
  [CH.chatAttachImage]: (name: string, dataUrl: string) => Attachment
  [CH.chatExport]: (id: string) => string | null

  [CH.projectOpen]: () => ProjectInfo | null
  [CH.projectRecent]: () => ProjectInfo[]
  [CH.projectInfo]: (path: string) => ProjectInfo
  [CH.projectTree]: (path: string) => FileNode[]
  [CH.projectReadFile]: (path: string) => string
  [CH.projectWorkingTree]: (path: string) => WorkingTreeFile[]
  [CH.projectFileDiff]: (path: string, file: string, staged: boolean) => string
  [CH.projectCommit]: (path: string, message: string, files: string[]) => { hash: string; subject: string }
  [CH.indexStatus]: (path: string) => IndexStatus
  [CH.indexBuild]: (path: string) => IndexStatus
  [CH.indexCancel]: () => void
  [CH.indexRemove]: (path: string) => void
  [CH.indexSearch]: (path: string, query: string, limit?: number) => RetrievalHit[]
  [CH.agentSend]: (input: { text: string; projectPath: string; modelId?: string | null }) => AgentRun
  [CH.agentPause]: () => void
  [CH.agentResume]: () => void
  [CH.agentCancel]: () => void
  [CH.agentClear]: () => { cleared: boolean; discardedEdits: number }
  [CH.agentState]: () => AgentRun | null
  [CH.agentHistory]: () => RunSummary[]
  [CH.agentHistoryGet]: (id: string) => AgentRun | null
  [CH.agentHistoryDelete]: (id: string) => boolean
  [CH.agentHistoryClear]: () => number
  [CH.agentAcceptEdit]: (id: string, hunks?: number[]) => void
  [CH.agentRejectEdit]: (id: string) => void
  [CH.agentAcceptAll]: () => void
  [CH.agentApproval]: (approved: boolean) => void

  [CH.designList]: () => DesignSummary[]
  [CH.designGet]: (id: string) => DesignProject | null
  [CH.designCreate]: (name?: string) => DesignProject
  [CH.designDelete]: (id: string) => boolean
  [CH.designRename]: (id: string, name: string) => DesignProject | null
  [CH.designPrompt]: (
    id: string,
    text: string,
    modelId?: string | null,
    references?: { name: string; dataUrl: string }[]
  ) => DesignProject
  [CH.designStop]: (id: string) => void
  [CH.designRevert]: (id: string, version: number) => DesignProject | null
  [CH.designExport]: (id: string) => { dir: string; files: string[] } | null

  [CH.serverStart]: () => LocalServerState
  [CH.serverStop]: () => LocalServerState
  [CH.serverState]: () => LocalServerState

  [CH.companionState]: () => CompanionState
  [CH.companionSetEnabled]: (enabled: boolean) => CompanionState
  [CH.companionPair]: () => PairingOffer
  [CH.companionCancelPairing]: () => void
  [CH.companionRevoke]: (deviceId: string) => CompanionState

  [CH.openExternal]: (url: string) => boolean
  [CH.showItemInFolder]: (path: string) => void
  [CH.checkForUpdates]: () => void
  [CH.openLogsFolder]: () => string
}

/** What each event channel carries from main to the renderer. */
export interface IpcEvents {
  [CH.windowState]: [maximized: boolean]
  [CH.settingsChanged]: [settings: Settings]
  [CH.hwTick]: [snapshot: HardwareSnapshot]
  [CH.modelsChanged]: [list: InstalledModel[]]
  [CH.downloadProgress]: [job: DownloadJob]
  [CH.runtimeProgress]: [progress: RuntimeProgress]
  [CH.engineChanged]: [state: EngineState]
  [CH.chatStream]: [conversationId: string, event: StreamEvent]
  [CH.chatChanged]: [id: string, list: ConversationMeta[]]
  [CH.indexProgress]: [progress: IndexProgress]
  [CH.agentChanged]: [run: AgentRun | null]
  [CH.designChanged]: [id: string, working?: boolean]
  [CH.designProgress]: [id: string, progress: DesignProgress]
  [CH.serverChanged]: [state: LocalServerState]
  [CH.serverLog]: [line: string]
  [CH.companionChanged]: [state: CompanionState]
  'menu:command': [command: string]
}

export type InvokeChannel = keyof IpcInvoke
export type EventChannel = keyof IpcEvents
export type InvokeArgs<K extends InvokeChannel> = Parameters<IpcInvoke[K]>
export type InvokeResult<K extends InvokeChannel> = ReturnType<IpcInvoke[K]>

/**
 * A failure as the main process sends it over IPC: one line of JSON after a
 * marker, so the preload can tell it from Electron's own wrapping and recover
 * the code that the context bridge would otherwise drop.
 */
export const IPC_ERROR_MARKER = '\u0001rorbu-error\u0001'


/**
 * What a failed call rejects with in the renderer.
 *
 * Electron hands back "Error invoking remote method 'x': Error: …", and its
 * context bridge drops everything of an Error but that message — so the
 * renderer showed the wrapping in its toasts and never saw a code. The main
 * process puts code and status into the message (`encodeIpcError`); this takes
 * them out again, for the preload to reject with a plain object, which crosses
 * the bridge whole. It has a `message` like an Error, so code that only reads
 * that keeps working.
 */
export function decodeIpcError(err: unknown): IpcError {
  const raw = err instanceof Error ? err.message : String((err as { message?: unknown } | null)?.message ?? err ?? '')
  const at = raw.indexOf(IPC_ERROR_MARKER)
  if (at !== -1) {
    try {
      const parsed = JSON.parse(raw.slice(at + IPC_ERROR_MARKER.length)) as { message?: string; code?: string; status?: number }
      return {
        name: 'RorbuError',
        message: parsed.message || 'Something went wrong.',
        ...(parsed.code ? { code: parsed.code } : {}),
        ...(typeof parsed.status === 'number' ? { status: parsed.status } : {})
      }
    } catch {
      /* not one of ours after all */
    }
  }
  return {
    name: 'RorbuError',
    message: raw.replace(/^Error invoking remote method '[^']+':\s*/, '').replace(/^Error:\s*/, '') || 'Something went wrong.'
  }
}
