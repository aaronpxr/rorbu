/**
 * Sending passages to an embedding server in batches, without one of them taking
 * the whole index down.
 *
 * Free of Electron and of the network — the request is handed in — so the
 * fallback can be tested against a server that refuses on cue, the way
 * `rag/chunk.ts` keeps the arithmetic testable.
 *
 * A single passage too long for the server used to fail its batch, and a failed
 * batch failed the build: an hour of embedding on a large repository, thrown
 * away for one generated file. Now the batch is retried a passage at a time, and
 * a passage the server still refuses is shortened until it fits — a truncated
 * passage is still findable, a missing index is not.
 */

/** Embeds several inputs in one request, in order. */
export type EmbedRequest = (inputs: string[]) => Promise<number[][]>

/** Below this a passage is not worth embedding at all; give up with the real error. */
const MIN_CHARS = 64

/** True when the server refused an input for its length rather than for anything else. */
export function isTooLong(err: unknown): boolean {
  const message = (err as Error)?.message ?? ''
  return /too large|too long|exceeds|context size|batch size|context length/i.test(message)
}

async function embedOne(text: string, request: EmbedRequest): Promise<number[]> {
  let input = text
  for (;;) {
    try {
      const [vector] = await request([input])
      return vector
    } catch (err) {
      if (!isTooLong(err) || input.length <= MIN_CHARS) throw err
      input = input.slice(0, Math.floor(input.length / 2))
    }
  }
}

/**
 * Embeds every text, returned as one flat array of `texts.length × dimensions`
 * floats laid end to end. `onProgress` returning false stops the run — that is
 * how cancelling works.
 */
export async function embedInBatches(
  texts: string[],
  request: EmbedRequest,
  opts: { batch: number; onProgress?: (done: number) => boolean }
): Promise<Float32Array> {
  let out: Float32Array | null = null
  let dimensions = 0

  for (let i = 0; i < texts.length; i += opts.batch) {
    const batch = texts.slice(i, i + opts.batch)
    let vectors: number[][]
    try {
      vectors = await request(batch)
    } catch (err) {
      if (!isTooLong(err)) throw err
      vectors = []
      for (const text of batch) vectors.push(await embedOne(text, request))
    }

    if (vectors.length !== batch.length) {
      throw new Error(`Erwartet wurden ${batch.length} Vektoren, angekommen sind ${vectors.length}`)
    }
    if (!out) {
      dimensions = vectors[0]?.length ?? 0
      if (!dimensions) throw new Error('Das Embedding-Modell hat leere Vektoren geliefert')
      out = new Float32Array(texts.length * dimensions)
    }
    for (let j = 0; j < vectors.length; j++) {
      if (vectors[j]?.length !== dimensions) throw new Error('Uneinheitliche Vektorlängen vom Embedding-Modell')
      out.set(vectors[j], (i + j) * dimensions)
    }

    if (opts.onProgress && !opts.onProgress(Math.min(i + batch.length, texts.length))) {
      throw new Error('Abgebrochen')
    }
  }

  return out ?? new Float32Array(0)
}
