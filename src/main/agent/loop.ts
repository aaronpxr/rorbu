import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { AgentMessage, AgentRun, AgentStep, LogEntry, LogKind, PendingEdit, StagedEdit } from '@shared/types'
import { settings } from '../store/settings'
import { MAX_PLAN_STEPS } from '@shared/defaults'
import { engine } from '../engine/manager'
import type { OaiMessage, OaiToolCall } from '@core/engine/openaiClient'
import { applyEdit, isSensitiveEdit, runTool, toolSchemasFor, type ToolContext, type ToolMode } from './tools'
import { applyHunks } from '@core/agent/diff'
import { preflight } from './preflight'
import {
  asToolCall,
  describeToolsAsText,
  isToolFormatError,
  planSchema,
  stripToolNoise,
  textToolSchema,
  triageSchema
} from './toolFormat'
import { tightenSchema } from '@core/engine/structured'
import { projectInfo, readProjectContext, treeOutline, fileTree } from './project'
import {
  agentPromptBudget,
  agentReplyTokens,
  clipToolOutput,
  estimateTokens,
  messageTokens,
  toolOutputTokens,
  trimTranscript
} from '@core/engine/context'
import { HEADER_SHARE, projectHeader } from './header'
import { ShadowWorkspace } from './workspace'
import { paths } from '../paths'
import { runHistory } from './history'
import { projectIndex } from '../rag/index'
import { keepAwake } from '../power'

const SYSTEM_PROMPT = `You are Rorbu's coding agent. You work inside one project directory on the user's own machine, in one continuous conversation.

Some of what the user says is a question — about the project, about what you just did, about anything at all. Answer it. Some of it is work — a change to make, a command to run. Do that instead. You decide which, one message at a time.

How you work:
- Look before you edit. Read the files you are about to change.
- Make the smallest change that does the job, in the style of the surrounding code.
- After changing code, verify it — but only when there is something to verify and the project has a way to do it. Not every change needs the test suite behind it.
- Call step_complete when the current step is genuinely done, with one line saying what changed.
- If a step turns out to be unnecessary, call step_complete and say so.
- When a command fails, read its output. The error is the information. Do not run the same command again and hope.

Rules:
- Never invent file contents. Read a file before editing it.
- edit_file needs old_string to match the file exactly, including indentation.
- Do not commit, push, or change git history unless the task explicitly asks.
- Keep your prose short. The user watches a live log, not an essay.`

/**
 * The triage pass: one call, two fields, and the whole difference between an
 * assistant and a machine that only knows how to execute.
 *
 * The step budget is the other half of it. The planner this replaced asked for
 * "3 to 8 concrete steps" with a hard floor of three and a mandatory
 * verification step at the end — so "rename this variable" came back as find,
 * rename, typecheck, and each of those was allowed a dozen tool calls. The
 * ceiling below is a ceiling; nothing here asks for more steps than the work has.
 */
const TRIAGE_PROMPT = `You are Rorbu's coding agent, deciding what to do with what the user just said.

Reply with JSON only: {"action": "answer" | "act", "steps": [...]}.

"answer" — they asked a question, wanted an explanation, or were talking to you. Nothing on disk has to change. Leave "steps" empty; you will get a turn to look at the project and reply.

"act" — they asked for something that changes files or runs commands. Put the plan in "steps".

The plan is as short as the work honestly is:
- A one-line change is one step. Two files is usually two.
- Never add a step for reading, looking around or "understanding the codebase". You can do all of that inside a step.
- Add a verification step only when you changed code and this project has a real way to check it.
- Most requests need one or two steps. Do not pad.`

/**
 * Replanning.
 *
 * The model always saw a failed command — the tool result carries the exit code
 * and the output — but only ever at the scale of the step it was in. A plan
 * written before the failure carried on regardless, which is how a run spends
 * four more steps building on something that never compiled.
 */
const REVISE_PROMPT = `A step of your plan just failed. You are rewriting what is left of the plan around the failure.

Reply with JSON only: {"steps": [...]}, listing the steps that should replace everything still outstanding — the repair first, then whatever of the original plan still makes sense.

Keep it short, and reply with an empty list if the remaining plan is still right as it stands. Do not repeat a command that has already failed twice.`

/** Per turn. Two revisions is a plan that reacted; a third is a loop. */
const MAX_REVISIONS = 2

/** How long an answer turn may spend looking before it has to talk. */
const ANSWER_TOOL_BUDGET = 6

/** The project outline goes stale as the agent works; a minute is plenty. */
const CONTEXT_TTL_MS = 60_000

/**
 * What the conversation itself needs at the least, past the system prompt and
 * the project header — a task, a read and a reply. Below this a run cannot get
 * anywhere, and saying so beats a "context size exceeded" from the runtime
 * halfway through the first step.
 */
const MIN_CONVERSATION_TOKENS = 1500

/** The window the next request goes out with, as far as Rorbu can know it. */
function contextWindow(): number {
  return engine.state.contextLength || settings.get().inference.contextLength || 8192
}

/** What every request carries besides the transcript: the tool schemas. */
function toolTokens(hasIndex: boolean, mode: ToolMode, textMode: boolean): number {
  // In text mode the protocol lives in the system prompt and is counted there.
  return textMode ? 0 : estimateTokens(JSON.stringify(toolSchemasFor(hasIndex, mode)))
}

function windowTooSmall(window: number, needed: number): Error {
  return new Error(
    `The model's context window (${window} tokens) is too small for the coding agent — the instructions, the project ` +
      `summary and room for a reply need about ${needed}. Raise the context length in the model picker to 8192 or more, ` +
      'or use a model that supports a longer context.'
  )
}

interface SendInput {
  text: string
  projectPath: string
  modelId?: string | null
}

/** What triage came back with. */
interface Decision {
  action: 'answer' | 'act'
  steps: string[]
}

/**
 * What the project looks like to the agent, computed once and reused.
 *
 * The tree walk, the project docs and the toolchain preflight used to run on
 * every task. In a conversation that is every message, and the preflight alone
 * spawns a `which` per candidate command — paid again to answer "what does this
 * folder do".
 */
interface SessionContext {
  projectPath: string
  outline: string
  docs: string
  environment: string
  builtAt: number
}

