import { statfsSync } from 'node:fs'
import type { Writable } from 'node:stream'

/**
 * Waits for a full write buffer to drain.
 *
 * Waiting on 'drain' alone hung for good once the disk filled up: a stream that
 * failed with ENOSPC never drains, so the download sat at its last percentage,
 * Cancel waited on it forever, and the half-written file stayed behind. This
 * settles on the error, or on an abort, as well.
 */
export function drained(writer: Writable, signal?: AbortSignal): Promise<void> {
  if (writer.errored) return Promise.reject(writer.errored)
  return new Promise<void>((resolve, reject) => {
    const settle = (err?: Error): void => {
      writer.off('drain', onDrain)
      writer.off('error', onError)
      signal?.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve()
    }
    const onDrain = (): void => settle()
    const onError = (err: Error): void => settle(err)
    const onAbort = (): void => settle(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
    writer.once('drain', onDrain)
    writer.once('error', onError)
    if (signal?.aborted) onAbort()
    else signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Bytes free for this user on the volume holding `dir`, or null when unknown. */
export function freeBytes(dir: string): number | null {
  try {
    const s = statfsSync(dir)
    return Number(s.bavail) * Number(s.bsize)
  } catch {
    return null
  }
}

/** Head room kept free beyond what a download needs. */
export const SPACE_MARGIN_BYTES = 1024 ** 3
