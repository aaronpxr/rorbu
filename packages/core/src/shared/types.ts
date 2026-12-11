/**
 * Types shared between the Electron main process, the preload bridge and the
 * renderer. Nothing in here may import from `electron` or from `node:*` — the
 * renderer bundles this file too.
 */

/* ------------------------------------------------------------------ modes */

export type Mode = 'chat' | 'code' | 'design' | 'models' | 'settings'

export type Backend = 'cuda' | 'metal' | 'vulkan' | 'rocm' | 'cpu'

export type Capability = 'chat' | 'code' | 'vision' | 'embedding' | 'tools' | 'reasoning'

/* --------------------------------------------------------------- hardware */

export interface GpuInfo {
  index: number
  vendor: string
  model: string
  vramTotalBytes: number
  vramUsedBytes: number
  driver?: string
  /** Backends this GPU can actually serve. */
  backends: Backend[]
}

/**
 * The values of Node's `process.platform`, spelled out: this file is part of
 * the shared core, which the phone app compiles too, and React Native has no
 * `NodeJS` namespace to borrow them from.
 */
export type OsPlatform = 'aix' | 'android' | 'darwin' | 'freebsd' | 'haiku' | 'linux' | 'openbsd' | 'sunos' | 'win32' | 'cygwin' | 'netbsd'

export interface HardwareSnapshot {
  os: { platform: OsPlatform; release: string; arch: string; distro: string }
  cpu: { brand: string; physicalCores: number; cores: number; speedGHz: number; load: number }
  memory: { totalBytes: number; usedBytes: number; freeBytes: number }
  gpus: GpuInfo[]
  activeGpuIndex: number
  storage: { modelsDir: string; modelsBytes: number; diskTotalBytes: number; diskFreeBytes: number }
  availableBackends: Backend[]
  recommendedBackend: Backend
  /** Rough budget the model picker uses: VRAM on a discrete GPU, unified RAM on Apple silicon. */
  inferenceBudgetBytes: number
  capturedAt: number
}

/* --------------------------------------------------------------- settings */

export interface ComputeSettings {
  backend: Backend | 'auto'
  gpuLayers: number | 'auto'
  gpuIndex: number
  threads: number | 'auto'
  batchSize: number
  ubatchSize: number
  keepWarm: boolean
  keepWarmMinutes: number
  flashAttention: boolean
  mmap: boolean
  mlock: boolean
  /** Extra flags appended verbatim to the llama.cpp server command line. */
  extraArgs: string
  /** Which installed runtime to launch, or null to pick the best available. */
  runtimeId: string | null
  /** A llama-server binary the user pointed us at by hand. */
  runtimeBinary: string | null
}

export interface InferenceDefaults {
  temperature: number
  topP: number
  topK: number
  minP: number
  repeatPenalty: number
  repeatLastN: number
  presencePenalty: number
  frequencyPenalty: number
  maxTokens: number
  contextLength: number
  seed: number
  systemPrompt: string
  stopStrings: string[]
  /** Show the model's chain-of-thought block when it emits one. */
  showReasoning: boolean
  /**
   * Constrain the sampler to the reply shape the agents ask for, where the
   * backend supports it. Off falls back to asking politely in the prompt.
   */
  structuredOutput: boolean
}

export interface StorageSettings {
  modelsDir: string
  runtimesDir: string
  /** Soft budget for the models folder; a download that would pass it is refused. */
  cacheLimitGB: number
  defaultQuant: string
}

export type CommandPolicy = 'never' | 'ask' | 'always'

export interface AgentPermissions {
  readFiles: boolean
  /**
   * 'ask' stages every edit as a diff to accept or reject; 'always' writes it
   * straight to disk. Secrets and `.git` ask either way.
   */
  writeFiles: CommandPolicy
  runCommands: CommandPolicy
  networkAccess: boolean
  workspaceOnly: boolean
  /** The longest plan the agent makes for one message, up to `MAX_PLAN_STEPS`. */
  maxSteps: number
  maxToolCallsPerStep: number
  commandTimeoutMs: number
  allowList: string[]
  denyList: string[]
}

