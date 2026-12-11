import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync, rmSync, existsSync, mkdirSync, renameSync } from 'node:fs'
import { join, dirname } from 'node:path'
import type { DesignFile, DesignMessage, DesignProgress, DesignProject, DesignSummary, DesignVersion } from '@shared/types'
import { paths } from '../paths'
import { assertStoreId, isStoreId } from '../store/jsonStore'
import { engine } from '../engine/manager'
import { models } from '../models/registry'
import { settings } from '../store/settings'
import { stripPreviewCsp, withPreviewCsp } from '@shared/preview'
import { nextVersion, resolveVersion } from '@shared/design'
import {
  DESIGN_PLAN_SCHEMA,
  applyEdits,
  extractJson,
  guessLanguage,
  isPortableName,
  mergeParsed,
  parseEdits,
  parsePlan,
  parseLoose,
  renderPlan,
  revisionFit,
  type DesignPlan,
  type RevisionFit
} from '@core/design/parse'
import { resolveExportPath } from './exportPath'
import { tightenSchema } from '@core/engine/structured'
import { keepAwake } from '../power'

/**
 * How much of the current page goes back into the prompt.
 *
 * Iterating on a design means the model has to see what it is changing, and that
 * costs context — roughly a token per four characters. On an 8k window a page
 * this size already takes a quarter of it, which is why the budget below warns
 * rather than silently truncating the reply.
 */
const MAX_PAGE_CHARS = 24_000

/** Every version carries a whole HTML document, so the history needs a ceiling. */
const VERSION_LIMIT = 40
const MESSAGE_LIMIT = 120

/**
 * The planning pass.
 *
 * Short strings, no escaping, nothing long to hold together — a shape a 3B model
 * manages. This is the one place a schema earns its keep here.
 */
const PLAN_PROMPT = `You are Rorbu's design agent, deciding what to build before you build it.

Reply with a single JSON object describing the page you are about to write. Be specific and
opinionated — this plan is the brief you will hand yourself in a moment.

- "sections" is the actual structure, top to bottom, named: not "content" but "Hero with the
  headline and one call to action", "Three pricing tiers, the middle one raised".
- "palette" names real hex values you intend to use, and says what the accent is for.
- "typography" names the font stacks and the size scale you will hold to.
- "interactions" is what must genuinely work when clicked or hovered — a toggle, tabs, an
  accordion — not decoration.
- "changes" is only for a revision: list exactly what to change about the page you are shown,
  and nothing else. Leave it empty when there is no current page.

A page needs enough sections to be a real page. Three is a minimum, not a target.`

/**
 * The build pass.
 *
 * Fenced blocks, not JSON. A whole HTML document inside a JSON string means
 * escaping every quote and newline in several thousand characters, which is the
 * hardest possible encoding and exactly where small models came apart. The
 * tolerant parser reads either, so this asks for the easy one.
 */
const SYSTEM_PROMPT = `You are Rorbu's design agent. You turn a brief into a real, working interface — a page someone could ship, not a sketch of one.

Reply in exactly this shape.

First one or two sentences saying what you built or changed. Then the page, in a fenced block tagged html:

\`\`\`html
<!DOCTYPE html>
…the whole document…
\`\`\`

Then two to four React/CSS files, each in its own fenced block with the filename on the fence line:

\`\`\`tsx Pricing.tsx
export function Pricing() { … }
\`\`\`

\`\`\`css tokens.css
:root { … }
\`\`\`

What the page has to be:
- One self-contained document starting with <!DOCTYPE html>, all CSS in a <style> tag.
- No network of any kind: no CDN links, no web fonts, no remote images. System font stacks,
  CSS gradients and inline SVG are how you get visual interest without them.
- Every section from the plan, actually built out. A hero is a headline, a subhead, a call to
  action and something to look at — not an <h1> alone.
- Real copy. Write the actual words a company would ship. Never "Lorem ipsum", never
  "Feature one", never a comment saying the rest goes here.
- A considered palette and a real type scale, held to throughout. Deliberate spacing.
- States that exist: hover, focus, active. A focus ring that is visible.
- Responsive: it must hold together at 380px as well as at 1400px.
- Interactive things genuinely work, with a small inline <script>.

What the files have to be:
- The same interface as clean React components, plus a CSS token file, so the work can be
  lifted into a codebase. Two to four of them.

Write the page in full, every time. When you are changing an existing page, output the
complete updated document — not a fragment, not a diff, not "unchanged sections omitted".
Never abbreviate with a comment like "rest of the markup here": a truncated page renders as a
broken page.`

