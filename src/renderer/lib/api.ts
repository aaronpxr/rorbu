import type { RorbuApi } from '../../preload/index'
import { i18n } from '../i18n'

declare global {
  interface Window {
    rorbu: RorbuApi
  }
}

export const api: RorbuApi = window.rorbu

/**
 * What a failure says to a person, rather than to a developer.
 *
 * Toasts showed the raw message: "fetch failed", "terminated", "HTTP 401",
 * "ENOSPC: no space left on device, write". The ones that are really one of a
 * handful of situations get a sentence that says what happened and what to
 * try; anything else keeps its own text, minus the IPC wrapping.
 */
export function friendlyError(raw: string): string {
  const message = raw.replace(/^Error invoking remote method '[^']+':\s*/, '').replace(/^(Error|TypeError):\s*/, '')
  const rules: [RegExp, 'diskFull' | 'permission' | 'notFound' | 'refused' | 'network' | 'interrupted' | 'unauthorized' | 'timeout'][] = [
    [/ENOSPC|no space left/i, 'diskFull'],
    [/EACCES|EPERM|permission denied|operation not permitted/i, 'permission'],
    [/ENOENT|no such file or directory/i, 'notFound'],
    [/ECONNREFUSED/i, 'refused'],
    [/^fetch failed$|ENOTFOUND|EAI_AGAIN|getaddrinfo|network ?error/i, 'network'],
    [/^terminated$|ECONNRESET|socket hang up|other side closed/i, 'interrupted'],
    [/\bHTTP 40[13]\b|\b40[13] (Unauthorized|Forbidden)\b/i, 'unauthorized'],
    [/ETIMEDOUT|timed? ?out/i, 'timeout']
  ]
  for (const [pattern, key] of rules) if (pattern.test(message)) return i18n.t(`common:errors.${key}`)
  return message
}

/** Everything that can fail does; this keeps call sites from repeating try/catch. */
export async function attempt<T>(fn: () => Promise<T>, onError?: (message: string) => void): Promise<T | null> {
  try {
    return await fn()
  } catch (err) {
    onError?.(friendlyError((err as Error).message))
    return null
  }
}
