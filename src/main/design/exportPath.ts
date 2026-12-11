import { isAbsolute, relative, resolve } from 'node:path'
import { isPortableName } from '@core/design/parse'

// Apart from the rest of the reply parsing (packages/core/src/design/parse.ts)
// because it resolves real paths: what may be written where is a question for
// the platform that does the writing.

/**
 * Where a design file may be written inside an export folder, or null.
 *
 * File paths inside a design are written by the model, so they cannot be
 * trusted to stay in the target — `../../.zshrc` is one hallucinated path away.
 * Resolve against the target and drop anything that lands outside it, rather
 * than writing generated content over the user's files. A name only some
 * platforms can hold is dropped too, on every platform, so an export comes out
 * the same wherever it is made and wherever it is opened later.
 */
export function resolveExportPath(target: string, candidate: string): string | null {
  const cleaned = candidate.trim().split('\\').join('/')
  if (!cleaned || isAbsolute(cleaned) || /^[a-zA-Z]:/.test(cleaned)) return null
  // Checked on what the model wrote, before `resolve` can tidy a trailing dot
  // or space away on Windows and hide it.
  if (!cleaned.split('/').every((s) => !s || s === '.' || s === '..' || isPortableName(s))) return null
  const root = resolve(target)
  const out = resolve(root, cleaned)
  const rel = relative(root, out)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return out
}
