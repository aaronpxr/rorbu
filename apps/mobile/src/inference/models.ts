import { Directory, DownloadTask, File, Paths, type DownloadPauseState } from 'expo-file-system'
import { create } from 'zustand'
import { MOBILE_CATALOG, downloadUrl, modelFileName, type MobileModel } from './catalog'
import { planDownload, type DownloadPlan } from './downloadPlan'

/**
 * Downloads of on-device models: resumable, with a free-space check first.
 *
 * Resume works two ways:
 * - Pause/resume inside one app session, and across restarts after a pause:
 *   the native resume data is saved to `models/pending.json`.
 * - On iOS the transfer runs in a background URLSession, so it continues
 *   while the app is suspended. If iOS kills the app meanwhile, the JS side
 *   loses the task (an expo-file-system limit) and the download starts over.
 *
 * Not yet: SHA-256 verification of the finished file (needs a streaming hash
 * in native code; hashing 2 GB through the JS bridge is not an option), and
 * Android's user-initiated data transfer jobs for very long downloads.
 */

export interface DownloadState {
  status: 'downloading' | 'paused' | 'error'
  bytes: number
  total: number
  error?: string
}

interface LocalModelsStore {
  installed: Record<string, boolean>
  downloads: Record<string, DownloadState>
  loadedId: string | null
}

export const useLocalModels = create<LocalModelsStore>(() => ({ installed: {}, downloads: {}, loadedId: null }))

const tasks = new Map<string, DownloadTask>()

function modelsDir(): Directory {
  const dir = new Directory(Paths.document, 'models')
  if (!dir.exists) dir.create({ intermediates: true })
  return dir
}

export function modelFile(model: MobileModel): File {
  return new File(modelsDir(), modelFileName(model))
}

function pendingFile(): File {
  return new File(modelsDir(), 'pending.json')
}

type Pending = Record<string, { state: DownloadPauseState; bytes: number }>

function readPending(): Pending {
  try {
    const f = pendingFile()
    return f.exists ? (JSON.parse(f.textSync()) as Pending) : {}
  } catch {
    return {}
  }
}

async function writePending(pending: Pending): Promise<void> {
  await pendingFile().write(JSON.stringify(pending))
}

function setDownload(id: string, state: DownloadState | null): void {
  useLocalModels.setState((s) => {
    const downloads = { ...s.downloads }
    if (state) downloads[id] = state
    else delete downloads[id]
    return { downloads }
  })
}

/** Reads what is on disk: finished models and paused downloads. */
export function refreshLocalModels(): void {
  const installed: Record<string, boolean> = {}
  for (const model of MOBILE_CATALOG) {
    const f = modelFile(model)
    installed[model.id] = f.exists && f.size === model.sizeBytes
  }
  const downloads: Record<string, DownloadState> = {}
  for (const [id, p] of Object.entries(readPending())) {
    const model = MOBILE_CATALOG.find((m) => m.id === id)
    if (model) downloads[id] = { status: 'paused', bytes: p.bytes, total: model.sizeBytes }
  }
  useLocalModels.setState({ installed, downloads })
}

export function planFor(model: MobileModel): DownloadPlan {
  const f = modelFile(model)
  const paused = readPending()[model.id]
  return planDownload({
    sizeBytes: model.sizeBytes,
    finishedBytes: f.exists ? f.size : null,
    pausedBytes: paused ? paused.bytes : null,
    freeBytes: Paths.availableDiskSpace
  })
}

async function finish(model: MobileModel, result: File | null, task: DownloadTask): Promise<void> {
  if (result === null) {
    // Paused: keep the resume data so a restart can continue.
    const pending = readPending()
    const bytes = useLocalModels.getState().downloads[model.id]?.bytes ?? 0
    pending[model.id] = { state: task.savable(), bytes }
    await writePending(pending)
    setDownload(model.id, { status: 'paused', bytes, total: model.sizeBytes })
    return
  }
  tasks.delete(model.id)
  const pending = readPending()
  delete pending[model.id]
  await writePending(pending)
  if (result.size !== model.sizeBytes) {
    result.delete()
    setDownload(model.id, { status: 'error', bytes: 0, total: model.sizeBytes, error: 'size_mismatch' })
    return
  }
  setDownload(model.id, null)
  useLocalModels.setState((s) => ({ installed: { ...s.installed, [model.id]: true } }))
}

function onProgress(model: MobileModel) {
  return ({ bytesWritten }: { bytesWritten: number }) =>
    setDownload(model.id, { status: 'downloading', bytes: bytesWritten, total: model.sizeBytes })
}

function fail(model: MobileModel, e: unknown): void {
  tasks.delete(model.id)
  setDownload(model.id, { status: 'error', bytes: 0, total: model.sizeBytes, error: e instanceof Error ? e.message : String(e) })
}

/** Starts or resumes; returns the plan so the screen can explain `no_space`. */
export async function download(model: MobileModel): Promise<DownloadPlan> {
  const plan = planFor(model)
  if (plan.action === 'done') {
    useLocalModels.setState((s) => ({ installed: { ...s.installed, [model.id]: true } }))
    return plan
  }
  if (plan.action === 'no_space') return plan

  let task: DownloadTask
  const saved = readPending()[model.id]
  if (plan.action === 'resume' && saved) {
    task = DownloadTask.fromSavable(saved.state, { onProgress: onProgress(model) })
  } else {
    const target = modelFile(model)
    if (target.exists) target.delete()
    task = new DownloadTask(downloadUrl(model), target, { onProgress: onProgress(model), sessionType: 'background' })
  }
  tasks.set(model.id, task)
  setDownload(model.id, { status: 'downloading', bytes: saved?.bytes ?? 0, total: model.sizeBytes })
  const run = plan.action === 'resume' && saved ? task.resumeAsync() : task.downloadAsync()
  run.then(
    (file) => finish(model, file, task),
    (e: unknown) => fail(model, e)
  )
  return plan
}

export async function pause(model: MobileModel): Promise<void> {
  await tasks.get(model.id)?.pauseAsync()
}

export async function remove(model: MobileModel): Promise<void> {
  tasks.get(model.id)?.cancel()
  tasks.delete(model.id)
  const f = modelFile(model)
  if (f.exists) f.delete()
  const pending = readPending()
  delete pending[model.id]
  await writePending(pending)
  setDownload(model.id, null)
  useLocalModels.setState((s) => ({ installed: { ...s.installed, [model.id]: false } }))
}
