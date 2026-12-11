import { EventEmitter } from 'node:events'
import type { InstalledModel } from '@shared/types'
import { settings } from '../store/settings'
import { models } from '../models/registry'
import { LlamaServer } from '../engine/llamaServer'
import { embedInBatches } from '@core/rag/batch'
import { embeddingPrefixes } from '@core/rag/chunk'

/**
 * A second llama-server, holding the embedding model.
 *
 * `EngineManager` owns one process and assumes one resident model — which is
 * what "keep model warm" and the VRAM budget were both written against. Rather
 * than make that class serve two masters, this runs its own instance of it: an
 * embedding model is a few hundred megabytes next to a chat model's several
 * gigabytes, so the assumption bends rather than breaks.
 *
 * It is started on demand and dropped when idle, because the only things that
 * need it are indexing a project and answering a search — both bursts, not a
 * standing cost.
 */

/** Enough per request to amortise the round trip, few enough to stay under any body limit. */
const BATCH = 16

/** An embedding model has no long context to serve; this is plenty per chunk. */
const CONTEXT = 2048

const IDLE_MS = 5 * 60_000

class Embedder extends EventEmitter {
  // Releasable: nothing on screen shows it, so removing or updating its runtime
  // may simply stop it; the next search starts it again.
  private server = new LlamaServer(undefined, { logName: 'llama-server-embedding', releasable: true })
  private endpoint: string | null = null
  private model: InstalledModel | null = null
  private starting: Promise<void> | null = null
  private idleTimer: NodeJS.Timeout | null = null

  get modelId(): string | null {
    return this.model?.id ?? null
  }


  /**
   * The model to embed with: whatever the user pinned, else the first installed
   * model the registry recognised as an embedding model.
   */
  available(): InstalledModel | null {
    const pinned = settings.get().retrieval.embeddingModelId
    if (pinned) {
      const found = models.get(pinned)
      if (found) return found
    }
    return models.list().find((m) => m.capabilities.includes('embedding')) ?? null
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => void this.stop(), IDLE_MS)
    this.idleTimer.unref()
  }

  private async ensure(): Promise<string> {
    if (this.endpoint) {
      this.touch()
      return this.endpoint
    }
    if (this.starting) {
      await this.starting
      if (!this.endpoint) throw new Error('Das Embedding-Modell konnte nicht geladen werden')
      return this.endpoint
    }

    const model = this.available()
    if (!model) {
      throw new Error(
        'Kein Embedding-Modell installiert. Der Models-Tab schlägt eines vor — nomic-embed-text ist rund 300 MB groß.'
      )
    }

    this.starting = (async () => {
      const launched = await this.server.start(model, CONTEXT, 'embedding')
      this.endpoint = launched.endpoint
      this.model = model
      this.emit('changed')
    })()
    try {
      await this.starting
    } finally {
      this.starting = null
    }
    this.touch()
    return this.endpoint!
  }

  async stop(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
    this.endpoint = null
    this.model = null
    await this.server.stop()
    this.emit('changed')
  }

  /**
   * The task prefixes the running (or about to run) model expects, so the
   * index and the search ask it the same way.
   */
  prefixes(): { query: string; document: string } {
    const model = this.model ?? this.available()
    return embeddingPrefixes(model ? `${model.repo} ${model.filename} ${model.name}` : '')
  }

  /**
   * Embeds every text, returned as one flat array of `texts.length × dimensions`
   * floats laid end to end.
   *
   * One allocation rather than one per text: an index of ten thousand chunks is
   * ten thousand small arrays otherwise, and the search that reads them wants
   * them contiguous anyway. `onProgress` returning false stops the run — that is
   * how cancelling works.
   */
  async embedAll(texts: string[], onProgress?: (done: number) => boolean): Promise<Float32Array> {
    if (!texts.length) return new Float32Array(0)
    const endpoint = await this.ensure()
    return embedInBatches(texts, (inputs) => this.request(endpoint, inputs), {
      batch: BATCH,
      onProgress: (done) => {
        this.touch()
        return onProgress ? onProgress(done) : true
      }
    })
  }

  private async request(endpoint: string, inputs: string[]): Promise<number[][]> {
    const res = await fetch(`${endpoint}/v1/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: this.model?.id ?? 'local', input: inputs }),
      signal: AbortSignal.timeout(120_000)
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw new Error(`Das Embedding-Modell antwortete mit ${res.status}. ${detail.slice(0, 200)}`)
    }

    const json = (await res.json()) as { data?: { embedding: number[]; index?: number }[] }
    const rows = json.data ?? []
    if (rows.length !== inputs.length) {
      throw new Error(`Erwartet wurden ${inputs.length} Vektoren, angekommen sind ${rows.length}`)
    }
    // llama-server preserves input order, but it also reports an index; use it
    // when it is there rather than assuming.
    const ordered: number[][] = new Array(inputs.length)
    rows.forEach((row, j) => {
      ordered[row.index ?? j] = row.embedding
    })
    return ordered
  }
}

export const embedder = new Embedder()