/** Drops the file bodies before an edit crosses the IPC boundary. */
function toStaged(edits: PendingEdit[]): StagedEdit[] {
  return edits.map(({ oldText: _old, newText: _new, ...rest }) => rest)
}

function nowStep(title: string, turn: number): AgentStep {
  return { id: randomUUID(), title, status: 'queued', turn }
}

/** What the model hears when its reply ran into the token limit. */
const CUT_OFF_NOTE =
  'Your reply hit the token limit and was cut off, so the tool call in it was incomplete. ' +
  'Write large files in parts: create the file with write_file holding the first part, then add the rest with edit_file.'

/** Arguments that arrived whole: valid JSON as sent, without any repair. */
function isCompleteJson(raw: string): boolean {
  if (!raw?.trim()) return true
  try {
    JSON.parse(raw)
    return true
  } catch {
    return false
  }
}

function safeArgs(raw: string): Record<string, unknown> {
  if (!raw?.trim()) return {}
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    // Models sometimes emit trailing commas or single quotes; try one repair pass.
    try {
      return JSON.parse(raw.replace(/,\s*([}\]])/g, '$1').replace(/'/g, '"')) as Record<string, unknown>
    } catch {
      return {}
    }
  }
}

/**
 * The fallback when triage itself fails.
 *
 * Guessing wrong towards "answer" costs a sentence; guessing wrong towards
 * "act" costs an edit nobody asked for, so anything that reads like a question
 * gets answered.
 */
function looksLikeQuestion(text: string): boolean {
  const t = text.trim().toLowerCase()
  if (t.endsWith('?')) return true
  return /^(what|where|which|why|how|who|when|is|are|does|do|did|can|could|should|explain|tell me|show me|was|wo|welche|warum|wie|wer|wann|ist|sind|kann|erklär)\b/.test(
    t
  )
}

export class AgentRunner extends EventEmitter {
  private run: AgentRun | null = null
  private controller: AbortController | null = null
  /**
   * Models whose native tool-call format the runtime has rejected. Keyed by
   * model, not by run: it is a property of the weights and their template, so
   * there is no point rediscovering it on every task.
   */
  private textToolModels = new Set<string>()
  private overlay = new Map<string, string>()
  /**
   * The live edit list. The tools push into this array and the run publishes a
   * copy of it, so accepting or rejecting has to happen here — keeping a second
   * list on the run meant a rejected edit came back on the next publish.
   */
  private edits: PendingEdit[] = []
  /**
   * The live transcript. It spans the whole session rather than one task, which
   * is what lets a follow-up — a question, a correction, another job — land in
   * the context of everything that came before it.
   */
  private transcript: OaiMessage[] = []
  /**
   * What the user said while a turn was running. It goes into the transcript at
   * the next point where that is safe — never between a tool call and its
   * result, which is where pushing it straight in used to land it.
   */
  private queued: string[] = []
  private session: SessionContext | null = null
  /** Which toolchains this project needs and which of them exist, per project. */
  private toolchain: { projectPath: string; summary: string } | null = null
  /** The scratch copy commands run in while edits wait for review; one per session. */
  private workspace: ShadowWorkspace | null = null
  private pauseGate: Promise<void> | null = null
  private releasePause: (() => void) | null = null
  private approvalResolver: ((ok: boolean) => void) | null = null

  get state(): AgentRun | null {
    return this.run
  }

  private publish(patch: Partial<AgentRun>): AgentRun | null {
    if (!this.run) return null
    const before = this.run.status
    this.run = { ...this.run, ...patch }
    this.holdAwake(this.run.status === 'running' || this.run.status === 'planning')
    this.emit('changed', this.run)
    // Recorded once, on the way into a terminal state. The agent publishes on
    // every log line, and writing the whole run each time would make a long run
    // slower the longer it ran. A session that ends several turns is saved under
    // the same id each time, so the file is the session, not the turn.
    const terminal = this.run.status === 'done' || this.run.status === 'error' || this.run.status === 'cancelled'
    if (terminal && before !== this.run.status) runHistory.save(this.run)
    return this.run
  }

  private releaseAwake: (() => void) | null = null

  /**
   * Keeps the machine up while the agent works, and only then: a run left
   * waiting for an approval or paused overnight must not hold a laptop awake
   * on battery until someone comes back to it.
   */
  private holdAwake(working: boolean): void {
    if (working && !this.releaseAwake) this.releaseAwake = keepAwake('running an agent task')
    else if (!working && this.releaseAwake) {
      this.releaseAwake()
      this.releaseAwake = null
    }
  }

  /** Appends a spoken turn to the run and publishes it. */
  private say(message: Omit<AgentMessage, 'id' | 'ts'>): AgentMessage | null {
    if (!this.run) return null
    const entry: AgentMessage = { id: randomUUID(), ts: Date.now(), ...message }
    this.publish({ messages: [...this.run.messages, entry].slice(-200) })
    return entry
  }

  private log(kind: LogKind, text: string, detail?: string, level: LogEntry['level'] = 'normal'): void {
    if (!this.run) return
    const entry: LogEntry = { id: randomUUID(), ts: Date.now(), kind, text, detail, level }
    const log = [...this.run.log, entry].slice(-500)
    this.publish({ log })
  }

  /**
   * Every await in a turn passes through here. Starting a new session replaces
   * `this.run` and every turn gets its own `AbortController`, so work that is
   * still unwinding has to notice it is no longer the work in flight —
   * otherwise it carries on and writes its steps and its failure into whatever
   * replaced it.
   */
  private async gate(runId: string): Promise<void> {
    if (this.pauseGate) await this.pauseGate
    if (this.run?.id !== runId) throw new Error('cancelled')
    if (this.controller?.signal.aborted) throw new Error('cancelled')
  }

  /** Publishes only while `runId` is still the run in flight. */
  private publishFor(runId: string, patch: Partial<AgentRun>): void {
    if (this.run?.id !== runId) return
    this.publish(patch)
  }

  private busy(): boolean {
    const status = this.run?.status
    return status === 'running' || status === 'planning' || status === 'waiting' || status === 'paused'
  }

  /* -------------------------------------------------------------- control */

