import { EventEmitter } from 'node:events'
import type { Backend, EngineState } from '@shared/types'
import { settings } from '../store/settings'
import { models } from '../models/registry'
import { hardwareSnapshot, hardwareTick } from '../hardware'
import { LlamaServer } from './llamaServer'
import { streamChat, complete, listRemoteModels, type ChatParams, type ChatEvent } from '@core/engine/openaiClient'
import { isFormatRejection, type ResponseFormat } from '@core/engine/structured'
import { isOwnServerEndpoint } from '../server/state'
import { StatusError } from '@core/errors'

export interface ExternalProvider {
  id: string
  label: string
  endpoint: string
  kind: 'ollama' | 'openai-compatible'
  models: string[]
}

const IDLE_TICK_MS = 30_000

function emptyState(): EngineState {
  return {
    status: 'idle',
    modelId: null,
    modelName: null,
    quant: null,
    backend: null,
    contextLength: 0,
    contextUsed: 0,
    tokensPerSec: 0,
    ttftMs: 0,
    vramUsedBytes: 0,
    loadedAt: null,
    error: null,
    warning: null,
    provider: null,
    endpoint: null
  }
}

class EngineManager extends EventEmitter {
  private server = new LlamaServer()
  private _state: EngineState = emptyState()
  private loadPromise: Promise<EngineState> | null = null
  private loadingModelId: string | null = null
  /** Loads run one at a time; chaining onto this is what keeps them from overlapping. */
  private loadQueue: Promise<unknown> = Promise.resolve()
  private warmTimer: NodeJS.Timeout | null = null
  private lastUsedAt = Date.now()
  private externals: ExternalProvider[] = []
  /**
   * Generations in flight. Two conversations can stream at once, and the first
   * one to finish used to flip the state back to 'ready' while the second was
   * still producing tokens — which also let the idle timer unload underneath it.
   */
  private generating = 0

  constructor() {
    super()
    this.server.on('log', (line: string) => this.emit('log', line))
    this.server.on('loading', (phase: string) => {
      this.patch({ status: 'loading', error: `${phase}…` })
    })
    this.server.on(
      'exit',
      ({ code, stderr, deliberate }: { code: number | null; stderr: string; deliberate?: boolean }) => {
        // Swapping models stops the old process on purpose while the state
        // already says 'starting'. Reporting that as a crash replaced a
        // perfectly good load with an error the user could not clear.
        if (deliberate || this._state.status === 'stopping' || this._state.status === 'idle') {
          if (this._state.status === 'stopping' || this._state.status === 'idle') this.patch(emptyState())
          return
        }
        this.patch({
          ...emptyState(),
          status: 'error',
          error: `The model runtime stopped unexpectedly (exit ${code ?? '?'}).\n${stderr.slice(-600)}`
        })
      }
    )
    this.warmTimer = setInterval(() => this.tick(), IDLE_TICK_MS)
    this.warmTimer.unref()
  }

  get state(): EngineState {
    return this._state
  }

  private patch(patch: Partial<EngineState>): EngineState {
    this._state = { ...this._state, ...patch }
    this.emit('changed', this._state)
    return this._state
  }

  /* ------------------------------------------------------------ discovery */

  /** Looks for other local servers people already run, so Rorbu works before any download finishes. */
  async probeExternal(): Promise<ExternalProvider[]> {
    const candidates: Array<{ endpoint: string; kind: ExternalProvider['kind']; label: string }> = [
      { endpoint: 'http://127.0.0.1:11434', kind: 'ollama', label: 'Ollama' },
      { endpoint: 'http://127.0.0.1:1234', kind: 'openai-compatible', label: 'LM Studio' },
      { endpoint: 'http://127.0.0.1:8080', kind: 'openai-compatible', label: 'llama.cpp server' }
    ]
    const found: ExternalProvider[] = []
    await Promise.all(
      candidates.map(async (c) => {
        // Never probe our own server back into itself.
        if (isOwnServerEndpoint(c.endpoint)) return
        try {
          const list = await listRemoteModels(c.endpoint)
          // Colon-free id: model names carry colons of their own (llama3.1:8b).
          const id = `${c.kind}-${new URL(c.endpoint).port}`
          if (list.length) found.push({ id, label: c.label, endpoint: c.endpoint, kind: c.kind, models: list })
        } catch {
          /* nothing listening */
        }
      })
    )
    this.externals = found
    return found
  }

