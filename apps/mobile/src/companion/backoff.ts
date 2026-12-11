/**
 * Reconnect delays: exponential with "full jitter" (a random delay between 0
 * and the exponential cap). A desktop that restarts drops every phone at once;
 * without jitter they would all come back in the same millisecond, every time.
 */
export interface BackoffOptions {
  baseMs: number
  maxMs: number
  /** Returns [0, 1). Injected so tests are deterministic. */
  random?: () => number
}

export const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 500, maxMs: 30_000 }

export function backoffDelay(attempt: number, opts: BackoffOptions = DEFAULT_BACKOFF): number {
  const random = opts.random ?? Math.random
  // 2^attempt overflows to Infinity long before it matters; cap the exponent.
  const cap = Math.min(opts.maxMs, opts.baseMs * 2 ** Math.min(attempt, 20))
  // Never zero: a tight reconnect loop against a desktop that refuses at once
  // would spin the radio for nothing.
  return Math.max(opts.baseMs / 2, Math.floor(random() * cap))
}
