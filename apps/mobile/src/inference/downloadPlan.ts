/**
 * Decisions around a model download, kept apart from the file-system calls so
 * they can be tested: is it already there, can it resume, is there room.
 */

/** Space left free after the download, so the phone does not run itself full. */
export const DISK_RESERVE_BYTES = 1024 ** 3

export interface DownloadSituation {
  sizeBytes: number
  /** Size of the finished file if it exists, else null. */
  finishedBytes: number | null
  /** Bytes already fetched by a paused download that has resume data, else null. */
  pausedBytes: number | null
  freeBytes: number
}

export type DownloadPlan =
  | { action: 'done' }
  | { action: 'start' }
  | { action: 'resume'; fromBytes: number }
  | { action: 'no_space'; needBytes: number; freeBytes: number }

export function planDownload(s: DownloadSituation): DownloadPlan {
  if (s.finishedBytes !== null && s.finishedBytes === s.sizeBytes) return { action: 'done' }
  // A finished file of the wrong size is a truncated or replaced download;
  // it is deleted and fetched again rather than loaded and crashed on.
  const resumable = s.pausedBytes !== null && s.pausedBytes > 0 && s.pausedBytes < s.sizeBytes
  const remaining = resumable ? s.sizeBytes - (s.pausedBytes as number) : s.sizeBytes
  const needBytes = remaining + DISK_RESERVE_BYTES
  if (s.freeBytes < needBytes) return { action: 'no_space', needBytes, freeBytes: s.freeBytes }
  return resumable ? { action: 'resume', fromBytes: s.pausedBytes as number } : { action: 'start' }
}

/** "1.2 GB" / "850 MB" — decimal units, as the stores and file managers show sizes. */
export function formatBytes(bytes: number, locale?: string): string {
  const fmt = (n: number, digits: number) => n.toLocaleString(locale, { maximumFractionDigits: digits })
  if (bytes >= 1e9) return `${fmt(bytes / 1e9, 1)} GB`
  if (bytes >= 1e6) return `${fmt(bytes / 1e6, 0)} MB`
  if (bytes >= 1e3) return `${fmt(bytes / 1e3, 0)} KB`
  return `${bytes} B`
}
