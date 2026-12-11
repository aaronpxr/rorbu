import type { Fit, HardwareSnapshot } from '../shared/types'
import type { GgufMeta } from './gguf'

export interface FitInput {
  weightsBytes: number
  contextLength: number
  blockCount?: number
  embeddingLength?: number
  headCount?: number
  headCountKv?: number
  /**
   * Per-head key and value widths, when the header names them. Gemma, Qwen3
   * and others use heads wider than embedding ÷ heads, and the guess from the
   * embedding width undercounted their KV cache.
   */
  keyLength?: number
  valueLength?: number
  /** Used to guess the shape when the header has not been read yet. */
  parameterCount?: number
}

/**
 * The fit input for a model whose GGUF header has been read: its real layer
 * geometry at the context it will actually run with, instead of a shape guessed
 * from its size (which was off by −38 % to +167 %).
 */
export function fitInputFromGguf(meta: GgufMeta, contextLength: number, weightsBytes = meta.sizeBytes): FitInput {
  const num = (key: string): number | undefined => {
    const v = meta.extra[`${meta.architecture}.${key}`]
    return typeof v === 'number' && v > 0 ? v : undefined
  }
  return {
    weightsBytes,
    contextLength,
    blockCount: meta.blockCount,
    embeddingLength: meta.embeddingLength,
    headCount: meta.headCount,
    headCountKv: meta.headCountKv,
    keyLength: num('attention.key_length'),
    valueLength: num('attention.value_length'),
    parameterCount: meta.parameterCount || undefined
  }
}

export interface ModelShape {
  blockCount: number
  embeddingLength: number
  headCount: number
  headCountKv: number
}

/**
 * Plausible layer geometry for a model of a given size. Catalog entries have no
 * GGUF header to read, and guessing wrong here is expensive: assuming no
 * grouped-query attention inflates the KV cache roughly fourfold and makes
 * small models look like they will not fit. Every current model of consequence
 * uses GQA with 8 key/value heads.
 */
export function shapeForParams(parameterCount: number): ModelShape {
  const b = parameterCount / 1e9
  if (b <= 2) return { blockCount: 28, embeddingLength: 2048, headCount: 16, headCountKv: 8 }
  if (b <= 5) return { blockCount: 36, embeddingLength: 2560, headCount: 32, headCountKv: 8 }
  if (b <= 9) return { blockCount: 32, embeddingLength: 4096, headCount: 32, headCountKv: 8 }
  if (b <= 16) return { blockCount: 40, embeddingLength: 5120, headCount: 40, headCountKv: 8 }
  if (b <= 35) return { blockCount: 64, embeddingLength: 5120, headCount: 40, headCountKv: 8 }
  if (b <= 50) return { blockCount: 60, embeddingLength: 6144, headCount: 48, headCountKv: 8 }
  return { blockCount: 80, embeddingLength: 8192, headCount: 64, headCountKv: 8 }
}

/** Fills in whatever the caller could not supply. */
function resolveShape(input: FitInput): ModelShape {
  // Without a parameter count, infer one from the weights at ~4.8 bits each.
  const guessedParams = input.parameterCount ?? (input.weightsBytes * 8) / 4.83
  const fallback = shapeForParams(guessedParams)
  return {
    blockCount: input.blockCount ?? fallback.blockCount,
    embeddingLength: input.embeddingLength ?? fallback.embeddingLength,
    headCount: input.headCount ?? fallback.headCount,
    headCountKv: input.headCountKv ?? fallback.headCountKv
  }
}

/** KV cache is what actually surprises people, so model it rather than guessing. */
export function kvCacheBytes(input: FitInput): number {
  const { blockCount, embeddingLength, headCount, headCountKv } = resolveShape(input)
  const headDim = embeddingLength / Math.max(1, headCount)
  const keyDim = input.keyLength ?? headDim
  const valueDim = input.valueLength ?? headDim
  const bytesPerElement = 2 // f16 cache
  return blockCount * headCountKv * (keyDim + valueDim) * input.contextLength * bytesPerElement
}

