import type { DesignFile } from '../shared/types'

/**
 * Parsing for design-agent replies. Kept free of Electron imports so the
 * tolerant paths can be tested against the shapes small models actually emit.
 */

export function guessLanguage(path: string): DesignFile['language'] {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  if (ext === 'tsx' || ext === 'jsx' || ext === 'css' || ext === 'html' || ext === 'ts' || ext === 'js' || ext === 'json') {
    return ext as DesignFile['language']
  }
  return 'tsx'
}

export function extractJson(text: string): Record<string, unknown> | null {
  // Only a fence that actually holds JSON counts — a reply can carry an ```html
  // block, and reading that as the payload loses everything.
  const tagged = /```json\s*([\s\S]*?)```/i.exec(text)
  let source = text
  if (tagged) source = tagged[1]
  else {
    const anyFence = /```[a-zA-Z0-9_+-]*[^\S\n]*[^\n]*\n([\s\S]*?)```/g
    let m: RegExpExecArray | null
    while ((m = anyFence.exec(text))) {
      if (m[1].trimStart().startsWith('{')) {
        source = m[1]
        break
      }
    }
  }
  const start = source.indexOf('{')
  const end = source.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  const slice = source.slice(start, end + 1)
  try {
    return JSON.parse(slice) as Record<string, unknown>
  } catch {
    try {
      return JSON.parse(slice.replace(/,\s*([}\]])/g, '$1')) as Record<string, unknown>
    } catch {
      return null
    }
  }
}

interface FencedBlock {
  lang: string
  info: string
  body: string
  before: string
}

function fencedBlocks(text: string): FencedBlock[] {
  const re = /```([a-zA-Z0-9_+-]*)[^\S\n]*([^\n]*)\n([\s\S]*?)```/g
  const out: FencedBlock[] = []
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    out.push({ lang: m[1].toLowerCase(), info: m[2].trim(), body: m[3], before: text.slice(last, m.index) })
    last = re.lastIndex
  }
  return out
}

/**
 * Longest extension first and a word boundary after it: with `js` ahead of
 * `json` and nothing to stop it, `data.json` on a fence line was read as
 * `data.js`, and the export wrote JSON into a file every tool parses as script.
 */
const FILENAME = /([\w.-]+\.(?:tsx|jsx|json|html|css|ts|js))\b/i