  pause(): void {
    if (!this.run || this.run.status !== 'running') return
    this.pauseGate = new Promise<void>((resolve) => {
      this.releasePause = resolve
    })
    this.publish({ status: 'paused' })
    this.log('info', 'paused by you')
  }

  resume(): void {
    if (!this.run || this.run.status !== 'paused') return
    this.releasePause?.()
    this.pauseGate = null
    this.releasePause = null
    this.publish({ status: 'running' })
    this.log('info', 'resumed')
  }

  /**
   * Stops the turn in flight. The session survives it — the transcript, the
   * staged edits and everything said so far are still there, and the next
   * message picks up from where this one was interrupted.
   */
  cancel(): void {
    this.releasePause?.()
    this.pauseGate = null
    this.approvalResolver?.(false)
    this.approvalResolver = null
    this.controller?.abort()
    if (this.run && this.busy()) {
      this.publish({ status: 'cancelled', endedAt: Date.now(), steps: this.settleSteps('skipped'), approval: undefined })
      this.log('info', 'cancelled')
    }
  }

  answerApproval(approved: boolean): void {
    this.approvalResolver?.(approved)
    this.approvalResolver = null
    this.publish({ approval: undefined, status: this.run?.status === 'waiting' ? 'running' : this.run?.status })
  }

  /* ---------------------------------------------------------------- edits */

  /**
   * Applies a staged edit, optionally only some of its hunks.
   *
   * `hunkIndexes` undefined means the whole file, which is what it always did.
   * A subset is replayed onto the original text, so a file with one good change
   * and one bad one is no longer all-or-nothing.
   */
  acceptEdit(editId: string, hunkIndexes?: number[]): void {
    if (!this.run) return
    const edit = this.edits.find((e) => e.id === editId)
    if (!edit || edit.applied) return

    const partial = hunkIndexes !== undefined && hunkIndexes.length < edit.hunks.length
    if (partial && hunkIndexes.length === 0) {
      this.rejectEdit(editId)
      return
    }

    const text = partial ? applyHunks(edit.oldText, edit.hunks, new Set(hunkIndexes)) : edit.newText
    try {
      applyEdit({ ...edit, newText: text })
    } catch (err) {
      // The file moved under us — say so rather than overwriting silently.
      this.log('error', (err as Error).message, undefined, 'error')
      return
    }
    // The disk holds what landed now, so later steps read the disk. Setting
    // the overlay to it kept that text for the rest of the session, and an
    // edit the user then made in their editor was invisible to the agent
    // (checkup L2).
    this.overlay.delete(edit.absPath)
    edit.applied = true
    this.indexMayHaveMoved(this.run.projectPath)
    this.log(
      'write',
      `applied ${edit.path}`,
      partial ? `${hunkIndexes.length} of ${edit.hunks.length} hunks` : `+${edit.added} −${edit.removed}`
    )
    this.publish({ pendingEdits: toStaged(this.edits) })
  }

  /**
   * The project's files changed on disk — an accepted edit, a direct write, a
   * command. The index takes a fresh look, so its `stale` count and the hint
   * in the search panel are right at once rather than up to `RECHECK_MS`
   * later. Nothing happens for a project without an index.
   */
  private indexMayHaveMoved(projectPath: string): void {
    if (!projectIndex.status(projectPath).exists) return
    void projectIndex.refreshStatus(projectPath).catch(() => undefined)
  }

  private pendingCount(): number {
    return this.edits.filter((e) => !e.applied).length
  }

  /**
   * Accepts every staged edit except those to a secrets file or into `.git`.
   *
   * "Secrets and .git always ask" held only when edits were applied directly.
   * In review mode such an edit was staged like any other, and Accept all
   * wrote it along with the rest — a `.git/hooks/pre-commit` two clicks from
   * running on the next commit (checkup M3). Those wait for their own Accept.
   */
  acceptAll(): void {
    if (!this.run) return
    const held: string[] = []
    for (const edit of [...this.edits]) {
      if (edit.applied) continue
      // Asked again rather than trusting the flag alone: a symlink can have
      // appeared since the edit was staged.
      if (edit.sensitive || isSensitiveEdit(this.run.projectPath, edit.absPath)) {
        held.push(edit.path)
        continue
      }
      this.acceptEdit(edit.id)
    }
    if (held.length) {
      this.log(
        'info',
        `${held.length} edit${held.length === 1 ? '' : 's'} left for you to accept one by one`,
        `Accept all skips secrets files and git internals: ${held.join(', ')}`,
        'warn'
      )
    }
  }

  rejectEdit(editId: string): void {
    if (!this.run) return
    const index = this.edits.findIndex((e) => e.id === editId)
    if (index === -1) return
    const [edit] = this.edits.splice(index, 1)
    // Later steps read the file as it is on disk — not the text it had when
    // the edit was made, which the user may have changed since (checkup L2).
    this.overlay.delete(edit.absPath)
    this.log('info', `rejected ${edit.path}`)
    this.publish({ pendingEdits: toStaged(this.edits) })
  }

  /* ----------------------------------------------------------------- run */

  /**
   * A turn that stops mid-step leaves that step spinning forever, which reads as
   * a frozen app. Settle whatever was in flight.
   */
  private settleSteps(outcome: 'error' | 'skipped', reason?: string): AgentStep[] {
    if (!this.run) return []
    return this.run.steps.map((step) =>
      step.status === 'running'
        ? {
            ...step,
            status: outcome,
            error: outcome === 'error' ? reason : undefined,
            endedAt: Date.now(),
            durationMs: step.startedAt ? Date.now() - step.startedAt : undefined
          }
        : step.status === 'queued'
          ? { ...step, status: 'skipped' as const }
          : step
    )
  }

  /**
   * Drops the session so the Code view goes back to an empty composer.
   * Refuses while work is in flight — cancel first.
   */
  clear(): { cleared: boolean; discardedEdits: number } {
    if (!this.run) return { cleared: true, discardedEdits: 0 }
    if (this.busy()) return { cleared: false, discardedEdits: 0 }

    const discardedEdits = this.edits.filter((e) => !e.applied).length
    this.run = null
    this.dropWorkspace()
    this.overlay = new Map()
    this.edits = []
    this.transcript = []
    this.queued = []
    this.session = null
    this.emit('changed', null)
    return { cleared: true, discardedEdits }
  }

  /* ---------------------------------------------------------------- send */