export function requiredBytes(input: FitInput): number {
  const overhead = 384 * 1024 * 1024 // graph + scratch buffers
  return input.weightsBytes + kvCacheBytes(input) + overhead
}

/**
 * How many layers to put on the GPU so the rest of the model, the KV cache and
 * the scratch buffers still fit in `budgetBytes` — or `null` when all of it fits.
 *
 * This is what "Tight — offloads n layers to CPU" promised and nothing did: the
 * runtime was started with every layer on the GPU and ran out of memory. Builds
 * of llama.cpp with `--fit` (b7407 on) work this out themselves from the memory
 * actually free; this is for the older ones.
 */
export function gpuLayersFor(input: FitInput, budgetBytes: number): number | null {
  const required = requiredBytes(input)
  const usable = budgetBytes * 0.93
  if (required <= usable) return null
  const blocks = resolveShape(input).blockCount
  const perLayer = input.weightsBytes / blocks
  return Math.max(0, blocks - Math.ceil((required - usable) / perLayer))
}

export function estimateFit(input: FitInput, hw: HardwareSnapshot): Fit {
  const budget = hw.inferenceBudgetBytes
  const required = requiredBytes(input)
  const onGpu = gpuLayersFor(input, budget)

  // The verdict and the numbers, not a sentence: the renderer says it in the
  // language on screen (models:fit.*).
  if (onGpu === null) return { verdict: 'fits', requiredBytes: required }

  const blocks = resolveShape(input).blockCount
  const offloadLayers = blocks - onGpu

  if (offloadLayers <= Math.floor(blocks * 0.4)) return { verdict: 'tight', requiredBytes: required, offloadLayers }

  return { verdict: 'wont-fit', requiredBytes: required }
}

/**
 * Generation speed on a memory-bound decoder is roughly
 * bandwidth ÷ bytes-read-per-token. Good enough to rank quantisations, which
 * is the only thing the expert table claims to do.
 */
const BANDWIDTH_GBPS: Record<string, number> = {
  'rtx 5090': 1790,
  'rtx 4090': 1008,
  'rtx 4080': 717,
  'rtx 4070': 504,
  'rtx 3090': 936,
  'rtx 3080': 760,
  'rtx 3060': 360,
  'a100': 1555,
  'h100': 3350,
  'm1 max': 400,
  'm1 pro': 200,
  'm1 ultra': 800,
  'm2 max': 400,
  'm2 pro': 200,
  'm2 ultra': 800,
  'm3 max': 400,
  'm3 pro': 150,
  'm4 max': 546,
  'm4 pro': 273,
  'm1': 68,
  'm2': 100,
  'm3': 100,
  'm4': 120
}

export function memoryBandwidthGBps(hw: HardwareSnapshot): number {
  const model = (hw.gpus[hw.activeGpuIndex]?.model ?? '').toLowerCase()
  const cpuBrand = hw.cpu.brand.toLowerCase()
  for (const [key, bw] of Object.entries(BANDWIDTH_GBPS)) {
    if (model.includes(key) || cpuBrand.includes(key)) return bw
  }
  if (hw.recommendedBackend === 'cpu') return 50
  if (hw.os.platform === 'darwin') return 200
  return 400
}

export function estimateTokensPerSec(weightsBytes: number, hw: HardwareSnapshot, fit: Fit): number | null {
  if (fit.verdict === 'wont-fit') return null
  const bw = memoryBandwidthGBps(hw) * 1e9
  const efficiency = fit.verdict === 'tight' ? 0.22 : 0.62
  const raw = (bw / weightsBytes) * efficiency
  return Math.max(1, Math.round(raw))
}

/** Weight size for a quantisation, derived from parameter count and bits-per-weight. */
export function weightsForQuant(parameterCount: number, bpw: number): number {
  return Math.round((parameterCount * bpw) / 8)
}
