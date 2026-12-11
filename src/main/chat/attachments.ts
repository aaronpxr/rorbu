import { readFileSync, statSync, copyFileSync, existsSync, writeFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Attachment } from '@shared/types'
import { paths } from '../paths'
import { estimateTokens } from '@core/engine/context'

const TEXT_EXT = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.yaml', '.yml', '.toml', '.ini',
  '.log', '.xml', '.html', '.htm', '.css', '.scss', '.js', '.jsx', '.ts', '.tsx', '.py', '.rb',
  '.go', '.rs', '.java', '.kt', '.swift', '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.sh', '.zsh',
  '.sql', '.graphql', '.vue', '.svelte', '.env', '.gitignore', '.dockerfile', '.tf'
])

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp'
}

const MAX_TEXT_BYTES = 8 * 1024 * 1024
const MAX_IMAGE_BYTES = 12 * 1024 * 1024
// PDFs were exempt from every limit: a 1 GB file dropped on the chat was read
// whole into the main process and walked page by page, which froze the app or
// ran it out of memory. No chat model has room for more text than this anyway.
const MAX_PDF_BYTES = 50 * 1024 * 1024
const MAX_PDF_PAGES = 300

async function extractPdf(path: string): Promise<{ text: string; pages: number }> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const data = new Uint8Array(readFileSync(path))
  // pdfjs 6 compiles nothing with eval any more, so there is no
  // isEvalSupported to turn off; and a document is closed through the task
  // that loaded it.
  const task = getDocument({ data, useSystemFonts: true })
  try {
    const doc = await task.promise
    const chunks: string[] = []
    const last = Math.min(doc.numPages, MAX_PDF_PAGES)
    for (let i = 1; i <= last; i++) {
      const page = await doc.getPage(i)
      const content = await page.getTextContent()
      const line = content.items
        .map((item) => ('str' in item ? (item as { str: string }).str : ''))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (line) chunks.push(line)
    }
    const pages = doc.numPages
    if (pages > last) chunks.push(`[Only the first ${last} of ${pages} pages were read.]`)
    return { text: chunks.join('\n\n'), pages }
  } finally {
    // Also when a page fails to parse: the worker stayed alive before.
    await task.destroy()
  }
}

/**
 * True for bytes that are not text: a NUL in the first 8 KB (no text encoding
 * we read has one), or mostly invalid UTF-8 there.
 */
export function looksBinary(buf: Buffer): boolean {
  const head = buf.subarray(0, 8192)
  if (head.includes(0)) return true
  if (!head.length) return false
  const decoded = head.toString('utf8')
  let bad = 0
  for (const ch of decoded) if (ch === '\uFFFD') bad++
  return bad / decoded.length > 0.1
}

export async function ingest(path: string): Promise<Attachment> {
  if (!existsSync(path)) throw new Error(`${basename(path)} no longer exists`)
  const st = statSync(path)
  const ext = extname(path).toLowerCase()
  const name = basename(path)
  const id = randomUUID()

  // Reject before copying. The copy used to happen first, so an 10 MB text file
  // was duplicated into the attachments folder and *then* refused for being over
  // the 8 MB text limit — and nothing ever collected that orphan.
  if (IMAGE_MIME[ext] && st.size > MAX_IMAGE_BYTES) {
    throw new Error(`${name} is too large to attach (max 12 MB)`)
  }
  if (ext === '.pdf' && st.size > MAX_PDF_BYTES) {
    throw new Error(`${name} is too large to attach (max 50 MB for a PDF)`)
  }
  if (!IMAGE_MIME[ext] && ext !== '.pdf' && st.size > MAX_TEXT_BYTES) {
    throw new Error(`${name} is too large to attach (max 8 MB of text)`)
  }

  // Keep a copy so the chat still renders after the original moves. When that
  // does not work out, the stored path would point at nothing — so record which
  // path we actually ended up with rather than assuming the copy happened.
  const copy = join(paths.attachments, `${id}${ext}`)
  let stored = path
  try {
    if (st.size < MAX_IMAGE_BYTES) {
      copyFileSync(path, copy)
      stored = copy
    }
  } catch {
    /* non-fatal: the original path stays */
  }

  if (IMAGE_MIME[ext]) {
    const dataUrl = `data:${IMAGE_MIME[ext]};base64,${readFileSync(path).toString('base64')}`
    return { id, name, path: stored, mime: IMAGE_MIME[ext], sizeBytes: st.size, dataUrl }
  }

  if (ext === '.pdf') {
    const { text, pages } = await extractPdf(path)
    return {
      id,
      name,
      path: stored,
      mime: 'application/pdf',
      sizeBytes: st.size,
      text,
      pages,
      tokens: estimateTokens(text)
    }
  }

  if (TEXT_EXT.has(ext) || st.size < 512 * 1024) {
    const raw = readFileSync(path)
    // Anything small enough was read as text whatever it was — a .sqlite, a
    // .png with the wrong ending — and went into the prompt as kilobytes of
    // replacement characters.
    if (looksBinary(raw)) throw new Error(`${name} looks like a binary file, not text — Rorbu can't read it`)
    const text = raw.toString('utf8')
    return {
      id,
      name,
      path: stored,
      mime: 'text/plain',
      sizeBytes: st.size,
      text,
      tokens: estimateTokens(text)
    }
  }

  throw new Error(`Rorbu can't read ${ext || 'that file type'} yet`)
}

/**
 * An image pasted from the clipboard.
 *
 * There is no file on disk to ingest, so the bytes arrive as a data URL and get
 * written into the attachments folder like any other copy.
 */
export function ingestImageData(name: string, dataUrl: string): Attachment {
  const match = /^data:(image\/(png|jpeg|gif|webp|bmp));base64,(.+)$/i.exec(dataUrl.trim())
  if (!match) throw new Error('Das ist kein unterstütztes Bild')
  const [, mime, subtype, base64] = match
  const buffer = Buffer.from(base64, 'base64')
  if (buffer.length > MAX_IMAGE_BYTES) throw new Error('Das Bild ist zu groß (max. 12 MB)')

  const id = randomUUID()
  const ext = subtype === 'jpeg' ? '.jpg' : `.${subtype}`
  const stored = join(paths.attachments, `${id}${ext}`)
  try {
    writeFileSync(stored, buffer)
  } catch {
    /* non-fatal: the data URL alone still renders and still reaches the model */
  }
  return {
    id,
    name: name || `Eingefügtes Bild${ext}`,
    path: existsSync(stored) ? stored : undefined,
    mime,
    sizeBytes: buffer.length,
    dataUrl: `data:${mime};base64,${base64}`
  }
}
