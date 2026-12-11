import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'

/**
 * The secrets of the companion API and the brakes on guessing them. Kept free
 * of Electron, the network and the clock (callers pass `now`), so every rule
 * here can be tested without waiting.
 */

/**
 * No 0/O, 1/I/L: the code is read off a screen and typed on a phone when the
 * camera will not scan. 31 symbols × 8 is just under 40 bits — for a code
 * that lives five minutes, works once and sits behind a per-address brake.
 */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const CODE_LENGTH = 8

/** `K7QM-3XRA`: eight symbols from a crypto source, in two groups of four. */
export function newPairingCode(): string {
  let code = ''
  for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]
  return `${code.slice(0, 4)}-${code.slice(4)}`
}

/** What a typed code is compared as: case and separators do not count. */
export function normaliseCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '')
}

/** Constant-time comparison of two codes after normalising both. */
export function codesMatch(given: string, expected: string): boolean {
  const a = Buffer.from(normaliseCode(given), 'utf8')
  const b = Buffer.from(normaliseCode(expected), 'utf8')
  return a.length === b.length && a.length > 0 && timingSafeEqual(a, b)
}

/** A device token: 32 random bytes, base64url. Shown to the device once. */
export function newDeviceToken(): string {
  return randomBytes(32).toString('base64url')
}

/** What the desktop stores instead of the token. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/** Constant-time comparison of two hex hashes of equal length. */
export function hashesMatch(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex')
  const y = Buffer.from(b, 'hex')
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y)
}

/** The token out of an `Authorization: Bearer …` header, or null. */
export function bearerToken(header: string | undefined): string | null {
  const match = /^Bearer\s+([A-Za-z0-9_-]{16,256})\s*$/.exec(header ?? '')
  return match ? match[1] : null
}

/* -------------------------------------------------------------- brakes */

export interface ThrottleOptions {
  /** Failures that cost nothing — a typo, a phone with an old token. */
  free: number
  /** The wait after the first failure past `free`; it doubles with each one after. */
  baseMs: number
  maxMs: number
  /** An address quiet for this long starts over. */
  forgetMs: number
}

export const DEFAULT_THROTTLE: ThrottleOptions = { free: 5, baseMs: 1000, maxMs: 5 * 60_000, forgetMs: 15 * 60_000 }

/**
 * Failed pairing attempts and bad tokens, per address, with an exponentially
 * growing wait once the free ones are used up. A pairing code is short; this
 * is what makes guessing it in five minutes hopeless.
 */
export class FailureThrottle {
  private entries = new Map<string, { failures: number; until: number; last: number }>()

  constructor(private readonly opts: ThrottleOptions = DEFAULT_THROTTLE) {}

  /** Milliseconds `address` still has to wait; 0 when it may try. */
  waitFor(address: string, now: number): number {
    const entry = this.entries.get(address)
    if (!entry) return 0
    if (now - entry.last > this.opts.forgetMs) {
      this.entries.delete(address)
      return 0
    }
    return Math.max(0, entry.until - now)
  }

  fail(address: string, now: number): void {
    const prev = this.entries.get(address)
    const failures = (prev && now - prev.last <= this.opts.forgetMs ? prev.failures : 0) + 1
    const over = failures - this.opts.free
    const wait = over > 0 ? Math.min(this.opts.maxMs, this.opts.baseMs * 2 ** (over - 1)) : 0
    this.entries.set(address, { failures, until: now + wait, last: now })
    if (this.entries.size > 10_000) this.prune(now)
  }

  succeed(address: string): void {
    this.entries.delete(address)
  }

  private prune(now: number): void {
    for (const [key, entry] of this.entries) if (now - entry.last > this.opts.forgetMs) this.entries.delete(key)
  }
}

export interface BucketOptions {
  capacity: number
  perSecond: number
}

/** Generous for an app, tight for a loop: 60 at once, then two a second. */
export const DEFAULT_BUCKET: BucketOptions = { capacity: 60, perSecond: 2 }

/** One token bucket per key (a device id). */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>()

  constructor(private readonly opts: BucketOptions = DEFAULT_BUCKET) {}

  /** Takes one token; returns 0 when it was there, or the ms until the next one. */
  take(key: string, now: number): number {
    const bucket = this.buckets.get(key) ?? { tokens: this.opts.capacity, at: now }
    const refilled = Math.min(this.opts.capacity, bucket.tokens + ((now - bucket.at) / 1000) * this.opts.perSecond)
    if (refilled >= 1) {
      this.buckets.set(key, { tokens: refilled - 1, at: now })
      return 0
    }
    this.buckets.set(key, { tokens: refilled, at: now })
    return this.opts.perSecond > 0 ? Math.ceil(((1 - refilled) / this.opts.perSecond) * 1000) : 60_000
  }

  forget(key: string): void {
    this.buckets.delete(key)
  }
}