/**
 * The build pass for a revision that does not fit the window as a rewrite.
 *
 * SEARCH/REPLACE rather than a diff format: a model can copy lines it can see,
 * and it cannot reliably count them, which is what a unified diff's line
 * numbers ask of it. The components are left as they are in this mode.
 */
const EDIT_PROMPT = `You are Rorbu's design agent, revising a page that is too long to write out again in full.

Reply in exactly this shape. First one or two sentences saying what you changed. Then one block per
change, in the order they appear in the page:

<<<<<<< SEARCH
lines copied exactly from the current page
=======
what those lines become
>>>>>>> REPLACE

How the edits have to be:
- SEARCH is copied character for character from the page you are shown, and matches it in exactly
  one place. Take a few lines, enough to be unique, not a whole section.
- To add something, SEARCH for the line it goes after and repeat that line in REPLACE, followed by
  the new markup. To remove something, leave REPLACE empty.
- Keep each edit small; several small edits are better than one large one.
- Only the edits: do not write the whole page and do not write React files.
- The page stays what it was: no network of any kind (no CDN links, no web fonts, no remote images),
  real copy, visible focus states, and it must hold together at 380px as well as at 1400px.`

function file(id: string): string {
  return join(paths.designs, `${assertStoreId(id, 'design')}.json`)
}

/**
 * Belt and braces. The regexes below strip the obvious remote references so the
 * page reads cleanly in the Code tab, but they are pattern matching on HTML and
 * will always miss something. `withPreviewCsp` is what actually holds.
 */