  /* ------------------------------------------------------------- lifecycle */

  async load(modelId: string, contextOverride?: number): Promise<EngineState> {
    if (this._state.modelId === modelId && (this._state.status === 'ready' || this._state.status === 'generating')) {
      return this._state
    }
    // Two callers wanting the same model share one load; anything else queues
    // behind it. The old code awaited the in-flight load and then both callers
    // started their own, which raced two runtimes at the same weights.
    if (this.loadPromise && this.loadingModelId === modelId) return this.loadPromise
    // Swapping models stops the runtime, and with it every answer still being
    // written — a model picked in one workspace used to cut off a reply that
    // another one was in the middle of, with nothing to say why.
    if (this.answering() && this._state.modelId && this._state.modelId !== modelId) {
      throw new StatusError(
        409,
        `${this._state.modelName ?? 'The loaded model'} is still answering. Stop it or let it finish, then switch models.`,
        'model_busy'
      )
    }
    if (this._state.modelId !== modelId) this.abortBackground()

    const run = this.loadQueue.then(() => this.doLoad(modelId, contextOverride))
    this.loadQueue = run.catch(() => undefined)
    this.loadPromise = run
    this.loadingModelId = modelId
    try {
      return await run
    } finally {
      if (this.loadPromise === run) {
        this.loadPromise = null
        this.loadingModelId = null
      }
    }
  }

  private async doLoad(modelId: string, contextOverride?: number): Promise<EngineState> {
    // `load` checks this when it is called, but a load can wait in the queue
    // behind another one, and by the time it runs an answer may have started
    // on the model it is about to replace.
    if (this.answering() && this._state.modelId && this._state.modelId !== modelId) {
      throw new StatusError(
        409,
        `${this._state.modelName ?? 'The loaded model'} is still answering. Stop it or let it finish, then switch models.`,
        'model_busy'
      )
    }
    if (modelId.startsWith('external:')) {
      // external:<provider-id>:<model name> — split on the first colon only.
      const rest = modelId.slice('external:'.length)
      const sep = rest.indexOf(':')
      const providerId = sep === -1 ? rest : rest.slice(0, sep)
      const name = sep === -1 ? '' : rest.slice(sep + 1)
      let provider = this.externals.find((p) => p.id === providerId)
      if (!provider) {
        await this.probeExternal()
        provider = this.externals.find((p) => p.id === providerId)
      }
      if (!provider) throw new Error('That external provider is no longer reachable')
      await this.server.stop()
      settings.patch({ lastModelId: modelId })
      return this.patch({
        status: 'ready',
        modelId,
        modelName: name,
        quant: null,
        backend: null,
        contextLength: contextOverride ?? settings.get().inference.contextLength,
        contextUsed: 0,
        loadedAt: Date.now(),
        error: null,
        warning: null,
        provider: provider.kind === 'ollama' ? 'ollama' : 'openai-compatible',
        endpoint: provider.endpoint
      })
    }

    const model = models.get(modelId)
    if (!model) throw new Error('That model is not in the library any more')

    const inference = settings.get().inference
    const contextLength = Math.min(
      contextOverride ?? inference.contextLength,
      model.maxContextLength || inference.contextLength
    )

    this.patch({
      status: 'starting',
      // The old runtime's address is not this model's. Left in place, a caller
      // reading the state mid-load got the new model's id with the old
      // model's endpoint.
      endpoint: null,
      modelId: model.id,
      modelName: model.name,
      quant: model.quant,
      contextLength,
      contextUsed: 0,
      error: null,
      warning: null,
      loadedAt: null,
      provider: 'llama.cpp'
    })

    try {
      const launched = await this.server.start(model, contextLength)
      models.touch(model.id)
      settings.patch({ lastModelId: model.id })
      const hw = await hardwareSnapshot(true)
      return this.patch({
        status: 'ready',
        backend: launched.backend as Backend,
        endpoint: launched.endpoint,
        contextLength: launched.contextLength,
        loadedAt: Date.now(),
        error: null,
        warning: launched.warning ?? null,
        vramUsedBytes: hw.gpus[hw.activeGpuIndex]?.vramUsedBytes ?? 0
      })
    } catch (err) {
      return this.patch({ ...emptyState(), status: 'error', error: (err as Error).message })
    }
  }

