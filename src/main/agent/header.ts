import { estimateTokens } from '@core/engine/context'

/**
 * The project header: the second message of every agent session, and the one
 * part of the transcript trimming never touches.
 *
 * It held the tree outline (up to 400 lines), up to three project files at
 * 4000 characters each and the toolchain report, uncapped. Measured on this
 * repository that was ~2700 tokens; on a larger project 6–7k. At a 4096 window
 * the first request was already bigger than the room left for a prompt, and at
 * 8192 a big project did the same — the run failed with "exceeds the available
 * context size" before it had started (checkup M5). Now it gets a share of the
 * window, and the docs give way before the outline does: the outline is what
 * the agent finds its way around with.
 */

/** Of the context window, the most the header may take. */
export const HEADER_SHARE = 0.3

export interface HeaderParts {
  projectPath: string
  outline: string
  docs: string
  environment: string
}

function render(parts: HeaderParts): string {
  return [
    `Project: ${parts.projectPath}`,
    'Project tree:',
    parts.outline,
    parts.docs ? `\nProject docs:\n${parts.docs}` : '',
    parts.environment ? `\nEnvironment:\n${parts.environment}` : ''
  ]
    .filter(Boolean)
    .join('\n')
}

/** The first `maxChars` of a text, cut at a line end, with a note when it was cut. */
function cutLines(text: string, maxChars: number, note: string): string {
  if (text.length <= maxChars) return text
  if (maxChars < 80) return ''
  const slice = text.slice(0, maxChars)
  const end = slice.lastIndexOf('\n')
  return `${end > 0 ? slice.slice(0, end) : slice}\n${note}`
}

export function projectHeader(parts: HeaderParts, maxTokens: number): string {
  const full = render(parts)
  if (estimateTokens(full) <= maxTokens) return full

  const budgetChars = Math.floor(maxTokens * 3.6)
  const fixed = render({ ...parts, outline: '', docs: '' }).length + 64
  const room = Math.max(0, budgetChars - fixed)

  // The outline keeps up to two thirds of what there is; the docs get the rest,
  // and whatever the outline did not need.
  const outline = cutLines(parts.outline, Math.floor(room * (parts.docs ? 2 / 3 : 1)), '… (truncated to fit the context window)')
  const docs = cutLines(parts.docs, room - outline.length, '[… project docs cut to fit the context window]')
  return render({ ...parts, outline, docs })
}
