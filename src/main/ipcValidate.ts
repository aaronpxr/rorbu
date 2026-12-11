/**
 * Patches that arrive over IPC, held to the shape of what they patch.
 *
 * `settings:patch` merged whatever it was given — a `commandTimeoutMs` sent as
 * a string, a key nothing reads — and `models:update` spread it over the
 * library entry, so a renderer bug could rewrite a model's `path`. The renderer
 * is our own bundle, so this is hygiene rather than a wall, but it is cheap,
 * and a bad value now stops here instead of in whatever reads it later.
 */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether `next` may replace `current` in the settings tree. */
function compatible(current: unknown, next: unknown): boolean {
  if (next === null) return current === null || typeof current === 'string'
  if (current === null) return typeof next === 'string'
  if (Array.isArray(current)) {
    if (!Array.isArray(next)) return false
    // A list of strings stays a list of strings.
    return !current.every((v) => typeof v === 'string') || next.every((v) => typeof v === 'string')
  }
  // `gpuLayers` and `threads` are a number or 'auto', and either may replace the other.
  if (current === 'auto') return next === 'auto' || (typeof next === 'number' && Number.isFinite(next))
  if (typeof current === 'number') return (typeof next === 'number' && Number.isFinite(next)) || next === 'auto'
  return typeof current === typeof next
}

/**
 * The part of `patch` that fits `current`: unknown keys are dropped, values of
 * the wrong type are dropped, nested sections are checked the same way.
 * `dropped` names what was left out, for the log.
 */
export function sanitizeSettingsPatch(
  current: unknown,
  patch: unknown,
  path = '',
  dropped: string[] = []
): { patch: Record<string, unknown>; dropped: string[] } {
  const out: Record<string, unknown> = {}
  if (!isPlainObject(current) || !isPlainObject(patch)) return { patch: out, dropped }
  for (const [key, value] of Object.entries(patch)) {
    const where = path ? `${path}.${key}` : key
    if (key === '__proto__' || key === 'constructor' || key === 'prototype' || !(key in current)) {
      dropped.push(where)
      continue
    }
    const existing = current[key]
    if (isPlainObject(existing)) {
      if (!isPlainObject(value)) {
        dropped.push(where)
        continue
      }
      const inner = sanitizeSettingsPatch(existing, value, where, dropped).patch
      if (Object.keys(inner).length) out[key] = inner
      continue
    }
    if (!compatible(existing, value)) {
      dropped.push(where)
      continue
    }
    out[key] = value
  }
  return { patch: out, dropped }
}

/**
 * What the renderer may change about an installed model: its display name.
 * Everything else — the path, the size, the capabilities — comes from the
 * file and the scan, not from a request.
 */
export function sanitizeModelPatch(patch: unknown): { name?: string } {
  if (!isPlainObject(patch)) return {}
  const name = typeof patch.name === 'string' ? patch.name.trim().slice(0, 120) : ''
  return name ? { name } : {}
}
