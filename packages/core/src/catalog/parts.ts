import type { VariantPart } from '../shared/types'
import { quantFromFilename } from '../models/quant'
import { isProjectorFile, preferredProjector } from '../models/projector'

/**
 * How a repository's GGUF files map onto downloadable quantisations.
 *
 * Kept free of Electron imports — like `design/parse.ts` — so the shard rules
 * can be tested without a running app or a network round trip.
 */

const RESOLVE = 'https://huggingface.co'

/** The shape of one entry in Hugging Face's `/tree` response. */
export interface HfTreeEntry {
  type: 'file' | 'directory'
  path: string
  size: number
  lfs?: { size: number; oid: string }
}

const SHARD = /-0*(\d+)-of-0*(\d+)\.gguf$/i

export function isShard(path: string): boolean {
  return SHARD.test(path.split('/').pop() ?? '')
}

function shardNumber(path: string): number {
  return Number(SHARD.exec(path.split('/').pop() ?? '')?.[1] ?? 1)
}

/** llama-server is handed the first shard and finds the rest by name, so order matters. */
export function sortShards(parts: VariantPart[]): VariantPart[] {
  return [...parts].sort((a, b) => shardNumber(a.path) - shardNumber(b.path))
}

export function partUrl(repo: string, path: string): string {
  return `${RESOLVE}/${repo}/resolve/main/${path.split('/').map(encodeURIComponent).join('/')}`
}

/**
 * Groups a repository's GGUF files into one entry per quantisation.
 *
 * A quantisation is a *set* of files: anything above roughly 40 GB is published
 * in shards. The sizes used to be summed into a single entry whose url pointed
 * at the first shard alone, so a split model downloaded a third of itself,
 * reported the summed total as received, and only failed once llama-server went
 * looking for the missing pieces.
 */
export function groupPartsByQuant(repo: string, files: HfTreeEntry[]): Map<string, VariantPart[]> {
  const byQuant = new Map<string, VariantPart[]>()
  for (const f of files) {
    if (f.type !== 'file' || !/\.gguf$/i.test(f.path)) continue
    // A vision projector is named for its precision too, and used to come out
    // as an "F16" or "F32" quantisation of its own. It rides along with every
    // real variant instead — see `projectorPart`.
    if (isProjectorFile(f.path)) continue
    const name = f.path.split('/').pop()!
    const quant = quantFromFilename(name)
    if (!quant) continue

    const part: VariantPart = {
      path: f.path,
      sizeBytes: f.lfs?.size ?? f.size ?? 0,
      url: partUrl(repo, f.path),
      sha256: f.lfs?.oid
    }
    const existing = byQuant.get(quant)
    if (!existing) {
      byQuant.set(quant, [part])
      continue
    }
    // Two unsharded files claiming the same quantisation is a repo carrying two
    // differently-named builds of it; keep the larger, as before.
    if (!isShard(name) && !existing.some((e) => isShard(e.path))) {
      if (part.sizeBytes > existing[0].sizeBytes) byQuant.set(quant, [part])
      continue
    }
    existing.push(part)
  }
  for (const [quant, parts] of byQuant) {
    // A set with a shard missing — an upload still in progress, a file the
    // publisher deleted — downloads in full and then fails to load. Better not
    // to offer it at all.
    if (!completeSet(parts)) {
      // A plain file next to a broken set is still a whole model.
      const plain = parts.filter((p) => !isShard(p.path)).sort((a, b) => b.sizeBytes - a.sizeBytes)
      if (plain.length) byQuant.set(quant, [plain[0]])
      else byQuant.delete(quant)
      continue
    }
    byQuant.set(quant, sortShards(parts))
  }
  return byQuant
}

/** True when a quantisation's files are one plain file, or shards 1…N of N each exactly once. */
export function completeSet(parts: VariantPart[]): boolean {
  const shards = parts.map((p) => SHARD.exec(p.path.split('/').pop() ?? ''))
  if (shards.every((m) => !m)) return parts.length === 1
  if (shards.some((m) => !m)) return false
  const total = Number(shards[0]![2])
  if (shards.some((m) => Number(m![2]) !== total)) return false
  const numbers = new Set(shards.map((m) => Number(m![1])))
  if (numbers.size !== parts.length || parts.length !== total) return false
  for (let i = 1; i <= total; i++) if (!numbers.has(i)) return false
  return true
}

/**
 * The vision projector a repo publishes, as one more part to download.
 *
 * Every quantisation of a vision model needs it, and llama-server will not read
 * an image without it. It goes last, so the first part is still the weights —
 * the file the library registers and llama-server is handed.
 */
export function projectorPart(repo: string, files: HfTreeEntry[]): VariantPart | null {
  const picked = preferredProjector(files.filter((f) => f.type === 'file'))
  if (!picked) return null
  return {
    path: picked.path,
    sizeBytes: picked.lfs?.size ?? picked.size ?? 0,
    url: partUrl(repo, picked.path),
    sha256: picked.lfs?.oid
  }
}