export interface RetrievalSettings {
  /** Which installed model to embed with; null picks the first suitable one. */
  embeddingModelId: string | null
  /** Let the code agent search the project index. */
  agentSearch: boolean
}

export interface PrivacySettings {
  /** Blocks the model catalogue and every download. Local inference is unaffected. */
  offlineMode: boolean
  huggingFaceToken: string
}

export interface ServerSettings {
  enabled: boolean
  host: string
  port: number
  cors: boolean
  apiKey: string
  logRequests: boolean
}

/**
 * The companion API a phone pairs with (`shared/companion.ts`). Off until the
 * user turns it on: it is the one listener that faces the network.
 */
export interface CompanionSettings {
  enabled: boolean
  port: number
}

/** `system` follows the OS, live; the other two pin the window to one scheme. */
export type ThemeSetting = 'system' | 'light' | 'dark'

/** `system` picks from the OS languages; English is the fallback for the rest. */
export type LanguageSetting = 'system' | 'en' | 'de'

export interface AppearanceSettings {
  accent: string
  uiScale: number
  reduceMotion: boolean
  showStatusBar: boolean
  theme: ThemeSetting
  language: LanguageSetting
}

export type ShortcutId =
  | 'palette'
  | 'newChat'
  | 'agentTask'
  | 'newDesign'
  | 'switchModel'
  | 'settings'
  | 'toggleSidebar'
  | 'stopGeneration'
  | 'focusComposer'
  | 'nextMode'

export interface Settings {
  compute: ComputeSettings
  inference: InferenceDefaults
  storage: StorageSettings
  agent: AgentPermissions
  retrieval: RetrievalSettings
  privacy: PrivacySettings
  server: ServerSettings
  companion: CompanionSettings
  appearance: AppearanceSettings
  onboardingComplete: boolean
  lastMode: Mode
  lastModelId: string | null
}

/* ----------------------------------------------------------------- models */

export interface InstalledModel {
  id: string
  name: string
  repo: string
  filename: string
  path: string
  quant: string
  sizeBytes: number
  /** What the weights advertise. Everything reads this; nothing wanted a cap. */
  maxContextLength: number
  params: string
  arch: string
  capabilities: Capability[]
  chatTemplate?: string
  /**
   * The vision projector (`mmproj-*.gguf`) that goes with these weights, when
   * there is one. llama.cpp only reads images with it loaded alongside, so it
   * is also what decides whether a local model has the `vision` capability.
   */
  projector?: string
  addedAt: number
  lastUsedAt?: number
  /** Set once we have actually run the model. */
  measuredTokensPerSec?: number
}

export type FitVerdict = 'fits' | 'tight' | 'wont-fit'

/**
 * How well a model fits this machine. The renderer puts it into words from
 * the verdict and the numbers; the main process used to send an English
 * label along with them, which no screen could show in German.
 */
export interface Fit {
  verdict: FitVerdict
  requiredBytes: number
  offloadLayers?: number
}

/** One file of a quantisation — a whole model, or one shard of a split one. */
export interface VariantPart {
  /** Path inside the repository, e.g. `Q4_K_M/model-00001-of-00003.gguf`. */
  path: string
  sizeBytes: number
  url: string
  /** The SHA-256 Hugging Face publishes as the LFS oid, when the file has one. */
  sha256?: string
}

export interface QuantVariant {
  quant: string
  filename: string
  sizeBytes: number
  /**
   * Every file that has to land for this quantisation to load. Large models are
   * published in shards, and downloading only the first one produced a library
   * entry that looked complete and failed at load time.
   */
  parts: VariantPart[]
  vramBytes: number
  estTokensPerSec: number | null
  /** MMLU delta versus the F16 weights, as a negative percentage. */
  qualityDelta: number
  recommended: boolean
  url: string
  fit: Fit
}

/**
 * A catalogue model's one-line description, as a key the renderer translates
 * (`models:blurb.<key>`) with the numbers that go into it.
 */
export type CatalogBlurb =
  /** A curated entry: its id. */
  | { key: 'curated'; id: string }
  /** A model found on the Hub: its size label and how often it was downloaded. */
  | { key: 'gguf'; params: string; downloads?: number }

