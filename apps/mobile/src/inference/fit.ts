/**
 * Will a model run on this phone? The desktop measures against 72 % of RAM;
 * a phone cannot. iOS kills an app that crosses its per-app limit (jetsam)
 * without warning, and that limit is a fraction of physical memory that the
 * OS shares with everything else. Android's low-memory killer is similar in
 * effect. So the budget here is a conservative share of total RAM.
 *
 * Shares used (rules of thumb, to be tuned on real devices):
 * - iOS with `com.apple.developer.kernel.increased-memory-limit` (the llama.rn
 *   config plugin adds it for production builds): about 60 % of RAM.
 * - iOS without it: about 45 %.
 * - Android: about 50 %; a heavy launcher and a few background apps hold the
 *   rest, and the 64-bit process limit is not the constraint on phones.
 */

export type Platform = 'ios' | 'android'

const GB = 1024 ** 3

export function memoryBudget(totalBytes: number, platform: Platform, increasedLimit: boolean): number {
  const share = platform === 'ios' ? (increasedLimit ? 0.6 : 0.45) : 0.5
  return Math.floor(totalBytes * share)
}

/**
 * Plausible geometry for a small model from its parameter count. Every
 * current small model of note uses grouped-query attention with 8 or fewer KV
 * heads; assuming none would quadruple the KV-cache estimate (the desktop's
 * fit logic learned that the hard way).
 */
export function guessShape(parameterCount: number): { layers: number; kvHeads: number; headDim: number } {
  if (parameterCount <= 1e9) return { layers: 24, kvHeads: 2, headDim: 64 }
  if (parameterCount <= 2e9) return { layers: 28, kvHeads: 8, headDim: 128 }
  return { layers: 36, kvHeads: 8, headDim: 128 }
}

/** f16 KV cache: K and V, per layer, per KV head, per position. */
export function kvCacheBytes(parameterCount: number, contextLength: number): number {
  const { layers, kvHeads, headDim } = guessShape(parameterCount)
  return 2 * layers * kvHeads * headDim * 2 * contextLength
}

/** Compute buffers, the runtime itself and the app around it. */
export const RUNTIME_OVERHEAD_BYTES = 0.35 * GB

export function estimateBytes(weightsBytes: number, parameterCount: number, contextLength: number): number {
  return weightsBytes + kvCacheBytes(parameterCount, contextLength) + RUNTIME_OVERHEAD_BYTES
}

export type Fit = 'fits' | 'tight' | 'too_big'

export function fitOnDevice(needBytes: number, budgetBytes: number): Fit {
  if (needBytes <= budgetBytes * 0.85) return 'fits'
  if (needBytes <= budgetBytes) return 'tight'
  return 'too_big'
}

/**
 * The largest context (a multiple of 512, at least 512) that keeps a model
 * inside the budget, capped at `max`. 0 when even 512 does not fit.
 */
export function maxContextFor(weightsBytes: number, parameterCount: number, budgetBytes: number, max: number): number {
  const perToken = kvCacheBytes(parameterCount, 1)
  const room = budgetBytes - weightsBytes - RUNTIME_OVERHEAD_BYTES
  if (room < perToken * 512) return 0
  const tokens = Math.floor(room / perToken / 512) * 512
  return Math.min(max, tokens)
}