  async unload(): Promise<EngineState> {
    this.patch({ status: 'stopping' })
    await this.server.stop()
    return this.patch(emptyState())
  }

  /** Loads whatever the caller asked for, or the last-used model, and returns a usable endpoint. */
  async ensureReady(
    modelId?: string | null
  ): Promise<{ endpoint: string; model: string; apiKey?: string; provider: EngineState['provider'] }> {
    const target = modelId ?? this._state.modelId ?? settings.get().lastModelId ?? models.list()[0]?.id
    if (!target) throw new StatusError(503, 'No model installed yet. Open the Models tab and download one.', 'no_model')

    // Two requests for two models used to race: the first one's load finished,
    // the second one's — queued right behind it — started before the first
    // caller looked at the state again, and the first caller went off with the
    // second model's id and the first one's endpoint. The answer has to come
    // from a state that is serving the model asked for.
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this._state.modelId !== target || (this._state.status !== 'ready' && this._state.status !== 'generating')) {
        const state = await this.load(target)
        if (state.status === 'error') throw new StatusError(503, state.error ?? 'Failed to load the model', 'load_failed')
      }
      const s = this._state
      if (s.modelId !== target || (s.status !== 'ready' && s.status !== 'generating')) continue
      if (!s.endpoint) throw new StatusError(503, 'The model runtime has no endpoint', 'no_endpoint')
      this.lastUsedAt = Date.now()
      return {
        endpoint: s.endpoint,
        model: s.provider === 'llama.cpp' ? (s.modelId ?? 'local') : (s.modelName ?? 'local'),
        provider: s.provider
      }
    }
    throw new StatusError(409, 'Another model is being loaded right now. Try again once it is ready.', 'model_busy')
  }

  /** Background calls in flight, which a model switch may cancel. */
  private backgroundCalls = new Set<AbortController>()

  /** True while something the user is waiting for is being generated. */
  private answering(): boolean {
    return this.generating - this.backgroundCalls.size > 0
  }

  private abortBackground(): void {
    for (const c of this.backgroundCalls) c.abort()
  }

  /**
   * Readies the model and counts the call as in flight, with no gap between
   * the two. A load queued behind ours runs as soon as ours settles; if it
   * started before we counted ourselves, it stopped the runtime we had just
   * been handed. Seeing a load under way here means that happened, and the
   * request goes round again.
   */
  private async begin(
    modelId?: string | null
  ): Promise<{ endpoint: string; model: string; apiKey?: string; provider: EngineState['provider'] }> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const target = await this.ensureReady(modelId)
      if (this._state.status === 'starting' || this._state.status === 'loading' || this._state.status === 'stopping') continue
      this.generating++
      this.patch({ status: 'generating' })
      return target
    }
    throw new StatusError(409, 'Another model is being loaded right now. Try again once it is ready.', 'model_busy')
  }

  /* --------------------------------------------------------------- calls */

  async *chat(params: Omit<ChatParams, 'endpoint' | 'model'> & { modelId?: string | null }): AsyncGenerator<ChatEvent> {
    const { modelId, ...rest } = params
    const target = await this.begin(modelId)
    const started = Date.now()
    let firstTokenAt = 0
    let outputTokens = 0
    let promptTokens = 0
    try {
      for await (const event of this.streamWithFallback(target, rest)) {
        if ((event.type === 'content' || event.type === 'reasoning') && !firstTokenAt) {
          firstTokenAt = Date.now()
          this.patch({ ttftMs: firstTokenAt - started })
        }
        if (event.type === 'content') outputTokens += Math.max(1, Math.round(event.delta.length / 4))
        if (event.type === 'usage') {
          outputTokens = event.completionTokens || outputTokens
          promptTokens = event.promptTokens || promptTokens
        }
        yield event
      }
      const elapsed = (Date.now() - (firstTokenAt || started)) / 1000
      const tps = elapsed > 0 ? outputTokens / elapsed : 0
      this.patch({ tokensPerSec: Math.round(tps * 10) / 10 })
      this.noteContext(promptTokens, outputTokens)
      if (this._state.modelId && tps > 0 && this._state.provider === 'llama.cpp') {
        models.update(this._state.modelId, { measuredTokensPerSec: Math.round(tps) })
      }
    } finally {
      this.generating = Math.max(0, this.generating - 1)
      this.lastUsedAt = Date.now()
      if (!this.generating && this._state.status === 'generating') this.patch({ status: 'ready' })
    }
  }

  /**
   * Sends one request to the loaded runtime as it is, apart from the model
   * name — for the local server's routes that Rorbu adds nothing to, like
   * `/v1/completions`. The runtime counts as busy until `release` is called,
   * so the idle unload cannot pull it away from under a response still being
   * streamed through.
   */
  async forward(
    path: string,
    payload: Record<string, unknown>,
    opts: { modelId?: string | null; signal?: AbortSignal } = {}
  ): Promise<{ res: Response; release: () => void }> {
    const target = await this.begin(opts.modelId)
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      this.generating = Math.max(0, this.generating - 1)
      this.lastUsedAt = Date.now()
      if (!this.generating && this._state.status === 'generating') this.patch({ status: 'ready' })
    }
    try {
      const res = await fetch(`${target.endpoint.replace(/\/$/, '')}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, model: target.model }),
        signal: opts.signal
      })
      return { res, release }
    } catch (err) {
      release()
      throw err
    }
  }

  /**
   * How full the context is, from what the last request reported using.
   *
   * This used to come from llama-server's `kv_cache_tokens` metric, which
   * current builds no longer publish — so the meter under every composer sat at
   * zero. Every response carries its prompt and completion counts anyway, and
   * their sum is exactly what that request left in the context.
   */
  private noteContext(promptTokens: number, completionTokens: number): void {
    if (promptTokens > 0) this.patch({ contextUsed: promptTokens + completionTokens })
  }

  /**
   * One request, answered whole.
   *
   * `background` marks work nobody is waiting for — naming a chat. It does not
   * hold the model in place: picking another model cancels it rather than
   * being refused with "still answering" for a title the user never asked for.
   * And it leaves the context meter alone, which otherwise showed the title
   * request's few dozen tokens instead of the conversation's.
   */
  async completeOnce(params: Omit<ChatParams, 'endpoint' | 'model'> & { modelId?: string | null; background?: boolean }) {
    const { modelId, background, ...rest } = params
    const controller = background ? new AbortController() : null
    if (controller) rest.signal = rest.signal ? AbortSignal.any([rest.signal, controller.signal]) : controller.signal
    const target = await this.begin(modelId)
    // Counted from the moment it is counted in `generating`, so the two agree.
    if (controller) this.backgroundCalls.add(controller)
    try {
      let result
      try {
        result = await complete({ ...rest, ...this.wire(target, rest) })
      } catch (err) {
        // A backend that will not take the schema should cost one failed request
        // in a session, not the whole call.
        if (!this.noteFormatRejection(target.endpoint, (err as Error).message)) throw err
        result = await complete({ ...rest, ...this.wire(target, rest) })
      }
      if (!background) this.noteContext(result.promptTokens, result.completionTokens)
      return result
    } finally {
      if (controller) this.backgroundCalls.delete(controller)
      this.generating = Math.max(0, this.generating - 1)
      this.lastUsedAt = Date.now()
      if (!this.generating && this._state.status === 'generating') this.patch({ status: 'ready' })
    }
  }

  /**
   * Streams, and starts over without the format fields if that is what the
   * backend objected to.
   *
   * Safe because a rejection is an HTTP 400 on the opening request: `streamChat`
   * throws from its first await, before a single token has been yielded. Once
   * output has started, any error is a real one and goes straight up.
   */
  private async *streamWithFallback(
    target: { endpoint: string; model: string; provider: EngineState['provider'] },
    rest: Omit<ChatParams, 'endpoint' | 'model'>
  ): AsyncGenerator<ChatEvent> {
    let started = false
    try {
      for await (const event of streamChat({ ...rest, ...this.wire(target, rest) })) {
        started = true
        yield event
      }
      return
    } catch (err) {
      if (started || !this.noteFormatRejection(target.endpoint, (err as Error).message)) throw err
    }
    yield* streamChat({ ...rest, ...this.wire(target, rest) })
  }

  /**
   * The endpoint fields, plus the response-format ones when this backend has not
   * already refused them.
   *
   * A rejection is a property of the backend build, not of the request, so it is
   * remembered per endpoint — rediscovering it on every call would cost a failed
   * round trip each time.
   */
  private wire(
    target: { endpoint: string; model: string; provider: EngineState['provider'] },
    params: { responseFormat?: ResponseFormat }
  ): { endpoint: string; model: string; provider: EngineState['provider']; responseFormat?: ResponseFormat } {
    const base = { endpoint: target.endpoint, model: target.model, provider: target.provider }
    if (!settings.get().inference.structuredOutput || this.noStructuredOutput.has(target.endpoint)) {
      return { ...base, responseFormat: undefined }
    }
    return { ...base, responseFormat: params.responseFormat }
  }

  /** Endpoints that have turned a response-format request down. */
  private noStructuredOutput = new Set<string>()

  /**
   * Whether the endpoint in front of us will take a schema.
   *
   * Optimistic until proven otherwise: llama.cpp has compiled schemas to
   * grammars for years, and the callers that ask this only use the answer to
   * decide how hard to work in the prompt.
   */
  supportsStructuredOutput(): boolean {
    if (!settings.get().inference.structuredOutput) return false
    const endpoint = this._state.endpoint
    return !endpoint || !this.noStructuredOutput.has(endpoint)
  }

  /**
   * Records that an endpoint cannot take the format fields, and says whether the
   * caller should try again without them.
   */
  noteFormatRejection(endpoint: string | null, message: string): boolean {
    if (!endpoint || this.noStructuredOutput.has(endpoint)) return false
    if (!isFormatRejection(message)) return false
    this.noStructuredOutput.add(endpoint)
    this.emit('log', `[engine] ${endpoint} rejected structured output; falling back to a prompt contract`)
    return true
  }

  /* ------------------------------------------------------------ keep warm */

  private async tick(): Promise<void> {
    if (this.generating > 0) return
    if (this._state.status !== 'ready') return
    const c = settings.get().compute
    if (!c.keepWarm) {
      const idleMs = Date.now() - this.lastUsedAt
      if (idleMs > 60_000) await this.unload()
      return
    }
    const idleMinutes = (Date.now() - this.lastUsedAt) / 60_000
    if (c.keepWarmMinutes > 0 && idleMinutes > c.keepWarmMinutes) {
      await this.unload()
      return
    }
    // The cheap path: this only wants the VRAM figure, not a fresh survey of
    // the machine every thirty seconds.
    const hw = await hardwareTick()
    this.patch({ vramUsedBytes: hw.gpus[hw.activeGpuIndex]?.vramUsedBytes ?? 0 })
  }

  async shutdown(): Promise<void> {
    if (this.warmTimer) clearInterval(this.warmTimer)
    await this.server.stop()
  }
}

export const engine = new EngineManager()