/** How far a design generation has got, as a key the renderer translates (`design:progress.<phase>`). */
export interface DesignProgress {
  phase: 'plan' | 'sectionsPlanned' | 'changesPlanned' | 'page' | 'pageSections' | 'pageDone' | 'components' | 'edits' | 'editsDone'
  /** Sections or changes planned, sections closed, edits written — for the phases that count. */
  count?: number
  tokens: number
}

export interface CatalogModel {
  id: string
  name: string
  repo: string
  publisher: string
  blurb: CatalogBlurb
  params: string
  contextLength: number
  capabilities: Capability[]
  downloads?: number
  likes?: number
  /** Populated lazily by the Hugging Face resolver. */
  variants?: QuantVariant[]
  defaultSizeBytes: number
  fit?: Fit
  installed?: boolean
  gated?: boolean
  license?: string
}

export type DownloadStatus =
  | 'queued'
  | 'downloading'
  | 'paused'
  | 'verifying'
  | 'done'
  | 'error'
  | 'cancelled'

export interface DownloadJob {
  id: string
  repo: string
  filename: string
  modelName: string
  quant: string
  /** Where the loadable file lands — the first shard, for a split model. */
  destPath: string
  totalBytes: number
  receivedBytes: number
  bytesPerSec: number
  etaSeconds: number
  status: DownloadStatus
  error?: string
  startedAt: number
  finishedAt?: number
  /** How many files this job covers, and which one is in flight. 1-based. */
  partCount: number
  partIndex: number
}

/* ---------------------------------------------------------------- runtime */

export interface RuntimeInfo {
  id: string
  label: string
  backend: Backend
  version: string
  installed: boolean
  path?: string
  sizeBytes?: number
  /** True when this is the runtime the engine will actually use. */
  active: boolean
  source: 'managed' | 'system' | 'manual'
}

export type EngineStatus =
  | 'idle'
  | 'starting'
  | 'loading'
  | 'ready'
  | 'generating'
  | 'stopping'
  | 'error'

export interface EngineState {
  status: EngineStatus
  modelId: string | null
  modelName: string | null
  quant: string | null
  backend: Backend | null
  contextLength: number
  contextUsed: number
  tokensPerSec: number
  ttftMs: number
  vramUsedBytes: number
  loadedAt: number | null
  error: string | null
  /**
   * Loaded, but not the way it should be — the runtime put no layers on the
   * GPU, so it runs on the CPU at a fraction of the speed. Null when all is well.
   */
  warning?: string | null
  /** Which adapter is serving requests. */
  provider: 'llama.cpp' | 'ollama' | 'openai-compatible' | 'cloud' | null
  endpoint: string | null
}

/* ------------------------------------------------------------------- chat */

export type Role = 'user' | 'assistant' | 'system' | 'tool'

export interface Attachment {
  id: string
  name: string
  path?: string
  mime: string
  sizeBytes: number
  /** Extracted plain text for documents. */
  text?: string
  /**
   * The image as a data URL. Present while an attachment travels between the
   * renderer and the main process; a saved chat keeps only `path`, and the
   * data URL is read back from it when the chat is opened or sent.
   */
  dataUrl?: string
  pages?: number
  tokens?: number
}

export interface MessageStats {
  tokens: number
  promptTokens: number
  tokensPerSec: number
  ttftMs: number
  durationMs: number
  /** Earlier turns left out of the prompt because the window was full. */
  trimmedMessages?: number
}

export interface ChatMessage {
  id: string
  role: Role
  content: string
  reasoning?: string
  createdAt: number
  attachments?: Attachment[]
  stats?: MessageStats
  modelId?: string
  error?: string
  /**
   * Why the model stopped, as the runtime said it. `length` means the answer
   * was cut off at the token limit rather than finished.
   */
  finishReason?: string
}

export interface ConversationMeta {
  id: string
  title: string
  modelId: string | null
  modelName: string | null
  createdAt: number
  updatedAt: number
  messageCount: number
  attachmentCount: number
  pinned: boolean
  archived: boolean
}

