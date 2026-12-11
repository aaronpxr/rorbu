/**
 * Cutting source files into pieces small enough to embed and specific enough to
 * be worth retrieving.
 *
 * Free of Electron and of the filesystem so the rules can be tested directly —
 * the same reason `catalog/parts.ts` and `engine/context.ts` sit where they do.
 *
 * Chunking is by lines rather than characters, because a retrieval hit is only
 * useful if it can say *where* it came from, and `src/main/agent/loop.ts:412` is
 * an answer while "somewhere in loop.ts" is not.
 */

/** Roughly 40 lines of code sits inside every embedding model's window. */
export const CHUNK_LINES = 40

/**
 * Overlap, so a function split across a boundary is whole in one of the two
 * chunks rather than halved in both.
 */
export const CHUNK_OVERLAP = 8

/**
 * A line past this is cut down before it is embedded: a data URI, a long table
 * row or a pasted log line says nothing more in its second thousand characters,
 * and left whole it would crowd every other line out of its chunk.
 */
export const MAX_LINE_LENGTH = 600

/**
 * The share of non-blank lines that may run past `MAX_LINE_LENGTH` before a
 * file counts as minified or data rather than something a person wrote. A
 * minified bundle sits near half; the old checkup report, written by hand, at
 * two percent.
 */
export const LONG_LINE_SHARE = 0.2

/**
 * A chunk stops short of its forty lines once it reaches this many characters.
 *
 * Forty lines was the only bound, and forty lines of up to 600 characters is
 * five thousand tokens — ten times what nomic, bge and e5 read (512), and more
 * than llama-server would take in one batch, which failed the whole build. Dense
 * code runs nearer three characters a token than four, so this, plus the path
 * and the task prefix, stays inside 512.
 */
export const CHUNK_MAX_CHARS = 1200

export interface Chunk {
  /** Project-relative, with forward slashes on every platform. */
  path: string
  /** 1-based, inclusive. */
  startLine: number
  endLine: number
  text: string
}

/**
 * True for text that should not be indexed at all.
 *
 * Minified bundles and lockfiles embed to nothing useful and would crowd out
 * real hits — one `.min.js` is thousands of chunks that all look alike.
 *
 * Decided by the share of long lines, not by the longest one. A single line
 * over the limit used to rule out the whole file, which kept the previous
 * checkup report — 146 lines of prose and one wide table row — out of the
 * index entirely. `chunkFile` cuts such a line down instead.
 */
export function looksGenerated(text: string): boolean {
  if (!text.trim()) return true
  const lines = text.split('\n')
  if (lines.length < 3 && text.length > 2000) return true
  let written = 0
  let long = 0
  for (const line of lines) {
    if (!line.trim()) continue
    written++
    if (line.length > MAX_LINE_LENGTH) long++
  }
  return long > written * LONG_LINE_SHARE
}

/** One line as it goes into a chunk: whole, or cut at `MAX_LINE_LENGTH` with a mark that it was. */
function clipLine(line: string): string {
  return line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)} …` : line
}

/**
 * Splits one file into overlapping chunks, each at most `lineCount` lines and
 * `maxChars` characters — whichever comes first, and never less than one line.
 *
 * Blank-only chunks are dropped: they embed to a vector that is close to
 * everything and useful for nothing.
 */
export function chunkFile(
  path: string,
  text: string,
  lineCount = CHUNK_LINES,
  overlap = CHUNK_OVERLAP,
  maxChars = CHUNK_MAX_CHARS
): Chunk[] {
  const lines = text.split('\n').map(clipLine)
  const out: Chunk[] = []

  let start = 0
  while (start < lines.length) {
    let end = start
    let chars = 0
    while (end < lines.length && end - start < lineCount) {
      const cost = lines[end].length + 1
      if (end > start && chars + cost > maxChars) break
      chars += cost
      end++
    }

    const slice = lines.slice(start, end)
    if (slice.some((l) => l.trim())) {
      out.push({ path, startLine: start + 1, endLine: end, text: slice.join('\n').slice(0, maxChars) })
    }
    // A final partial chunk that the loop would repeat adds nothing.
    if (end >= lines.length) break
    // The overlap shrinks with the chunk, so a short one still moves forward.
    const size = end - start
    start = end - Math.min(overlap, size - 1, Math.floor((size * overlap) / lineCount))
  }
  return out
}

/**
 * What each family of embedding model expects in front of what it embeds.
 *
 * They are trained with a task marker — nomic with `search_query:` and
 * `search_document:`, e5 with `query:` and `passage:` — and a question only
 * lands near the passage that answers it when both sides carry theirs. Without
 * them nomic-embed, the model the catalogue suggests, retrieved noticeably worse.
 *
 * `model` is whatever identifies the weights: repo, file name, model name.
 */
export function embeddingPrefixes(model: string): { query: string; document: string } {
  const m = model.toLowerCase()
  if (m.includes('nomic')) return { query: 'search_query: ', document: 'search_document: ' }
  if (/(^|[^a-z0-9])e5([^a-z0-9]|$)/.test(m)) return { query: 'query: ', document: 'passage: ' }
  if (m.includes('qwen3-embedding')) {
    return {
      query: 'Instruct: Given a question about a code base, retrieve the code or documentation that answers it\nQuery: ',
      document: ''
    }
  }
  if (/bge-(small|base|large)-en|mxbai-embed|arctic-embed/.test(m)) {
    return { query: 'Represent this sentence for searching relevant passages: ', document: '' }
  }
  return { query: '', document: '' }
}

/**
 * What actually goes to the embedding model.
 *
 * The path is part of the embedded text on purpose: half of what makes a chunk
 * findable is where it lives, and "auth" in `src/auth/session.ts` should beat
 * the same word in a changelog.
 */
export function embeddableText(chunk: Chunk, prefix = ''): string {
  return `${prefix}${chunk.path}\n\n${chunk.text}`
}

/** Cosine similarity of two unit vectors, which is their dot product. */
export function similarity(a: Float32Array, b: Float32Array, offsetB = 0): number {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * b[offsetB + i]
  return sum
}

/**
 * Scales a vector to unit length in place, so every later comparison is one
 * multiply-add per dimension instead of three.
 */
export function normalise(vector: Float32Array): Float32Array {
  let sum = 0
  for (let i = 0; i < vector.length; i++) sum += vector[i] * vector[i]
  const length = Math.sqrt(sum)
  if (length > 0) {
    for (let i = 0; i < vector.length; i++) vector[i] /= length
  }
  return vector
}

/**
 * The best `limit` chunks for a query vector, best first.
 *
 * `vectors` is one flat Float32Array holding every chunk's vector end to end —
 * one allocation for the whole index rather than one per chunk, which is what
 * keeps a ten-thousand-chunk search in the low milliseconds.
 */
export function topMatches(
  query: Float32Array,
  vectors: Float32Array,
  count: number,
  limit: number,
  minimum = 0
): { index: number; score: number }[] {
  const dimensions = query.length
  const scored: { index: number; score: number }[] = []
  for (let i = 0; i < count; i++) {
    const score = similarity(query, vectors, i * dimensions)
    if (score >= minimum) scored.push({ index: i, score })
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit)
}