function sanitiseHtml(html: string): string {
  const stripped = html
    .replace(/<link\b[^>]*rel=["']?stylesheet["']?[^>]*>/gi, '')
    .replace(/<script\b[^>]*\bsrc=["'][^"']*["'][^>]*>\s*<\/script>/gi, '')
    .replace(/@import\s+url\([^)]*\);?/gi, '')
    .replace(/(src|href)=["']https?:\/\/[^"']*["']/gi, '$1="#"')
  return withPreviewCsp(stripped)
}

/**
 * What to say while the reply is still arriving.
 *
 * The model writes prose, then the document, then the component files, so the
 * shape of what has arrived so far is a usable progress report. Counting the
 * sections it has closed is better still: on a slow local model the difference
 * between "still going" and "four sections in" is the difference between waiting
 * and wondering whether it hung.
 */
export function describeProgress(content: string, tokens: number, mode: RevisionFit['mode']): DesignProgress {
  // Keys, not words: the phases used to go out as German phrases ("Seite · 3
  // Abschnitte") that the renderer matched with regexes to translate back.
  if (mode === 'edits') {
    const done = (content.match(/>{5,}[ \t]*REPLACE/g) ?? []).length
    return done ? { phase: 'editsDone', count: done, tokens } : { phase: 'edits', tokens }
  }
  const lower = content.toLowerCase()
  if (/```(tsx|jsx|css|ts|js)/.test(lower)) return { phase: 'components', tokens }
  if (lower.includes('</html>')) return { phase: 'pageDone', tokens }
  if (lower.includes('<!doctype html') || lower.includes('```html')) {
    const sections = (content.match(/<\/(section|header|footer|main|nav|article)>/gi) ?? []).length
    return sections ? { phase: 'pageSections', count: sections, tokens } : { phase: 'page', tokens }
  }
  return { phase: 'plan', tokens }
}

const FALLBACK_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:#161826;color:#9397ab;font:14px/1.6 system-ui,-apple-system,sans-serif}
.wrap{height:100%;display:grid;place-items:center;text-align:center;padding:40px}
h1{color:#e9e9ed;font-size:16px;font-weight:500;margin:0 0 8px}
</style></head><body><div class="wrap"><div><h1>Nothing rendered yet</h1>
<p>Describe what you want in the panel on the left.</p></div></div></body></html>`

function toSummary(project: DesignProject): DesignSummary {
  return {
    id: project.id,
    name: project.name,
    currentVersion: project.currentVersion,
    versionCount: project.versions.length,
    messageCount: project.messages.length,
    createdAt: project.createdAt,
    updatedAt: project.updatedAt
  }
}

class DesignService extends EventEmitter {
  private cache = new Map<string, DesignProject>()
  private running = new Map<string, AbortController>()

  list(): DesignSummary[] {
    const out: DesignSummary[] = []
    for (const name of readdirSync(paths.designs)) {
      if (!name.endsWith('.json')) continue
      const id = name.replace(/\.json$/, '')
      if (!isStoreId(id)) continue
      const project = this.get(id)
      if (project) out.push(toSummary(project))
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  get(id: string): DesignProject | null {
    const cached = this.cache.get(id)
    if (cached) return cached
    if (!existsSync(file(id))) return null
    try {
      const project = JSON.parse(readFileSync(file(id), 'utf8')) as DesignProject
      this.cache.set(id, project)
      return project
    } catch {
      return null
    }
  }

  private save(project: DesignProject): DesignProject {
    const next = { ...project, updatedAt: Date.now() }
    this.cache.set(next.id, next)
    const tmp = `${file(next.id)}.tmp`
    writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8')
    renameSync(tmp, file(next.id))
    this.emit('changed', next.id)
    return next
  }

  create(name = 'Untitled design'): DesignProject {
    const now = Date.now()
    return this.save({
      id: randomUUID(),
      name,
      currentVersion: 0,
      versions: [{ version: 0, files: [], html: FALLBACK_HTML, createdAt: now, summary: 'Empty canvas' }],
      messages: [],
      createdAt: now,
      updatedAt: now
    })
  }

  rename(id: string, name: string): DesignProject | null {
    const project = this.get(id)
    if (!project) return null
    return this.save({ ...project, name: name.trim().slice(0, 80) || project.name })
  }

  remove(id: string): boolean {
    this.cache.delete(id)
    try {
      rmSync(file(id), { force: true })
      this.emit('changed', id)
      return true
    } catch {
      return false
    }
  }

  stop(id: string): void {
    this.running.get(id)?.abort()
    this.running.delete(id)
  }

  revert(id: string, version: number): DesignProject | null {
    const project = this.get(id)
    if (!project) return null
    if (!project.versions.some((v) => v.version === version)) return null
    return this.save({ ...project, currentVersion: version })
  }

  currentVersion(project: DesignProject): DesignVersion {
    return resolveVersion(project.versions, project.currentVersion) ?? project.versions[project.versions.length - 1]
  }

  /**
   * How many tokens the build pass may spend, given what the prompt already
   * costs and what the window holds.
   *
   * It used to be a flat `max(4096, …)`, which is not enough for a page anyone
   * would call designed — a real document runs 8-15 KB before the components,
   * and the reply simply stopped mid-markup. Worse, iterating needs the current
   * page *in* the prompt, so the room left over shrinks exactly when the task
   * gets bigger.
   */
  private outputBudget(promptChars: number): { maxTokens: number; contextLength: number; tight: boolean } {
    const contextLength = engine.state.contextLength || settings.get().inference.contextLength
    const promptTokens = Math.ceil(promptChars / 3.6)
    // A margin for the chat template and the tokeniser disagreeing with us.
    const room = contextLength - promptTokens - 512
    const wanted = Math.max(8192, settings.get().inference.maxTokens)
    const maxTokens = Math.max(1024, Math.min(wanted, room))
    return { maxTokens, contextLength, tight: maxTokens < 3000 }
  }

  /**
   * Decides the shape of the page before writing it.
   *
   * Cheap — a few hundred short tokens — and the one part of a design reply that
   * a schema genuinely suits: flat strings, no escaping, nothing long to hold
   * together. Failure is not fatal; the build pass simply goes in without one.
   */
  private async makePlan(
    brief: string,
    history: string,
    currentPage: string,
    hasPage: boolean,
    modelId: string | null | undefined,
    signal: AbortSignal
  ): Promise<DesignPlan | null> {
    try {
      const res = await engine.completeOnce({
        modelId,
        messages: [
          { role: 'system', content: PLAN_PROMPT },
          {
            role: 'user',
            content: [
              `Brief: ${brief}`,
              history ? `\nEarlier in this design:\n${history}` : '',
              hasPage
                ? `\n${currentPage}\n\nThis is a revision. Fill "changes" with exactly what to change, and leave the rest describing the page as it should end up.`
                : '\nThere is no page yet; this is the first version.'
            ]
              .filter(Boolean)
              .join('\n')
          }
        ],
        temperature: 0.4,
        maxTokens: 900,
        thinking: false,
        responseFormat:
          settings.get().inference.structuredOutput && engine.supportsStructuredOutput()
            ? { name: 'rorbu_design_plan', schema: tightenSchema(DESIGN_PLAN_SCHEMA) }
            : undefined,
        signal
      })
      return parsePlan(res.content)
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw err
      // A design without a plan is worse, not broken.
      console.warn('[design] planning pass failed:', (err as Error).message)
      return null
    }
  }

  async prompt(
    id: string,
    text: string,
    modelId?: string | null,
    references: { name: string; dataUrl: string }[] = []
  ): Promise<DesignProject> {
    const project = this.get(id)
    if (!project) throw new Error('That design is gone')

    this.stop(id)
    const controller = new AbortController()
    this.running.set(id, controller)

    const withUser = this.save({
      ...project,
      messages: [...project.messages, { id: randomUUID(), role: 'user', content: text, createdAt: Date.now() }]
    })
    this.emit('working', id, true)

    const awake = keepAwake('building a design')
    try {
      const current = this.currentVersion(withUser)
      const model = modelId ? models.get(modelId) : undefined

      const history = withUser.messages
        .slice(-6)
        .map((m) => `${m.role === 'user' ? 'Brief' : 'You built'}: ${m.content}`)
        .join('\n')

      /**
       * The page the user is looking at.
       *
       * This was the whole reason revisions did nothing. The follow-up prompt
       * sent `current.files` — the React components — and never the HTML, which
       * is what the preview renders and what the brief is actually about. The
       * model was told "change it" while being shown a different artefact, so it
       * did the only thing it could: invent a fresh page, blind to the last one.
       * Two revisions in a row came back with the same summary and the same thin
       * result.
       *
       * The components go along too, but the document leads.
       */
      const hasPage = current.html.trim().length > 0 && current.html !== FALLBACK_HTML
      const showPage = (withComponents: boolean): string =>
        hasPage
          ? [
              `This is version v${current.version}, the page on screen right now:`,
              '',
              '```html',
              current.html.slice(0, MAX_PAGE_CHARS),
              current.html.length > MAX_PAGE_CHARS ? '\n<!-- … truncated for length … -->' : '',
              '```',
              withComponents && current.files.length
                ? `\nAnd its components:\n${current.files
                    .map((f) => `--- ${f.path} ---\n${f.content.slice(0, 2500)}`)
                    .join('\n\n')}`
                : ''
            ]
              .filter(Boolean)
              .join('\n')
          : ''

      /* ------------------------------------------------------------- fit */

      /**
       * Decided before the plan pass, so a revision the window cannot hold
       * says so at once instead of after minutes of generating half a page.
       */
      const brief = text.length + history.length + 200
      const fit = revisionFit(
        engine.state.contextLength || settings.get().inference.contextLength,
        SYSTEM_PROMPT.length + brief + showPage(true).length,
        EDIT_PROMPT.length + brief + showPage(false).length,
        hasPage ? Math.min(current.html.length, MAX_PAGE_CHARS) : 0
      )
      if (fit.mode === 'too-large') {
        throw new Error(
          `This page is too large to revise in a ${fit.contextLength}-token context window: the page alone is about ` +
            `${fit.pageTokens} tokens, and the model has to read it before it can change it. ` +
            'Raise Settings → Inference → Context length (16k or more) and reload the model.'
        )
      }
      const currentPage = showPage(fit.mode === 'full')

      /* ------------------------------------------------------------ plan */

      this.emit('progress', id, { phase: 'plan', tokens: 0 } satisfies DesignProgress)
      const plan = await this.makePlan(text, history, currentPage, hasPage, modelId, controller.signal)
      if (plan) {
        this.emit('progress', id, (plan.changes.length
          ? { phase: 'changesPlanned', count: plan.changes.length, tokens: 0 }
          : { phase: 'sectionsPlanned', count: plan.sections.length, tokens: 0 }) satisfies DesignProgress)
      }

      const editing = fit.mode === 'edits'
      const systemPrompt = editing ? EDIT_PROMPT : SYSTEM_PROMPT
      const userContent = [
        `Brief: ${text}`,
        history ? `\nEarlier in this design:\n${history}` : '',
        currentPage ? `\n${currentPage}` : '\nThis is the first version; there is no page yet.',
        plan ? `\nYour plan for this pass:\n${renderPlan(plan)}` : '',
        editing
          ? '\nReply with SEARCH/REPLACE edits against the page above — it is too long to write out again in this context window. Copy every SEARCH exactly from it.'
          : hasPage
            ? '\nRewrite the document in full with those changes applied. Everything you are not changing must still be there — a shorter page than the one above is a regression, not a revision.'
            : '\nBuild it.'
      ]
        .filter(Boolean)
        .join('\n')

      // Reference images only help a model that can actually see them.
      const canSee = model?.capabilities.includes('vision') ?? false
      const usable = canSee ? references : []
      const userMessage = usable.length
        ? {
            role: 'user' as const,
            content: [
              { type: 'text', text: `${userContent}\n\nMatch the look of the reference image${usable.length === 1 ? '' : 's'}.` },
              ...usable.map((r) => ({ type: 'image_url', image_url: { url: r.dataUrl } }))
            ]
          }
        : {
            role: 'user' as const,
            content:
              references.length && !canSee
                ? `${userContent}\n\n(${references.length} reference image${references.length === 1 ? '' : 's'} attached, but the loaded model can't read images — describe the look in words instead.)`
                : userContent
          }

      /**
       * Streamed, not `completeOnce`.
       *
       * A whole HTML document at twenty tokens a second is several minutes, and
       * the panel showed nothing but a spinner for all of it — the slowest of
       * the three workspaces was the one that never said anything. The reply is
       * still parsed in one go at the end; what changes is that the wait is
       * visible while it happens.
       */
      let content = ''
      let approxTokens = 0
      let finishReason = 'stop'
      const budget = this.outputBudget(systemPrompt.length + userContent.length)

      for await (const event of engine.chat({
        modelId,
        messages: [{ role: 'system', content: systemPrompt }, userMessage],
        temperature: 0.6,
        // No schema here on purpose: this pass asks for fenced blocks, and a
        // response_format would force the document back into a JSON string.
        maxTokens: budget.maxTokens,
        signal: controller.signal
      })) {
        if (event.type === 'content') {
          content += event.delta
          approxTokens += Math.max(1, Math.round(event.delta.length / 4))
          this.emit('progress', id, describeProgress(content, approxTokens, fit.mode))
        } else if (event.type === 'usage' && event.completionTokens) {
          approxTokens = event.completionTokens
        } else if (event.type === 'done') {
          finishReason = event.finishReason
        }
      }

      /**
       * A reply that ran out of room is half a page, and the tolerant parser
       * will happily salvage that half and save it as a new version — replacing
       * a working design with a broken one and calling it progress.
       */
      if (finishReason === 'length') {
        throw new Error(
          budget.tight
            ? `Die Antwort wurde abgeschnitten: das Kontextfenster (${budget.contextLength} Token) ist zu klein, um diese Seite zu überarbeiten. ` +
              'Erhöhe es unter Einstellungen → Inference → Context length und lade das Modell neu.'
            : 'Die Antwort wurde abgeschnitten, bevor die Seite fertig war. Bitte einen kleineren Schritt, oder erhöhe „Max response tokens“.'
        )
      }

      /**
       * Edits are applied to the page as it is stored, not as it was shown:
       * past `MAX_PAGE_CHARS` the prompt only had the start of it, and the
       * rest has to survive. A model that wrote the whole page anyway, and was
       * not cut off doing it, falls through to the ordinary parse below.
       */
      const patch = editing ? parseEdits(content) : null
      if (patch?.edits.length) {
        const applied = applyEdits(current.html, patch.edits)
        if ('failed' in applied) {
          throw new Error(
            `Edit ${applied.failed + 1} of ${patch.edits.length} ` +
              (applied.reason === 'ambiguous' ? 'matches the page in more than one place' : 'does not match the page') +
              ', so none were applied and the page is unchanged. Try again, or ask for a smaller change.'
          )
        }
        return this.saveVersion(withUser, text, {
          html: sanitiseHtml(applied.html),
          files: current.files,
          summary: patch.summary
        })
      }

      const parsed = mergeParsed(extractJson(content), parseLoose(content))
      const hasHtml = typeof parsed?.html === 'string' && parsed.html.trim().length > 0
      const hasFiles = Array.isArray(parsed?.files) && parsed.files.length > 0
      if (!parsed || (!hasHtml && !hasFiles)) {
        throw new Error('The model did not return a usable design. Try a shorter brief, or a bigger model.')
      }

      const html = sanitiseHtml(String(parsed.html ?? '')) || current.html
      const rawFiles = Array.isArray(parsed.files) ? (parsed.files as Record<string, unknown>[]) : []
      const files: DesignFile[] = rawFiles
        .filter((f) => typeof f.path === 'string' && typeof f.content === 'string')
        .map((f) => ({
          path: String(f.path),
          content: String(f.content),
          language: (String(f.language ?? '').toLowerCase() || guessLanguage(String(f.path))) as DesignFile['language']
        }))

      return this.saveVersion(withUser, text, {
        html,
        files: files.length ? files : current.files,
        summary: String(parsed.summary ?? 'Updated the design')
      })
    } catch (err) {
      const aborted = controller.signal.aborted
      const message = aborted ? 'Stopped.' : (err as Error).message
      // The design can be deleted while the model is still working on it.
      const latest = this.get(id)
      if (!latest) throw new Error(message, { cause: err })
      return this.save({
        ...latest,
        messages: [
          ...latest.messages,
          { id: randomUUID(), role: 'assistant', content: message, createdAt: Date.now() }
        ]
      })
    } finally {
      awake()
      this.running.delete(id)
      this.emit('working', id, false)
    }
  }

  /** Adds a finished revision as the newest version and selects it. */
  private saveVersion(
    project: DesignProject,
    brief: string,
    result: { html: string; files: DesignFile[]; summary: string }
  ): DesignProject {
    const version: DesignVersion = {
      // Counted from the highest version there is, not from the selected one:
      // after a revert those are different numbers, and using the selected one
      // wrote a second version under a number the history already held.
      version: nextVersion(project.versions),
      files: result.files,
      html: result.html,
      createdAt: Date.now(),
      summary: result.summary
    }

    const named =
      project.name === 'Untitled design'
        ? brief.replace(/\s+/g, ' ').trim().slice(0, 42) || project.name
        : project.name

    return this.save({
      ...project,
      name: named,
      currentVersion: version.version,
      versions: [...project.versions, version].slice(-VERSION_LIMIT),
      messages: [
        ...project.messages,
        {
          id: randomUUID(),
          role: 'assistant',
          content: version.summary,
          version: version.version,
          files: version.files.map((f) => f.path),
          createdAt: Date.now()
        } satisfies DesignMessage
      ].slice(-MESSAGE_LIMIT)
    })
  }

  exportTo(id: string, dir: string): string[] {
    const project = this.get(id)
    if (!project) throw new Error('That design is gone')
    const version = this.currentVersion(project)
    const written: string[] = []

    // The folder is named after the design, and a design called "Aux" or "Con"
    // is a folder Windows will not create.
    const name = project.name.replace(/[^a-zA-Z0-9 _-]/g, '').trim() || 'design'
    const target = join(dir, isPortableName(name) ? name : `${name} design`)
    mkdirSync(target, { recursive: true })

    const indexPath = join(target, 'index.html')
    writeFileSync(indexPath, stripPreviewCsp(version.html), 'utf8')
    written.push(indexPath)

    const skipped: string[] = []
    for (const f of version.files) {
      const out = resolveExportPath(target, f.path)
      if (!out) {
        skipped.push(f.path)
        continue
      }
      mkdirSync(dirname(out), { recursive: true })
      writeFileSync(out, f.content, 'utf8')
      written.push(out)
    }
    if (skipped.length) {
      console.warn(`[design] refused to export outside ${target}:`, skipped.join(', '))
    }
    return written
  }
}



export const design = new DesignService()