export interface Conversation extends ConversationMeta {
  messages: ChatMessage[]
  overrides?: Partial<InferenceDefaults>
  /** The on-disk format this chat was written in; see `CHAT_SCHEMA_VERSION`. */
  schemaVersion?: number
}

/* ------------------------------------------------------------ code agent */

export type StepStatus = 'queued' | 'running' | 'done' | 'error' | 'skipped'

export interface FileChange {
  path: string
  added: number
  removed: number
}

export interface DiffHunk {
  header: string
  lines: { type: 'ctx' | 'add' | 'del'; oldNo: number | null; newNo: number | null; text: string }[]
}

export interface PendingEdit {
  id: string
  path: string
  absPath: string
  oldText: string
  newText: string
  hunks: DiffHunk[]
  added: number
  removed: number
  isNew: boolean
  applied: boolean
  /**
   * A secrets file or something inside `.git`. Accept all and a step's Accept
   * leave it out; it is written only when accepted on its own (checkup M3).
   */
  sensitive?: boolean
}

/**
 * What the renderer actually needs to draw a diff. The full and new text of
 * every staged file used to ride along on every agent state update — and the
 * agent publishes one on each log line — which meant megabytes over IPC per
 * line on a run that touched large files. They stay in the main process.
 */
export type StagedEdit = Omit<PendingEdit, 'oldText' | 'newText'>

export interface AgentStep {
  id: string
  title: string
  status: StepStatus
  /** Which message of the session this step belongs to, so the panel can group them. */
  turn?: number
  detail?: string
  files?: FileChange[]
  editIds?: string[]
  startedAt?: number
  endedAt?: number
  durationMs?: number
  error?: string
}

/**
 * What the agent said, as prose, alongside the mechanical log.
 *
 * The log answers "what did it do"; this answers "what is it thinking, and what
 * does it have to say to me". The model's reasoning and its prose between tool
 * calls used to be thrown away — only the one-line step summary survived.
 */
export interface AgentMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  reasoning?: string
  /** Which step the agent was on, so the transcript can be read against the plan. */
  step?: number
  /** Set while the answer to a question is still being written. */
  pending?: boolean
  ts: number
}

export type LogKind =
  | 'read'
  | 'write'
  | 'edit'
  | 'bash'
  | 'think'
  | 'search'
  | 'list'
  | 'error'
  | 'info'
  | 'output'

export interface LogEntry {
  id: string
  ts: number
  kind: LogKind
  text: string
  detail?: string
  level?: 'normal' | 'warn' | 'error'
}

export type RunStatus = 'idle' | 'planning' | 'running' | 'paused' | 'waiting' | 'done' | 'error' | 'cancelled'

/**
 * One agent session: a conversation about one project, not one task.
 *
 * `task` is what opened it, kept because the history list is a list of things
 * that were asked for. Everything after that is in `messages`.
 */
export interface AgentRun {
  id: string
  task: string
  projectPath: string
  modelId: string | null
  status: RunStatus
  steps: AgentStep[]
  currentStepIndex: number
  progress: number
  startedAt: number
  endedAt?: number
  log: LogEntry[]
  pendingEdits: StagedEdit[]
  messages: AgentMessage[]
  /** How many messages the user has sent in this session. */
  turn: number
  /** What each turn was asked to do; empty for a turn that only answered. */
  turns: string[]
  contextUsed: number
  contextTotal: number
  tokensPerSec: number
  error?: string
  /** Set when a command needs the user's blessing before it runs. */
  approval?: { id: string; kind: 'command' | 'write' | 'read'; summary: string; detail: string }
}

/** One retrieved passage, with enough to open the file at the right place. */
export interface RetrievalHit {
  path: string
  startLine: number
  endLine: number
  text: string
  /** Cosine similarity, 0 to 1. */
  score: number
  /** The file changed since it was indexed: the text is what it said then, the lines may have moved. */
  stale?: boolean
}

export interface IndexStatus {
  projectPath: string
  exists: boolean
  building: boolean
  chunks: number
  files: number
  builtAt: number | null
  modelId: string | null
  /** The project changed since the build (files edited, removed or added); a rebuild only re-embeds those. */
  stale: boolean
  /** How many indexed files changed or went away, plus files added since the build. */
  changedFiles: number
}