  /**
   * One way in, for everything the user types.
   *
   * There used to be two: `start`, which planned and executed, and `ask`, which
   * only talked. That put the choice on the user, in the shape of two text
   * fields, before they had any way of knowing which one their sentence was —
   * and it meant "why is this failing?" either got a plan or got an answer
   * depending on which box the caret happened to be in. The model is the thing
   * that can tell those apart, so it decides.
   */
  async send(input: SendInput): Promise<AgentRun> {
    const text = input.text.trim()
    if (!text) throw new Error('Nothing to send')

    // A different project is a different session; the transcript and the staged
    // edits are about a tree this is no longer working in.
    if (!this.run || this.run.projectPath !== input.projectPath) {
      await this.beginSession(input, text)
    } else if (input.modelId && input.modelId !== this.run.modelId) {
      this.publish({ modelId: input.modelId })
    }

    this.say({ role: 'user', content: text })

    if (this.busy()) {
      // Mid-turn: the next think() picks it up, which beats interrupting a tool
      // call half way through. Say so, rather than leaving it looking ignored.
      this.queued.push(text)
      this.say({ role: 'assistant', content: 'Noted — I will pick that up on my next turn.', pending: true })
      return this.run!
    }

    // Anything left over from a turn that ended early is heard first.
    this.flushQueued(this.transcript)
    this.transcript.push({ role: 'user', content: text })

    void this.runTurns(text, this.run!.id)
    return this.run!
  }

  /**
   * A turn, and then one more for anything the user said too late to be heard
   * in it — a message typed during the last step used to sit in the transcript
   * unanswered until the next one.
   */
  private async runTurns(text: string, runId: string): Promise<void> {
    try {
      await this.turn(text, runId)
      while (this.queued.length && this.run?.id === runId && !this.busy()) {
        const next = this.queued.splice(0).join('\n\n')
        this.transcript.push({ role: 'user', content: next })
        await this.turn(next, runId)
      }
    } catch (error) {
      const err = error as Error
      if (this.run?.id !== runId) return
      if (err.message === 'cancelled' || err.name === 'AbortError') return
      this.log('error', err.message, undefined, 'error')
      this.publish({
        status: 'error',
        error: err.message,
        endedAt: Date.now(),
        steps: this.settleSteps('error', err.message)
      })
    }
  }

  /** Hands what the user said mid-turn to the model, between exchanges. */
  private flushQueued(transcript: OaiMessage[]): void {
    for (const text of this.queued.splice(0)) {
      transcript.push({
        role: 'user',
        content: `The user just said this while you were working. Take it into account, and answer it in passing if it is a question.\n\n${text}`
      })
    }
  }

  private async beginSession(input: SendInput, text: string): Promise<void> {
    this.cancel()
    this.dropWorkspace()
    this.overlay = new Map()
    this.edits = []
    this.transcript = []
    this.queued = []
    this.session = null

    const info = await projectInfo(input.projectPath)
    this.run = {
      id: randomUUID(),
      task: text,
      projectPath: input.projectPath,
      modelId: input.modelId ?? settings.get().lastModelId,
      status: 'idle',
      steps: [],
      currentStepIndex: -1,
      progress: 0,
      startedAt: Date.now(),
      log: [],
      pendingEdits: [],
      messages: [],
      turn: 0,
      turns: [],
      contextUsed: 0,
      contextTotal: settings.get().inference.contextLength,
      tokensPerSec: 0
    }
    this.emit('changed', this.run)
    this.log('info', `project: ${info.name}${info.branch ? ` (${info.branch})` : ''}`)

    const context = await this.sessionContext(input.projectPath)
    this.transcript = [
      { role: 'system', content: SYSTEM_PROMPT },
      {
        role: 'user',
        content: projectHeader(
          { projectPath: input.projectPath, outline: context.outline, docs: context.docs, environment: context.environment },
          this.headerBudget()
        )
      }
    ]
  }

  /**
   * The prompt room for one request: the window, less the reply, the tool
   * schemas and a reserve. Worst case for the tools — act mode, with the index
   * — when the caller does not know which this request will carry.
   */
  private promptBudget(hasIndex = true, mode: ToolMode = 'act', textMode = false): number {
    const window = contextWindow()
    return agentPromptBudget({
      contextLength: window,
      maxTokens: agentReplyTokens(window),
      toolTokens: toolTokens(hasIndex, mode, textMode)
    })
  }

  /** At most `HEADER_SHARE` of the window, and never so much that no room is left to work in. */
  private headerBudget(): number {
    const window = contextWindow()
    const room = this.promptBudget() - estimateTokens(SYSTEM_PROMPT) - MIN_CONVERSATION_TOKENS
    return Math.max(200, Math.min(Math.floor(window * HEADER_SHARE), room))
  }

  /**
   * Refuses up front when the window cannot hold a working session — the
   * system prompt, the header and a minimum of conversation.
   */
  private assertWindowFits(): void {
    const fixed = this.transcript.slice(0, 2).reduce((n, m) => n + messageTokens(m), 0)
    if (fixed + MIN_CONVERSATION_TOKENS > this.promptBudget()) {
      const window = contextWindow()
      throw windowTooSmall(window, window - this.promptBudget() + fixed + MIN_CONVERSATION_TOKENS)
    }
  }

  /**
   * The project as the agent sees it, rebuilt when it has had time to go stale.
   *
   * The preflight inside it spawns a process per candidate command, so it is
   * deliberately part of what gets cached: which toolchains are installed is not
   * something that changes between two sentences.
   */
  private async sessionContext(projectPath: string): Promise<SessionContext> {
    const fresh =
      this.session &&
      this.session.projectPath === projectPath &&
      Date.now() - this.session.builtAt < CONTEXT_TTL_MS
    if (fresh) return this.session!

    const tree = await fileTree(projectPath, 3)

    if (this.toolchain?.projectPath !== projectPath) {
      const env = await preflight(projectPath)
      for (const tool of env.missing) {
        this.log(
          'info',
          `${tool.command} is not installed`,
          `${tool.because}, but the command does not exist on this machine.`,
          'warn'
        )
      }
      this.toolchain = { projectPath, summary: env.summary }
    }

    const indexed = settings.get().retrieval.agentSearch && projectIndex.status(projectPath).exists
    const environment = [
      this.toolchain.summary,
      indexed
        ? 'This project has a search index: search_project finds code by description, which beats guessing at identifiers on an unfamiliar tree.'
        : ''
    ]
      .filter(Boolean)
      .join('\n')

    this.session = {
      projectPath,
      outline: treeOutline(tree),
      docs: readProjectContext(projectPath),
      environment,
      builtAt: Date.now()
    }
    return this.session
  }

