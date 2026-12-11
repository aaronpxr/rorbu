import { initLlama, type LlamaContext, type TokenData } from 'llama.rn'
import { deltaFrom } from './delta'
import { AsyncQueue } from './queue'
import type { BackendCapabilities, ChatEvent, ChatInput, InferenceBackend } from './types'

/**
 * Chat on the phone with llama.cpp (llama.rn). One model at a time: a phone
 * has room for one, and a second context would get the app killed.
 *
 * Status: scaffold. It compiles against llama.rn's types; it has not run on a
 * device from this repository yet (see README "Teil 2").
 */
export class LlamaRnBackend implements InferenceBackend {
  readonly kind = 'local' as const
  private context: LlamaContext | null = null
  private loadedPath: string | null = null
  private busy = false

  get modelPath(): string | null {
    return this.loadedPath
  }

  capabilities(): BackendCapabilities {
    // Multimodal needs an mmproj file next to the model; the mobile catalog
    // does not carry any yet.
    return { vision: false, persistentChats: false }
  }

  async load(path: string, contextLength: number, onProgress?: (fraction: number) => void): Promise<void> {
    if (this.loadedPath === path && this.context) return
    await this.unload()
    this.context = await initLlama(
      {
        model: path,
        n_ctx: contextLength,
        // Metal on iOS takes every layer; on Android without OpenCL this is
        // ignored and the CPU path is used.
        n_gpu_layers: 99,
        // mmap keeps the weights in the page cache rather than in the app's
        // own dirty memory, which is what iOS counts against the jetsam limit.
        use_mmap: true,
        use_mlock: false
      },
      (progress) => onProgress?.(progress / 100)
    )
    this.loadedPath = path
  }

  async unload(): Promise<void> {
    const ctx = this.context
    this.context = null
    this.loadedPath = null
    if (ctx) await ctx.release()
  }

  chat(input: ChatInput, signal: AbortSignal): AsyncIterable<ChatEvent> {
    const queue = new AsyncQueue<ChatEvent>()
    const ctx = this.context
    if (!ctx) {
      queue.push({ type: 'error', message: 'no_model' })
      queue.end()
      return queue
    }
    if (this.busy) {
      queue.push({ type: 'error', message: 'busy' })
      queue.end()
      return queue
    }
    this.busy = true
    const messageId = `local-${Date.now().toString(36)}`
    queue.push({ type: 'start', messageId })

    let content = ''
    let reasoning = ''
    const onToken = (data: TokenData) => {
      if (data.reasoning_content !== undefined) {
        const d = deltaFrom(reasoning, data.reasoning_content)
        if (d) queue.push({ type: 'reasoning', delta: d })
        reasoning = data.reasoning_content
      }
      if (data.content !== undefined) {
        const d = deltaFrom(content, data.content)
        // A rewrite of earlier text (rare: the parser re-split reasoning and
        // content) is dropped here; the final result below is authoritative
        // for what gets stored.
        if (d) queue.push({ type: 'content', delta: d })
        content = data.content
      } else if (data.reasoning_content === undefined && data.token) {
        queue.push({ type: 'content', delta: data.token })
      }
    }

    const onAbort = () => void ctx.stopCompletion()
    signal.addEventListener('abort', onAbort)

    ctx
      .completion(
        {
          messages: [...input.history, { role: 'user', content: input.text }],
          jinja: true,
          n_predict: 2048,
          temperature: 0.7,
          top_p: 0.95
        },
        onToken
      )
      .then((result) => {
        queue.push({
          type: 'done',
          finishReason: result.interrupted ? 'aborted' : result.stopped_limit ? 'length' : result.context_full ? 'context_full' : 'stop'
        })
      })
      .catch((e: unknown) => queue.push({ type: 'error', message: e instanceof Error ? e.message : String(e) }))
      .finally(() => {
        this.busy = false
        signal.removeEventListener('abort', onAbort)
        queue.end()
      })

    return queue
  }
}

export const llamaBackend = new LlamaRnBackend()