/** A finished run, as the history list shows it. The full run is read on demand. */
export interface RunSummary {
  id: string
  task: string
  projectPath: string
  projectName: string
  status: RunStatus
  startedAt: number
  endedAt?: number
  steps: number
  filesChanged: number
}

export interface ProjectInfo {
  path: string
  name: string
  branch: string | null
  dirtyCount: number
  isGit: boolean
}

/** One changed file in the working tree, as the commit panel lists it. */
export interface WorkingTreeFile {
  path: string
  /** For a rename, where it came from. */
  from?: string
  status: 'M' | 'A' | 'D' | 'R' | '?'
  staged: boolean
  untracked: boolean
}

export interface FileNode {
  name: string
  path: string
  relPath: string
  isDir: boolean
  gitStatus?: 'M' | 'A' | 'D' | 'U' | '?'
  children?: FileNode[]
  expanded?: boolean
}

/* ---------------------------------------------------------- design agent */

export interface DesignFile {
  path: string
  content: string
  language: 'tsx' | 'jsx' | 'css' | 'html' | 'ts' | 'js' | 'json'
}

export interface DesignMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  version?: number
  files?: string[]
  createdAt: number
}

export interface DesignVersion {
  version: number
  files: DesignFile[]
  html: string
  createdAt: number
  summary: string
}

export interface DesignProject {
  id: string
  name: string
  currentVersion: number
  versions: DesignVersion[]
  messages: DesignMessage[]
  createdAt: number
  updatedAt: number
}

/**
 * A design as the picker lists it.
 *
 * `list()` used to hand back whole projects — every version, and each version is
 * a complete HTML document. The sidebar shows a name and a version number, but
 * the list is refetched on every `design:changed`, which fires twice per prompt,
 * so a handful of designs meant megabytes over IPC to redraw two lines of text.
 */
export interface DesignSummary {
  id: string
  name: string
  currentVersion: number
  versionCount: number
  messageCount: number
  createdAt: number
  updatedAt: number
}

export type Viewport = 'desktop' | 'tablet' | 'mobile'

/* -------------------------------------------------------------- streaming */

export type StreamEvent =
  | { type: 'start'; messageId: string }
  | { type: 'reasoning'; messageId: string; delta: string }
  | { type: 'delta'; messageId: string; delta: string }
  | { type: 'done'; messageId: string; content: string; stats?: MessageStats }
  | { type: 'error'; messageId: string; error: string }

export interface Notification {
  id: string
  kind: 'info' | 'success' | 'warn' | 'error'
  title: string
  body?: string
  ts: number
}

/* -------------------------------------------------------------------- ipc */

/** What the app reports about itself. */
export interface AppInfo {
  version: string
  name: string
  platform: string
  electron: string
  node: string
  userData: string
  modelsDir: string
  runtimesDir: string
}

export interface BenchmarkResult {
  tokensPerSec: number
  tokens: number
  seconds: number
  model: string | null
  backend: string | null
  gpu: string
}

/** Another local server found on this machine. */
export interface ExternalProviderInfo {
  id: string
  label: string
  endpoint: string
  kind: 'ollama' | 'openai-compatible'
  models: string[]
}

/** Rorbu's own OpenAI-compatible server. */
export interface LocalServerState {
  running: boolean
  host: string
  port: number
  url: string | null
  error: string | null
  requests: number
  startedAt: number | null
}

export interface RuntimeProgress {
  id?: string
  phase: string
  received?: number
  total?: number
}

export interface IndexProgress {
  projectPath: string
  phase: string
  done?: number
  total?: number
}

/**
 * How a failed call reaches the renderer. Electron's context bridge keeps only
 * the message of an `Error` — a `code` on it is dropped on the way across — so
 * the preload rejects with this plain object instead. It has a `message` like
 * an Error, and a `code` the renderer can act on.
 */
export interface IpcError {
  name: 'RorbuError'
  message: string
  code?: string
  status?: number
}
