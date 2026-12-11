import { readdirSync, readFileSync, writeFileSync, rmSync, existsSync, renameSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { AgentRun, RunSummary } from '@shared/types'
import { paths } from '../paths'
import { assertStoreId, isStoreId } from '../store/jsonStore'

/**
 * Finished agent runs, kept the way chats and designs are.
 *
 * A run is minutes of work, a full transcript and a plan, and all of it used to
 * die when the app closed — `paths.runs` was created at startup and never
 * written to. Coming back the next morning to see what the agent actually did,
 * or to read the command it ran before you approved it, is worth a file.
 *
 * Staged edits are deliberately not part of this. They hold whole file bodies,
 * and an edit you can accept days later — against a working tree that has moved
 * on — is a footgun, not a feature. `applyEdit` would refuse it anyway.
 */

/** Whole HTML documents this is not, but a long run's log still runs to megabytes. */
const HISTORY_LIMIT = 60

function file(id: string): string {
  return join(paths.runs, `${assertStoreId(id, 'run')}.json`)
}

function toSummary(run: AgentRun): RunSummary {
  const files = new Set(run.steps.flatMap((s) => (s.files ?? []).map((f) => f.path)))
  return {
    id: run.id,
    task: run.task,
    projectPath: run.projectPath,
    projectName: run.projectPath.split(/[\\/]/).filter(Boolean).pop() ?? run.projectPath,
    status: run.status,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    steps: run.steps.length,
    filesChanged: files.size
  }
}

class RunHistory {
  /**
   * Summaries only; the full run is read on demand. Built once from the files
   * and then kept up to date in place: every save used to throw it away, so
   * the next look at the history parsed every stored run again — up to sixty
   * files of megabytes each, on the main process, after every finished turn.
   */
  private index: RunSummary[] | null = null

  list(): RunSummary[] {
    if (this.index) return this.index
    const out: RunSummary[] = []
    for (const name of readdirSync(paths.runs)) {
      if (!name.endsWith('.json')) continue
      const id = name.replace(/\.json$/, '')
      if (!isStoreId(id)) continue
      const run = this.get(id)
      if (run) out.push(toSummary(run))
    }
    this.index = out.sort((a, b) => b.startedAt - a.startedAt)
    return this.index
  }

  get(id: string): AgentRun | null {
    if (!existsSync(file(id))) return null
    try {
      const run = JSON.parse(readFileSync(file(id), 'utf8')) as AgentRun
      // An old run's staged edits are gone; make sure nothing offers them.
      return { ...run, pendingEdits: [] }
    } catch {
      return null
    }
  }

  /**
   * Records a run that has reached a terminal state.
   *
   * Called once, when the run stops — not on every publish. The agent emits a
   * state update per log line, and writing megabytes on each would make a long
   * run slower the longer it ran.
   */
  save(run: AgentRun): void {
    if (run.status !== 'done' && run.status !== 'error' && run.status !== 'cancelled') return
    const stored: AgentRun = { ...run, pendingEdits: [] }
    const tmp = `${file(run.id)}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify(stored, null, 2), 'utf8')
      renameSync(tmp, file(run.id))
    } catch (err) {
      console.error('[runs] could not record the run', (err as Error).message)
      return
    }
    if (this.index) {
      // A session is saved under one id after every turn; it replaces itself.
      this.index = [toSummary(stored), ...this.index.filter((s) => s.id !== run.id)].sort((a, b) => b.startedAt - a.startedAt)
    }
    this.prune()
  }

  remove(id: string): boolean {
    try {
      rmSync(file(id), { force: true })
      if (this.index) this.index = this.index.filter((s) => s.id !== id)
      return true
    } catch {
      return false
    }
  }

  clear(): number {
    const summaries = this.list()
    for (const summary of summaries) rmSync(file(summary.id), { force: true })
    this.index = []
    return summaries.length
  }

  /** Oldest first out of the door, by the file's own timestamp. */
  private prune(): void {
    const files = readdirSync(paths.runs)
      .filter((name) => name.endsWith('.json') && isStoreId(name.replace(/\.json$/, '')))
      .map((name) => {
        const full = join(paths.runs, name)
        try {
          return { full, at: statSync(full).mtimeMs }
        } catch {
          return { full, at: 0 }
        }
      })
      .sort((a, b) => b.at - a.at)

    const removed = new Set<string>()
    for (const stale of files.slice(HISTORY_LIMIT)) {
      try {
        rmSync(stale.full, { force: true })
        removed.add(basename(stale.full).replace(/\.json$/, ''))
      } catch {
        /* already gone */
      }
    }
    if (removed.size && this.index) this.index = this.index.filter((s) => !removed.has(s.id))
  }
}

export const runHistory = new RunHistory()