  private toolContext(runId: string, projectPath: string): ToolContext {
    const controller = this.controller!
    return {
      projectRoot: projectPath,
      // Read live rather than captured at the top of the turn: tightening a
      // permission while the agent is working should take effect on the very
      // next tool call, not on the next task.
      get perms() {
        return settings.get().agent
      },
      overlay: this.overlay,
      pendingEdits: this.edits,
      log: (kind, text, detail, level) => {
        if (this.run?.id !== runId) return
        this.log(kind as LogKind, text, detail, level)
      },
      requestApproval: (kind, summary, detail) => this.askApproval(kind, summary, detail),
      // Retrieval is injected rather than imported, so `tools.ts` stays a
      // filesystem module and the index stays testable on its own.
      search: (query, limit) =>
        settings.get().retrieval.agentSearch
          ? projectIndex.search(projectPath, query, limit)
          : Promise.resolve([]),
      searchStatus: () => {
        const status = projectIndex.status(projectPath)
        return { exists: settings.get().retrieval.agentSearch && status.exists, changedFiles: status.changedFiles }
      },
      signal: controller.signal,
      workspace: () => this.workspaceFor(projectPath)
    }
  }

  /** Made on the first command that needs it, so a session that never stages an edit never copies anything. */
  private workspaceFor(projectPath: string): ShadowWorkspace {
    if (this.workspace?.projectRoot !== projectPath) {
      this.dropWorkspace()
      this.workspace = new ShadowWorkspace(projectPath, join(paths.userData, 'workspaces'))
    }
    return this.workspace
  }

  private dropWorkspace(): void {
    try {
      this.workspace?.dispose()
    } catch (err) {
      console.error('[agent] could not remove the scratch copy', (err as Error).message)
    }
    this.workspace = null
  }

  /** One message, from triage to whatever it turned out to be. */
  private async turn(text: string, runId: string): Promise<void> {
    // A turn of its own, so cancelling one does not poison the session.
    this.controller = new AbortController()

    const projectPath = this.run!.projectPath
    const context = await this.sessionContext(projectPath)
    const ctx = this.toolContext(runId, projectPath)
    this.assertWindowFits()

    this.publishFor(runId, { status: 'planning', progress: 0, error: undefined, approval: undefined, endedAt: undefined })
    const decision = await this.triage(text, context)
    await this.gate(runId)

    if (decision.action === 'answer') {
      await this.answerTurn(runId, ctx)
      return
    }
    await this.actTurn(runId, ctx, text, decision.steps)
  }

  /**
   * Answer or act — one cheap, grammar-constrained call.
   *
   * It runs before every turn, which is a round trip a question did not use to
   * pay for. It buys the thing this whole view was missing: the user types one
   * sentence and does not have to know, in advance, whether it was a job.
   */
  private async triage(text: string, context: SessionContext): Promise<Decision> {
    const maxSteps = Math.max(1, Math.min(settings.get().agent.maxSteps, MAX_PLAN_STEPS))
    this.log('think', 'reading what you asked for')
    try {
      const res = await engine.completeOnce({
        modelId: this.run?.modelId,
        messages: [
          { role: 'system', content: TRIAGE_PROMPT },
          {
            role: 'user',
            content: [
              `The user said: ${text}`,
              '',
              `Project tree:\n${context.outline.slice(0, 4000)}`,
              context.environment ? `\nEnvironment:\n${context.environment}` : '',
              `\nAt most ${maxSteps} steps, and fewer is better.`
            ].join('\n')
          }
        ],
        temperature: 0.1,
        maxTokens: 400,
        thinking: false,
        responseFormat: engine.supportsStructuredOutput()
          ? { name: 'rorbu_triage', schema: tightenSchema(triageSchema(maxSteps)) }
          : undefined,
        signal: this.controller?.signal
      })

      const match = /\{[\s\S]*\}/.exec(res.content)
      const parsed = match ? (JSON.parse(match[0]) as { action?: unknown; steps?: unknown }) : null
      const steps = Array.isArray(parsed?.steps)
        ? (parsed!.steps as unknown[]).map((s) => String(s).trim()).filter(Boolean).slice(0, maxSteps)
        : []
      const action = parsed?.action === 'answer' ? 'answer' : parsed?.action === 'act' ? 'act' : null

      if (action === 'answer') return { action: 'answer', steps: [] }
      // A model that asked to act without naming a step still meant to act; the
      // instruction itself is the step.
      if (action === 'act') return { action: 'act', steps: steps.length ? steps : [text] }
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw new Error('cancelled', { cause: err })
      this.log('error', `triage failed: ${(err as Error).message}`, undefined, 'warn')
    }

    return looksLikeQuestion(text) ? { action: 'answer', steps: [] } : { action: 'act', steps: [text] }
  }

  /**
   * A question, answered with the project in front of it.
   *
   * The read-only tool set is the point: the old `ask` had no tools at all, so
   * "where is the rate limiting done" was answered from a 400-line tree outline
   * and whatever the transcript happened to hold.
   */
  private async answerTurn(runId: string, ctx: ToolContext): Promise<void> {
    const turn = this.run!.turn + 1
    this.publishFor(runId, { status: 'running', turn, turns: [...this.run!.turns, ''] })

    const result = await this.runStep(runId, this.transcript, ctx, ANSWER_TOOL_BUDGET, 'answer')
    await this.gate(runId)

    // The loop says everything the model wrote as it went, so there is normally
    // nothing left to add here. An answer that never arrived — a model that spent
    // its whole budget looking — is the case worth catching.
    if (!result.spoke) {
      const res = await engine.completeOnce({
        modelId: this.run?.modelId,
        messages: [
          ...this.transcript,
          {
            role: 'user',
            content: 'Answer now, in prose, with what you have. No tool calls.'
          }
        ],
        temperature: 0.3,
        maxTokens: 900,
        signal: this.controller?.signal
      })
      const answer = stripToolNoise(res.content) || res.content.trim() || 'I could not work that out.'
      this.transcript.push({ role: 'assistant', content: answer })
      this.say({ role: 'assistant', content: answer, reasoning: res.reasoning.trim() || undefined })
    }

    this.publishFor(runId, {
      status: 'done',
      progress: 100,
      endedAt: Date.now(),
      contextUsed: engine.state.contextUsed,
      contextTotal: engine.state.contextLength || this.run!.contextTotal,
      tokensPerSec: engine.state.tokensPerSec
    })
  }

