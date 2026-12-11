import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { CH, decodeIpcError, type EventChannel, type InvokeArgs, type InvokeChannel, type InvokeResult, type IpcEvents } from '@shared/channels'
import type {
  AgentRun,
  Attachment,
  Backend,
  ConversationMeta,
  DesignProgress,
  DownloadJob,
  EngineState,
  HardwareSnapshot,
  InferenceDefaults,
  InstalledModel,
  LocalServerState,
  Settings,
  StreamEvent
} from '@shared/types'
import type { CompanionState } from '@shared/companion'

/**
 * A failed call rejects with a plain `IpcError` — see `decodeIpcError` for
 * why not an Error.
 */
function invoke<K extends InvokeChannel>(channel: K, ...args: InvokeArgs<K>): Promise<Awaited<InvokeResult<K>>> {
  return (ipcRenderer.invoke(channel, ...args) as Promise<Awaited<InvokeResult<K>>>).catch((err: unknown) =>
    Promise.reject(decodeIpcError(err))
  )
}

function on<K extends EventChannel>(channel: K, cb: (...args: IpcEvents[K]) => void): () => void {
  const listener = (_e: unknown, ...args: unknown[]): void => cb(...(args as IpcEvents[K]))
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api = {
  window: {
    minimize: () => invoke(CH.windowMinimize),
    maximize: () => invoke(CH.windowMaximize),
    close: () => invoke(CH.windowClose),
    isMaximized: () => invoke(CH.windowIsMaximized),
    setZoom: (factor: number) => invoke(CH.windowSetZoom, factor),
    onStateChange: (cb: (maximized: boolean) => void) => on(CH.windowState, cb)
  },

  app: {
    platform: () => invoke(CH.platform),
    info: () =>
      invoke(CH.appInfo),
    openExternal: (url: string) => invoke(CH.openExternal, url),
    showItemInFolder: (path: string) => invoke(CH.showItemInFolder, path),
    checkForUpdates: () => invoke(CH.checkForUpdates),
    openLogsFolder: () => invoke(CH.openLogsFolder),
    onMenuCommand: (cb: (command: string) => void) => on('menu:command', cb)
  },

  settings: {
    get: () => invoke(CH.settingsGet),
    patch: (patch: Record<string, unknown>) => invoke(CH.settingsPatch, patch),
    reset: (section?: keyof Settings) => invoke(CH.settingsReset, section),
    pickDir: (title?: string) => invoke(CH.settingsPickDir, title),
    openPath: (path: string) => invoke(CH.settingsOpenPath, path),
    onChange: (cb: (settings: Settings) => void) => on(CH.settingsChanged, cb)
  },

  hardware: {
    snapshot: (force?: boolean) => invoke(CH.hwSnapshot, force),
    benchmark: () => invoke(CH.hwBenchmark),
    onTick: (cb: (snapshot: HardwareSnapshot) => void) => on(CH.hwTick, cb)
  },

  models: {
    list: () => invoke(CH.modelsList),
    rescan: () => invoke(CH.modelsRescan),
    remove: (id: string) => invoke(CH.modelsDelete, id),
    update: (id: string, patch: Record<string, unknown>) => invoke(CH.modelsUpdate, id, patch),
    importFiles: () => invoke(CH.modelsImport),
    onChange: (cb: (list: InstalledModel[]) => void) => on(CH.modelsChanged, cb)
  },

  catalog: {
    recommended: () => invoke(CH.catalogRecommended),
    trending: () => invoke(CH.catalogTrending),
    search: (query: string) => invoke(CH.catalogSearch, query),
    variants: (repo: string) => invoke(CH.catalogVariants, repo)
  },

  downloads: {
    start: (input: { repo: string; quant?: string; modelName?: string }) => invoke(CH.downloadStart, input),
    pause: (id: string) => invoke(CH.downloadPause, id),
    resume: (id: string) => invoke(CH.downloadResume, id),
    cancel: (id: string) => invoke(CH.downloadCancel, id),
    list: () => invoke(CH.downloadList),
    onProgress: (cb: (job: DownloadJob) => void) => on(CH.downloadProgress, cb)
  },

  runtimes: {
    list: () => invoke(CH.runtimeList),
    install: (backend: Backend) => invoke(CH.runtimeInstall, backend),
    cancelInstall: () => invoke(CH.runtimeCancelInstall),
    remove: (backend: Backend) => invoke(CH.runtimeRemove, backend),
    select: (id: string) => invoke(CH.runtimeSelect, id),
    locate: () => invoke(CH.runtimeLocate),
    onProgress: (cb: (p: { id?: string; phase: string; received?: number; total?: number }) => void) =>
      on(CH.runtimeProgress, cb)
  },

  engine: {
    state: () => invoke(CH.engineState),
    load: (modelId: string, contextLength?: number) => invoke(CH.engineLoad, modelId, contextLength),
    unload: () => invoke(CH.engineUnload),
    probe: () => invoke(CH.engineProbe),
    onChange: (cb: (state: EngineState) => void) => on(CH.engineChanged, cb)
  },

  chat: {
    list: () => invoke(CH.chatList),
    get: (id: string) => invoke(CH.chatGet, id),
    create: (input?: { title?: string; modelId?: string | null }) => invoke(CH.chatCreate, input),
    remove: (id: string) => invoke(CH.chatDelete, id),
    rename: (id: string, title: string) => invoke(CH.chatRename, id, title),
    archive: (id: string, archived: boolean) => invoke(CH.chatArchive, id, archived),
    pin: (id: string, pinned: boolean) => invoke(CH.chatPin, id, pinned),
    setOverrides: (id: string, overrides: Partial<InferenceDefaults> | null) =>
      invoke(CH.chatOverrides, id, overrides),
    send: (input: { conversationId: string; text: string; attachments?: Attachment[]; modelId?: string | null }) =>
      invoke(CH.chatSend, input),
    regenerate: (id: string, messageId?: string) => invoke(CH.chatRegenerate, id, messageId),
    editMessage: (id: string, messageId: string, text: string) => invoke(CH.chatEditMessage, id, messageId, text),
    stop: (id: string) => invoke(CH.chatStop, id),
    attach: () => invoke(CH.chatAttach),
    attachPaths: (paths: string[]) => invoke(CH.chatAttachPaths, paths),
    /**
     * The on-disk path of a dropped File. `File.path` was removed in Electron
     * 32; `webUtils.getPathForFile` replaces it and is only reachable here.
     */
    pathForFile: (file: File): string => {
      try {
        return webUtils.getPathForFile(file)
      } catch {
        return ''
      }
    },
    attachImage: (name: string, dataUrl: string) => invoke(CH.chatAttachImage, name, dataUrl),
    exportMarkdown: (id: string) => invoke(CH.chatExport, id),
    onStream: (cb: (conversationId: string, event: StreamEvent) => void) =>
      on(CH.chatStream, cb),
    onChange: (cb: (id: string, list: ConversationMeta[]) => void) => on(CH.chatChanged, cb)
  },

  project: {
    open: () => invoke(CH.projectOpen),
    recent: () => invoke(CH.projectRecent),
    info: (path: string) => invoke(CH.projectInfo, path),
    tree: (path: string) => invoke(CH.projectTree, path),
    readFile: (path: string) => invoke(CH.projectReadFile, path),
    workingTree: (path: string) => invoke(CH.projectWorkingTree, path),
    fileDiff: (path: string, file: string, staged: boolean) =>
      invoke(CH.projectFileDiff, path, file, staged),
    commit: (path: string, message: string, files: string[]) =>
      invoke(CH.projectCommit, path, message, files)
  },

  index: {
    status: (path: string) => invoke(CH.indexStatus, path),
    build: (path: string) => invoke(CH.indexBuild, path),
    cancel: () => invoke(CH.indexCancel),
    remove: (path: string) => invoke(CH.indexRemove, path),
    search: (path: string, query: string, limit?: number) =>
      invoke(CH.indexSearch, path, query, limit),
    onProgress: (cb: (p: { projectPath: string; phase: string; done?: number; total?: number }) => void) =>
      on(CH.indexProgress, cb)
  },

  agent: {
    send: (input: { text: string; projectPath: string; modelId?: string | null }) => invoke(CH.agentSend, input),
    pause: () => invoke(CH.agentPause),
    resume: () => invoke(CH.agentResume),
    cancel: () => invoke(CH.agentCancel),
    clear: () => invoke(CH.agentClear),
    state: () => invoke(CH.agentState),
    acceptEdit: (id: string, hunks?: number[]) => invoke(CH.agentAcceptEdit, id, hunks),
    rejectEdit: (id: string) => invoke(CH.agentRejectEdit, id),
    acceptAll: () => invoke(CH.agentAcceptAll),
    answerApproval: (approved: boolean) => invoke(CH.agentApproval, approved),
    history: () => invoke(CH.agentHistory),
    historyGet: (id: string) => invoke(CH.agentHistoryGet, id),
    historyRemove: (id: string) => invoke(CH.agentHistoryDelete, id),
    historyClear: () => invoke(CH.agentHistoryClear),
    onChange: (cb: (run: AgentRun | null) => void) => on(CH.agentChanged, cb)
  },

  design: {
    list: () => invoke(CH.designList),
    get: (id: string) => invoke(CH.designGet, id),
    create: (name?: string) => invoke(CH.designCreate, name),
    remove: (id: string) => invoke(CH.designDelete, id),
    rename: (id: string, name: string) => invoke(CH.designRename, id, name),
    prompt: (id: string, text: string, modelId?: string | null, references?: { name: string; dataUrl: string }[]) =>
      invoke(CH.designPrompt, id, text, modelId, references),
    stop: (id: string) => invoke(CH.designStop, id),
    revert: (id: string, version: number) => invoke(CH.designRevert, id, version),
    exportTo: (id: string) => invoke(CH.designExport, id),
    onChange: (cb: (id: string, working?: boolean) => void) => on(CH.designChanged, cb),
    onProgress: (cb: (id: string, p: DesignProgress) => void) => on(CH.designProgress, cb)
  },

  server: {
    start: () => invoke(CH.serverStart),
    stop: () => invoke(CH.serverStop),
    state: () => invoke(CH.serverState),
    onChange: (cb: (state: LocalServerState) => void) => on(CH.serverChanged, cb),
    onLog: (cb: (line: string) => void) => on(CH.serverLog, cb)
  },

  /** The companion API a phone pairs with; see `shared/companion.ts`. */
  companion: {
    state: () => invoke(CH.companionState),
    setEnabled: (enabled: boolean) => invoke(CH.companionSetEnabled, enabled),
    /** A one-time pairing offer to show as a QR code (JSON); any earlier one stops working. */
    pair: () => invoke(CH.companionPair),
    /** Withdraws the current offer, e.g. when the QR code is closed. */
    cancelPairing: () => invoke(CH.companionCancelPairing),
    revoke: (deviceId: string) => invoke(CH.companionRevoke, deviceId),
    onChange: (cb: (state: CompanionState) => void) => on(CH.companionChanged, cb)
  }
}

export type RorbuApi = typeof api

contextBridge.exposeInMainWorld('rorbu', api)