/** Filenames turn up on the fence line, in a heading above it, or in a leading comment. */
function filenameFor(block: FencedBlock): string | null {
  const fromInfo = FILENAME.exec(block.info)
  if (fromInfo) return fromInfo[1]

  const lines = block.before.split('\n').map((l) => l.trim()).filter(Boolean)
  for (const line of lines.slice(-2).reverse()) {
    const cleaned = line.replace(/[*#`>]/g, '').replace(/:$/, '').trim()
    const hit = FILENAME.exec(cleaned)
    if (hit) return hit[1]
  }

  const firstLine = block.body.split('\n')[0] ?? ''
  if (/^\s*(\/\/|\/\*|#|<!--)/.test(firstLine)) {
    const hit = FILENAME.exec(firstLine)
    if (hit) return hit[1]
  }
  return null
}

const DEFAULT_NAMES: Record<string, string> = {
  tsx: 'Component.tsx',
  jsx: 'Component.jsx',
  ts: 'component.ts',
  js: 'component.js',
  css: 'tokens.css',
  json: 'data.json'
}

function looseHtml(text: string, blocks: FencedBlock[]): string | null {
  const tagged = blocks.find((b) => b.lang === 'html')
  if (tagged) return tagged.body
  const looksLikeDoc = blocks.find((b) => /<!doctype html|<html[\s>]/i.test(b.body))
  if (looksLikeDoc) return looksLikeDoc.body
  // Some models skip the fence entirely and just emit the document.
  const raw = /<!doctype html[\s\S]*<\/html>|<html[\s\S]*<\/html>/i.exec(text)
  return raw ? raw[0] : null
}

/**
 * Fallback for models that cannot hold a whole HTML document inside a JSON
 * string. Reads the same information out of a normal fenced-block reply.
 */
export function parseLoose(text: string): Record<string, unknown> | null {
  const blocks = fencedBlocks(text)
  const html = looseHtml(text, blocks)

  const htmlBlock = blocks.find((b) => b.body === html)
  const files: { path: string; content: string; language: string }[] = []
  const used = new Set<string>()

  for (const block of blocks) {
    if (block === htmlBlock) continue
    if (!block.body.trim()) continue
    const lang = block.lang || 'txt'
    const name = filenameFor(block) ?? DEFAULT_NAMES[lang]
    if (!name || used.has(name)) continue
    used.add(name)
    files.push({ path: name, content: block.body.replace(/\n+$/, '\n'), language: guessLanguage(name) })
  }

  if (!html && !files.length) return null

  const prose = (blocks[0]?.before ?? text)
    .replace(/^#+\s.*$/gm, '')
    .replace(/[*`]/g, '')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .find((p) => p.length > 12)

  return {
    summary: prose ? prose.slice(0, 300) : 'Updated the design',
    html: html ?? '',
    files
  }
}

/** Prefer the strict result, but fill any gap from the forgiving one. */
export function mergeParsed(
  strict: Record<string, unknown> | null,
  loose: Record<string, unknown> | null
): Record<string, unknown> | null {
  if (!strict) return loose
  if (!loose) return strict
  const strictHtml = typeof strict.html === 'string' ? strict.html.trim() : ''
  const strictFiles = Array.isArray(strict.files) ? strict.files : []
  const looseFiles = Array.isArray(loose.files) ? loose.files : []
  return {
    summary: strict.summary || loose.summary,
    html: strictHtml || loose.html,
    files: strictFiles.length ? strictFiles : looseFiles
  }
}


/**
 * Names Windows reserves in every folder, with or without an extension:
 * `aux.css` or `con.ts` cannot be created there at all, and a design exported
 * on a Mac into a repository breaks the checkout on the first Windows machine.
 */
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i

/**
 * True when `segment` is a file or folder name that works on every platform.
 *
 * Besides the reserved device names: Windows drops a trailing dot or space
 * (`tokens.css.` lands on `tokens.css` and overwrites it), `:` writes an NTFS
 * alternate data stream instead of a file, and `<>"|?*` and control characters
 * are refused outright.
 */
export function isPortableName(segment: string): boolean {
  if (!segment || segment === '.' || segment === '..') return false
  if (/[. ]$/.test(segment)) return false
  // eslint-disable-next-line no-control-regex
  if (/[<>:"|?*\x00-\x1f]/.test(segment)) return false
  return !WINDOWS_RESERVED.test(segment)
}

/**
 * What the design agent decides before it writes anything.
 *
 * A small model asked to invent a page *and* write it in one pass does neither
 * well — it reaches for the shortest thing that satisfies the sentence and stops.
 * Deciding the shape first is cheap (a few hundred short tokens, a shape a 3B
 * model holds easily) and the build pass then has something to execute rather
 * than something to invent.
 *
 * The same trick the code agent has always used: plan, then do.
 */
export const DESIGN_PLAN_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    intent: {
      type: 'string',
      description: 'One sentence: what this page is for and who is looking at it'
    },
    sections: {
      type: 'array',
      minItems: 3,
      maxItems: 9,
      description: 'The blocks of the page, top to bottom, each named and described in a few words',
      items: { type: 'string' }
    },
    palette: {
      type: 'string',
      description: 'Ground, text and one accent as hex values, plus what the accent is for'
    },
    typography: {
      type: 'string',
      description: 'The font stacks and the size scale, e.g. 13/16/20/32/56'
    },
    interactions: {
      type: 'array',
      maxItems: 5,
      description: 'What actually has to work when clicked or hovered',
      items: { type: 'string' }
    },
    changes: {
      type: 'array',
      maxItems: 8,
      description:
        'For a revision: exactly what to change against the current page. Empty for a first version.',
      items: { type: 'string' }
    }
  }
}

export interface DesignPlan {
  intent: string
  sections: string[]
  palette: string
  typography: string
  interactions: string[]
  changes: string[]
}

/** Reads a plan out of whatever the model returned, with every field optional. */
export function parsePlan(text: string): DesignPlan | null {
  const raw = extractJson(text)
  if (!raw) return null
  const list = (value: unknown): string[] =>
    Array.isArray(value) ? value.map((v) => String(v).trim()).filter(Boolean).slice(0, 9) : []

  const plan: DesignPlan = {
    intent: String(raw.intent ?? '').trim(),
    sections: list(raw.sections),
    palette: String(raw.palette ?? '').trim(),
    typography: String(raw.typography ?? '').trim(),
    interactions: list(raw.interactions),
    changes: list(raw.changes)
  }
  // A plan with no sections and no changes is not a plan.
  return plan.sections.length || plan.changes.length ? plan : null
}

/** The plan as the build pass is told about it. */
export function renderPlan(plan: DesignPlan): string {
  return [
    plan.intent ? `Intent: ${plan.intent}` : '',
    plan.sections.length ? `Sections, in this order:\n${plan.sections.map((s, i) => `${i + 1}. ${s}`).join('\n')}` : '',
    plan.palette ? `Palette: ${plan.palette}` : '',
    plan.typography ? `Typography: ${plan.typography}` : '',
    plan.interactions.length ? `Must actually work: ${plan.interactions.join('; ')}` : '',
    plan.changes.length ? `Changes to make against the current page:\n${plan.changes.map((c) => `- ${c}`).join('\n')}` : ''
  ]
    .filter(Boolean)
    .join('\n')
}

/* ------------------------------------------------------- fitting the window */

/** The service's estimate; dense HTML runs a little under four characters a token. */
export const CHARS_PER_TOKEN = 3.6

/** For the chat template and the tokeniser disagreeing with the estimate. */
const TEMPLATE_MARGIN = 512

/** What the plan adds to the build prompt once it exists. */
const PLAN_ALLOWANCE = 400

/** Two to four component files and a sentence of prose, on top of the page itself. */
const COMPONENT_TOKENS = 1500

/** Below this not even a handful of small edits fits. */
const MIN_EDIT_TOKENS = 700

export interface RevisionFit {
  /** `full` rewrites the page, `edits` patches it, `too-large` cannot be done in this window. */
  mode: 'full' | 'edits' | 'too-large'
  contextLength: number
  /** Tokens the page alone costs, once to read it and again to write it out. */
  pageTokens: number
  /** Room left for the reply in the mode chosen (or in the edit prompt, when nothing fits). */
  room: number
}

/**
 * Whether a revision fits the context window, and how.
 *
 * A revision has to show the model the page and then have it write the page
 * out again, so the page costs its length twice. On an 8k window a real page
 * (~5 400 tokens) leaves ~1 900 for the reply — not enough to repeat it — and
 * the build ran for minutes before ending in "the reply was cut off". Decided
 * up front instead: a full rewrite when it fits; otherwise edits against the
 * page, which only cost what changes (and the edit prompt leaves the
 * components out); otherwise a clear refusal before anything runs.
 *
 * `fullPromptChars` and `editPromptChars` are the whole prompt for each mode;
 * `pageChars` is 0 for a first version, which has nothing to repeat.
 */
export function revisionFit(
  contextLength: number,
  fullPromptChars: number,
  editPromptChars: number,
  pageChars: number
): RevisionFit {
  const tokens = (chars: number): number => Math.ceil(chars / CHARS_PER_TOKEN)
  const roomFor = (promptChars: number): number => contextLength - tokens(promptChars) - TEMPLATE_MARGIN - PLAN_ALLOWANCE
  const pageTokens = tokens(pageChars)
  const full = roomFor(fullPromptChars)
  // A rewrite tends to come back a little longer than what it rewrites.
  if (!pageChars || full >= Math.ceil(pageTokens * 1.1) + COMPONENT_TOKENS) {
    return { mode: 'full', contextLength, pageTokens, room: full }
  }
  const edits = roomFor(editPromptChars)
  return { mode: edits >= MIN_EDIT_TOKENS ? 'edits' : 'too-large', contextLength, pageTokens, room: edits }
}

export interface PageEdit {
  search: string
  replace: string
}

const EDIT_BLOCK = /<{5,}[ \t]*SEARCH[^\n]*\n([\s\S]*?)\n?={5,}[ \t]*\n([\s\S]*?)\n?>{5,}[ \t]*REPLACE/g

/**
 * Reads SEARCH/REPLACE edits out of a reply, with the prose ahead of them as
 * the summary. The blocks are found wherever they are — inside an ```edit
 * fence, an ```html one, or none — because small models disagree about that
 * part and agree well enough about the markers.
 */
export function parseEdits(text: string): { summary: string; edits: PageEdit[] } {
  const edits: PageEdit[] = []
  let first = -1
  let m: RegExpExecArray | null
  EDIT_BLOCK.lastIndex = 0
  while ((m = EDIT_BLOCK.exec(text))) {
    if (first === -1) first = m.index
    edits.push({ search: m[1], replace: m[2] })
  }
  const prose = (first === -1 ? text : text.slice(0, first))
    .replace(/```[a-zA-Z]*\s*$/, '')
    .replace(/[*`#]/g, '')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .find((p) => p.length > 12)
  return { summary: prose ? prose.slice(0, 300) : 'Updated the design', edits }
}

/**
 * Applies edits in order, all or nothing.
 *
 * A SEARCH has to match exactly once. Failing that, it may match once line by
 * line with indentation ignored — the commonest way a model misquotes HTML.
 * Anything else (no match, or several) fails the whole set: applying half a
 * revision can leave an opening tag without its closing one, and the page on
 * screen is better left as it was than replaced with that.
 */
export function applyEdits(
  html: string,
  edits: PageEdit[]
): { html: string } | { failed: number; reason: 'missing' | 'ambiguous' } {
  let page = html
  for (let i = 0; i < edits.length; i++) {
    const { search, replace } = edits[i]
    if (!search.trim()) return { failed: i, reason: 'missing' }

    const at = page.indexOf(search)
    if (at !== -1) {
      if (page.indexOf(search, at + 1) !== -1) return { failed: i, reason: 'ambiguous' }
      page = page.slice(0, at) + replace + page.slice(at + search.length)
      continue
    }

    const wanted = search.split('\n').map((l) => l.trim())
    while (wanted.length && !wanted[0]) wanted.shift()
    while (wanted.length && !wanted[wanted.length - 1]) wanted.pop()
    const lines = page.split('\n')
    const trimmed = lines.map((l) => l.trim())
    const hits: number[] = []
    for (let start = 0; start + wanted.length <= lines.length; start++) {
      if (wanted.every((w, j) => trimmed[start + j] === w)) hits.push(start)
    }
    if (hits.length !== 1) return { failed: i, reason: hits.length ? 'ambiguous' : 'missing' }
    lines.splice(hits[0], wanted.length, ...replace.split('\n'))
    page = lines.join('\n')
  }
  return { html: page }
}