  /** Work: a plan, the steps, and a plan that reacts when one of them fails. */
  private async actTurn(runId: string, ctx: ToolContext, task: string, planned: string[]): Promise<void> {
    const turn = this.run!.turn + 1
    // Everything earlier turns did stays on screen; this turn appends to it.
    const priorSteps = this.run!.steps
    let steps = planned.map((title) => nowStep(title, turn))

    this.publishFor(runId, {
      turn,
      turns: [...this.run!.turns, task],
      status: 'running',
      steps: [...priorSteps, ...steps],
      currentStepIndex: priorSteps.length,
      progress: 0
    })

    // One step needs no announcement — saying "here is my plan, in 1 step" for
    // "fix the typo" is exactly the ceremony this was meant to lose.
    if (steps.length > 1) {
      this.say({
        role: 'assistant',
        content: [`Plan, in ${steps.length} steps:`, '', ...steps.map((step, i) => `${i + 1}. ${step.title}`)].join('\n')
      })
    }
    steps.forEach((s) => this.log('info', `plan: ${s.title}`))

    let revisions = 0
    let i = 0

    while (i < steps.length) {
      await this.gate(runId)
      steps = steps.map((s, idx) => (idx === i ? { ...s, status: 'running' as const, startedAt: Date.now() } : s))
      this.publishFor(runId, {
        currentStepIndex: priorSteps.length + i,
        steps: [...priorSteps, ...steps],
        progress: Math.round((i / steps.length) * 100)
      })

      this.transcript.push({
        role: 'user',
        content:
          steps.length > 1
            ? `Now do step ${i + 1} of ${steps.length}: ${steps[i].title}\nCall step_complete when it is done.`
            : `Now do this: ${steps[i].title}\nCall step_complete when it is done.`
      })

      const result = await this.runStep(runId, this.transcript, ctx, ctx.perms.maxToolCallsPerStep, 'act')
      await this.gate(runId)

      steps = steps.map((s, idx) =>
        idx === i
          ? {
              ...s,
              status: result.error ? ('error' as const) : ('done' as const),
              detail: result.summary,
              error: result.error,
              files: result.files,
              editIds: result.editIds,
              endedAt: Date.now(),
              durationMs: Date.now() - (s.startedAt ?? Date.now())
            }
          : s
      )
      this.publishFor(runId, {
        steps: [...priorSteps, ...steps],
        pendingEdits: toStaged(this.edits),
        progress: Math.round(((i + 1) / steps.length) * 100),
        tokensPerSec: engine.state.tokensPerSec,
        contextUsed: engine.state.contextUsed,
        contextTotal: engine.state.contextLength || this.run!.contextTotal
      })

      const failure = result.error ?? result.commandFailure
      if (failure) {
        this.log('error', `step ${i + 1} failed: ${failure.slice(0, 200)}`, failure, 'error')

        // The last step is usually the verification one, so it is exactly the
        // step whose failure is worth a new plan; revised steps are appended
        // after it rather than replacing anything.
        if (revisions < MAX_REVISIONS) {
          const revised = await this.revise(task, steps, i, failure)
          await this.gate(runId)
          if (revised.length) {
            revisions++
            // Everything still outstanding is replaced; what already ran stays
            // on the record, failure included.
            steps = [...steps.slice(0, i + 1), ...revised.map((title) => nowStep(title, turn))]
            this.publishFor(runId, { steps: [...priorSteps, ...steps] })
            this.log('info', `replanned after the failure (${revised.length} steps)`)
            this.say({
              role: 'assistant',
              content: [
                'That did not work. Revised plan from here:',
                '',
                ...revised.map((title, n) => `${i + 2 + n}. ${title}`)
              ].join('\n')
            })
            this.transcript.push({
              role: 'user',
              content: `The plan has been revised around that failure. What is left:\n${revised.map((t, n) => `${n + 1}. ${t}`).join('\n')}`
            })
          }
        } else {
          this.log('info', 'not replanning again — two revisions is the limit for one message', undefined, 'warn')
        }
      }

      i++
    }

    // From what the steps did, not from the edits created during them: a
    // change to a file that already had an edit waiting is folded into that
    // edit, so a turn that only extended one said it had changed nothing
    // (checkup A12).
    const changed = new Map<string, { added: number; removed: number }>()
    for (const file of steps.flatMap((s) => s.files ?? [])) {
      const prev = changed.get(file.path)
      changed.set(file.path, {
        added: (prev?.added ?? 0) + file.added,
        removed: (prev?.removed ?? 0) + file.removed
      })
    }
    const failed = steps.filter((s) => s.status === 'error')
    this.say({
      role: 'assistant',
      content: [
        changed.size
          ? `Done. I changed ${changed.size} file${changed.size === 1 ? '' : 's'}:`
          : 'Done — I did not need to change any files.',
        ...[...changed.entries()].map(([path, n]) => `- \`${path}\` (+${n.added} −${n.removed})`),
        failed.length
          ? `\n${failed.length} step${failed.length === 1 ? '' : 's'} failed: ${failed.map((s) => s.title).join('; ')}`
          : '',
        this.pendingCount()
          ? `\n${this.pendingCount()} edit${this.pendingCount() === 1 ? '' : 's'} are staged and waiting for you to accept or reject.`
          : ''
      ]
        .filter(Boolean)
        .join('\n')
    })

    this.publishFor(runId, {
      status: 'done',
      progress: 100,
      endedAt: Date.now(),
      currentStepIndex: priorSteps.length + steps.length
    })
    this.log('info', `finished in ${Math.round((Date.now() - (this.run!.startedAt ?? Date.now())) / 1000)}s`)
  }

