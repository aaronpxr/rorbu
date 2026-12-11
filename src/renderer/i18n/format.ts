/**
 * Numbers, sizes, times and dates as the reader writes them.
 *
 * `@shared/format` is what the main process and the logs use, and it always
 * writes `4.7 GB` and `3 min ago`. On screen that read as English inside an
 * otherwise German sentence — and as the wrong decimal mark. These are the same
 * shapes, through `Intl`, for one locale at a time.
 */

const numberFormats = new Map<string, Intl.NumberFormat>()

function nf(locale: string, digits: number): Intl.NumberFormat {
  const key = `${locale}|${digits}`
  let f = numberFormats.get(key)
  if (!f) {
    f = new Intl.NumberFormat(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits })
    numberFormats.set(key, f)
  }
  return f
}

/** A plain number with a fixed count of decimals, in the reader's notation. */
export function decimal(n: number, locale: string, digits = 0): string {
  return nf(locale, digits).format(n)
}

/** Grouped thousands for counts: 12,400 or 12.400. */
export function count(n: number, locale: string): string {
  return nf(locale, 0).format(n)
}

export function bytes(n: number, locale: string, digits = 1): string {
  if (!Number.isFinite(n) || n <= 0) return `${decimal(0, locale)} B`
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)))
  const v = n / 1024 ** i
  return `${decimal(v, locale, i === 0 ? 0 : v >= 100 ? 0 : digits)} ${units[i]}`
}

export function gb(n: number, locale: string, digits = 1): string {
  return `${decimal(n / 1024 ** 3, locale, digits)} GB`
}

/** 12k downloads, 1.2M — Intl's own compact notation (1,2 Mio. in German). */
export function compactNumber(n: number, locale: string): string {
  return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(n)
}

/**
 * Context windows are powers of two and people name them that way — 131072 is
 * "128k", not "131.1k". Measured token counts stay decimal.
 */
export function tokens(n: number, locale: string): string {
  if (n >= 1024 && n % 1024 === 0) return `${count(n / 1024, locale)}k`
  if (n >= 1000) {
    const k = n / 1000
    return `${decimal(k, locale, Number.isInteger(Math.round(k * 10) / 10) ? 0 : 1)}k`
  }
  return String(n)
}

export function duration(ms: number, locale: string): string {
  if (ms < 1000) return `${Math.round(ms)} ms`
  if (ms < 10_000) return `${decimal(ms / 1000, locale, 1)} s`
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`
  const m = Math.floor(ms / 60_000)
  const s = Math.round((ms % 60_000) / 1000)
  return `${m} min ${s} s`
}

/** "in 3 min", "vor 2 Std." — the browser has the phrasing for every language. */
export function relativeTime(ts: number, locale: string, now = Date.now()): string {
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'long' })
  const diff = ts - now
  const abs = Math.abs(diff)
  if (abs < 45_000) return rtf.format(0, 'second')
  if (abs < 3_600_000) return rtf.format(Math.round(diff / 60_000), 'minute')
  if (abs < 86_400_000) return rtf.format(Math.round(diff / 3_600_000), 'hour')
  const days = Math.round(diff / 86_400_000)
  if (Math.abs(days) < 7) return rtf.format(days, 'day')
  return new Date(ts).toLocaleDateString(locale)
}

export type DayBucket = 'today' | 'yesterday' | 'week' | 'month' | 'older'

/** Which heading a chat sits under in the sidebar. The label is the caller's. */
export function dayBucket(ts: number, now = Date.now()): DayBucket {
  const startOf = (x: Date): number => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const diffDays = Math.round((startOf(new Date(now)) - startOf(new Date(ts))) / 86_400_000)
  if (diffDays <= 0) return 'today'
  if (diffDays === 1) return 'yesterday'
  if (diffDays < 7) return 'week'
  if (diffDays < 30) return 'month'
  return 'older'
}

export function clockTime(ts: number, locale: string): string {
  return new Date(ts).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
}

/** Seconds left on a download, split into the two largest units. */
export function etaParts(seconds: number): { h: number; m: number; s: number } | null {
  if (!Number.isFinite(seconds) || seconds <= 0) return null
  const total = Math.round(seconds)
  return { h: Math.floor(total / 3600), m: Math.floor((total % 3600) / 60), s: total % 60 }
}