  /**
   * The remaining plan, rewritten around a failure.
   *
   * An empty list is a real answer — it means the rest of the plan is still
   * right — so this returns one rather than inventing busywork.
   */
  private async revise(task: string, steps: AgentStep[], index: number, failure: string): Promise<string[]> {
    const maxSteps = Math.max(1, Math.min(settings.get().agent.maxSteps, MAX_PLAN_STEPS))
    try {
      const res = await engine.completeOnce({
        modelId: this.run?.modelId,
        messages: [
          { role: 'system', content: REVISE_PROMPT },
          {
            role: 'user',
            content: [
              `Task: ${task}`,
              '',
              'The plan:',
              ...steps.map((s, n) => `${n + 1}. ${s.title}${n === index ? '   ← this one failed' : ''}`),
              '',
              'Still outstanding:',
              ...steps.slice(index + 1).map((s, n) => `${n + 1}. ${s.title}`),
              '',
              'What went wrong:',
              failure.slice(0, 2000)
            ].join('\n')
          }
        ],
        temperature: 0.2,
        maxTokens: 500,
        thinking: false,
        responseFormat: engine.supportsStructuredOutput()
          ? { name: 'rorbu_replan', schema: tightenSchema(planSchema(maxSteps)) }
          : undefined,
        signal: this.controller?.signal
      })

      const match = /\{[\s\S]*\}/.exec(res.content)
      const parsed = match ? (JSON.parse(match[0]) as { steps?: unknown }) : null
      if (!Array.isArray(parsed?.steps)) return []
      return (parsed!.steps as unknown[]).map((s) => String(s).trim()).filter(Boolean).slice(0, maxSteps)
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw new Error('cancelled', { cause: err })
      this.log('error', `replanning failed: ${(err as Error).message}`, undefined, 'warn')
      return []
    }
  }

  /**
   * Asks the model for the next move. Falls back to a text tool protocol if the
   * runtime rejects the model's native tool-call format, so one bad template
   * does not end the turn.
   */
  private async think(transcript: OaiMessage[], ctx: ToolContext, mode: ToolMode) {
    const modelKey = this.run?.modelId ?? 'unknown'
    const textMode = this.textToolModels.has(modelKey)
    const hasIndex = ctx.searchStatus().exists
    // An answer turn ends when the model writes prose, so pinning its reply to a
    // tool-call envelope would mean it could never finish.
    const envelope =
      mode === 'act' && engine.supportsStructuredOutput()
        ? { name: 'rorbu_tool_call', schema: tightenSchema(textToolSchema(hasIndex, mode)) }
        : undefined
    if (textMode) this.useTextProtocol(transcript, hasIndex, mode)

    try {
      return await engine.completeOnce({
        modelId: this.run?.modelId,
        messages: transcript,
        tools: textMode ? undefined : toolSchemasFor(hasIndex, mode),
        temperature: 0.2,
        maxTokens: agentReplyTokens(contextWindow()),
        responseFormat: textMode ? envelope : undefined,
        signal: this.controller?.signal
      })
    } catch (err) {
      const message = (err as Error).message
      if (textMode || !isToolFormatError(message)) throw err

      this.textToolModels.add(modelKey)
      ctx.log(
        'info',
        'Falling back to text tool calls',
        `The runtime could not use this model's native tool-call format, so Rorbu is asking for plain JSON instead. Original error: ${message.slice(0, 200)}`,
        'warn'
      )
      this.useTextProtocol(transcript, hasIndex, mode)

      return await engine.completeOnce({
        modelId: this.run?.modelId,
        messages: transcript,
        temperature: 0.2,
        maxTokens: agentReplyTokens(contextWindow()),
        // In text mode the reply *is* the call, so the sampler can be held to
        // its shape rather than asked for it and repaired afterwards.
        responseFormat: envelope,
        signal: this.controller?.signal
      })
    }
  }

  private async runStep(
    runId: string,
    transcript: OaiMessage[],
    ctx: ToolContext,
    maxCalls: number,
    mode: ToolMode
  ): Promise<{
    summary: string
    error?: string
    /** The last command that exited non-zero, which is what replanning reacts to. */
    commandFailure?: string
    /** Whether the model said anything to the user — an answer turn's whole product. */
    spoke: boolean
    files?: AgentStep['files']
    editIds?: string[]
  }> {
    const files = new Map<string, { path: string; added: number; removed: number }>()
    const editIds: string[] = []
    const allowed = new Set(toolSchemasFor(ctx.searchStatus().exists, mode).map((t) => t.function.name))
    let lastText = ''
    let commandFailure: string | undefined
    let spoke = false

    for (let call = 0; call < maxCalls; call++) {
      await this.gate(runId)
      // The last exchange is complete here — every call answered — so this is
      // where a message from mid-turn can go without splitting one.
      this.flushQueued(transcript)

      // The text protocol goes into the system prompt before the sums, so the
      // prompt that is measured is the prompt that is sent.
      const hasIndex = ctx.searchStatus().exists
      const textMode = this.textToolModels.has(this.run?.modelId ?? 'unknown')
      if (textMode) this.useTextProtocol(transcript, hasIndex, mode)
      const budget = this.promptBudget(hasIndex, mode, textMode)
      const size = trimTranscript(transcript, budget)
      if (size > budget) {
        const window = contextWindow()
        throw new Error(
          `This conversation no longer fits the model's context window (${window} tokens), even with every tool ` +
            'result trimmed. Start a new session, or raise the context length in the model picker.'
        )
      }
      const res = await this.think(transcript, ctx, mode)

      let calls: OaiToolCall[] = res.toolCalls
      if (!calls.length) {
        const fallback = asToolCall(res.content)
        if (fallback) {
          calls = [
            {
              id: `text_${call}`,
              type: 'function',
              function: { name: fallback.name, arguments: JSON.stringify(fallback.args) }
            }
          ]
        }
      }

      if (res.content.trim()) lastText = res.content.trim()

      // The model's reasoning and its prose between tool calls were both thrown
      // away — only the one-line step summary survived, which is why the run
      // looked like a machine executing and never like something thinking.
      const spokenText = stripToolNoise(res.content)
      if (spokenText || res.reasoning.trim()) {
        if (this.run?.messages.some((m) => m.pending)) {
          this.publish({ messages: this.run.messages.filter((m) => !m.pending) })
        }
        if (spokenText) spoke = true
        this.say({
          role: 'assistant',
          content: spokenText,
          reasoning: res.reasoning.trim() || undefined,
          step: this.run?.currentStepIndex
        })
      }

      // Cut off at the token limit. A reply that is a tool call written as
      // text cannot have been finished, and a step that ended on it ended on
      // nothing — say so and let the model try again, smaller.
      const cutOff = res.finishReason === 'length'
      if (!calls.length && cutOff && mode === 'act') {
        transcript.push({ role: 'assistant', content: res.content })
        transcript.push({ role: 'user', content: CUT_OFF_NOTE })
        this.log('info', 'the reply hit the token limit', 'Asked the model to continue in smaller pieces.', 'warn')
        continue
      }

      if (!calls.length) {
        // No tool call and no step_complete: the prose is the answer, or the
        // step summary, depending on what this turn is.
        transcript.push({ role: 'assistant', content: res.content })
        return { summary: lastText.slice(0, 240) || 'no changes', spoke, files: [...files.values()], editIds }
      }

      transcript.push({ role: 'assistant', content: res.content, tool_calls: calls })

      for (const c of calls) {
        await this.gate(runId)
        const name = c.function.name

        // A call whose arguments were cut off at the token limit is not run.
        // Its arguments did not parse, came back as `{}`, and a write_file of
        // nothing to nowhere reported success (checkup A17).
        if (cutOff && !isCompleteJson(c.function.arguments)) {
          transcript.push({ role: 'tool', tool_call_id: c.id, content: `Not run. ${CUT_OFF_NOTE}` })
          this.log('error', `${name} was cut off at the token limit and not run`, undefined, 'warn')
          continue
        }

        // The offered schema list is not a guarantee — a model can name a tool it
        // was never shown, and on an answer turn that tool writes files.
        if (!allowed.has(name) && name !== 'step_complete') {
          transcript.push({
            role: 'tool',
            tool_call_id: c.id,
            content:
              mode === 'answer'
                ? `${name} is not available while you are answering a question. Look with the read-only tools, then reply in prose.`
                : `No tool called ${name}.`
          })
          continue
        }

        const args = safeArgs(c.function.arguments)
        // A tool that throws — `list_dir` on a file, a pattern the model got
        // wrong — is a mistake the model can correct, not the end of the run.
        // A cancel still ends it.
        let result: Awaited<ReturnType<typeof runTool>>
        try {
          result = await runTool(name, args, ctx)
        } catch (err) {
          if (ctx.signal.aborted) throw err
          result = { ok: false, output: `${name} failed: ${(err as Error).message}` }
        }

        // Written straight to disk (apply-directly mode) or by a command: the
        // index may have fallen behind. Staged edits wait for their Accept.
        if (name === 'run_command' || (result.files?.length && ctx.perms.writeFiles === 'always')) {
          this.indexMayHaveMoved(ctx.projectRoot)
        }

        // The *last* command of the step is what counts. A failure the model
        // then recovered from inside the same step is not something to replan
        // around — it already did.
        if (name === 'run_command') {
          commandFailure = result.ok
            ? undefined
            : `\`${String(args.command ?? '').slice(0, 200)}\` → ${result.output.slice(0, 1200)}`
        }

        for (const f of result.files ?? []) {
          const prev = files.get(f.path)
          files.set(f.path, {
            path: f.path,
            added: (prev?.added ?? 0) + f.added,
            removed: (prev?.removed ?? 0) + f.removed
          })
        }
        // One pending edit per file, so a second change to it names the same id.
        for (const id of result.editIds ?? []) if (!editIds.includes(id)) editIds.push(id)

        this.publishFor(runId, { pendingEdits: toStaged(this.edits) })

        // One limit for every tool, in tokens and from the window, where each
        // tool used to cut at a character count of its own.
        transcript.push({
          role: 'tool',
          tool_call_id: c.id,
          content: clipToolOutput(result.output, toolOutputTokens(this.promptBudget(hasIndex, mode, textMode)))
        })

        if (result.stepDone) {
          return {
            summary: result.stepDone.summary || lastText,
            commandFailure,
            spoke,
            files: [...files.values()],
            editIds
          }
        }
      }
    }

    return {
      summary: lastText.slice(0, 240) || 'reached the tool-call limit for this step',
      error: mode === 'act' ? 'Hit the per-step tool limit' : undefined,
      commandFailure,
      spoke,
      files: [...files.values()],
      editIds
    }
  }

  /**
   * Puts the text tool protocol into the system prompt — the first message, the
   * only place every chat template accepts a system turn.
   *
   * It used to be pushed as a second system message mid-conversation, which
   * many templates refuse outright, and only once, at the moment of the
   * fallback: a later session with the same model was never told about it. Now
   * it is rewritten on every call in text mode, for the tools this turn has.
   */
  private useTextProtocol(transcript: OaiMessage[], hasIndex: boolean, mode: ToolMode): void {
    const content = `${SYSTEM_PROMPT}\n\n${describeToolsAsText(hasIndex, mode)}`
    if (transcript[0]?.role === 'system') transcript[0] = { ...transcript[0], content }
    else transcript.unshift({ role: 'system', content })
  }

  private askApproval(kind: 'command' | 'write' | 'read', summary: string, detail: string): Promise<boolean> {
    if (!this.run) return Promise.resolve(false)
    const id = randomUUID()
    this.publish({ status: 'waiting', approval: { id, kind, summary, detail } })
    this.log('info', `waiting for you: ${summary}`)
    const signal = this.controller?.signal
    return new Promise<boolean>((resolve) => {
      // `once` only fires on abort; an approval that is answered normally would
      // otherwise leave its listener on the run's signal for good.
      let onAbort: (() => void) | null = null
      const settle = (ok: boolean): void => {
        if (onAbort && signal) signal.removeEventListener('abort', onAbort)
        onAbort = null
        resolve(ok)
      }
      this.approvalResolver = (ok) => {
        this.publish({ status: 'running', approval: undefined })
        settle(ok)
      }
      onAbort = () => settle(false)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
}

export const agent = new AgentRunner()
export type { PendingEdit }
