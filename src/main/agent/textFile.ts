import { createReadStream, openSync, readSync, closeSync, readFileSync, statSync } from 'node:fs'
import { createInterface } from 'node:readline'

/**
 * Reading a project file as text, the way the agent's tools need it: what the
 * bytes are, how its lines end, and whether it starts with a byte-order mark —
 * so an edit can put back what it found (checkup A14, A15).
 *
 * Every read used to be `readFileSync(path, 'utf8')`:
 * - A CRLF file's lines ended in `\r`, so a multi-line old_string written with
 *   `\n` never matched, and a one-line edit added `\n`-only lines to a CRLF
 *   file — mixed line endings, mostly on Windows.
 * - A Latin-1 file came back with U+FFFD for every accented letter, and the
 *   first edit wrote those replacement characters to disk for good.
 * - A PNG was 39 000 replacement characters in the model's context, and a
 *   250 MB log was read whole to show fifty lines.
 */

/** Files up to this size are read whole; past it read_file streams lines. */
export const READ_WHOLE_BYTES = 2 * 1024 * 1024
/** Past this a file is not edited: the whole text is held, diffed and staged. */
export const EDIT_MAX_BYTES = 8 * 1024 * 1024
/** How much of a file decides "binary". */
const SNIFF_BYTES = 8192

export type Eol = '\n' | '\r\n'

export type TextRead =
  | { kind: 'text'; text: string; eol: Eol; bom: boolean }
  | { kind: 'missing' }
  | { kind: 'directory' }
  | { kind: 'binary'; size: number }
  | { kind: 'encoding'; encoding: string; size: number }
  | { kind: 'large'; size: number }

const BOM = '﻿'

/** The line ending a text mostly uses; a file with none counts as `\n`. */
export function detectEol(text: string): Eol {
  let crlf = 0
  let lf = 0
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
    if (text[i - 1] === '\r') crlf++
    else lf++
  }
  return crlf > lf ? '\r\n' : '\n'
}

/** Bare `\n` turned into `eol`, leaving existing `\r\n` alone. */
export function withEol(text: string, eol: Eol): string {
  return eol === '\n' ? text : text.replace(/\r?\n/g, '\r\n')
}

/** What a byte-order mark at the start says about the encoding, if anything. */
function bomEncoding(bytes: Buffer): string | null {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return 'UTF-16 LE'
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return 'UTF-16 BE'
  return null
}

/**
 * Bytes as text, when they are UTF-8 text. A UTF-8 byte-order mark stays in
 * the text as U+FEFF, so writing the text back writes the mark back.
 */
export function decode(bytes: Buffer): TextRead {
  const utf16 = bomEncoding(bytes)
  if (utf16) return { kind: 'encoding', encoding: utf16, size: bytes.length }
  if (bytes.includes(0)) return { kind: 'binary', size: bytes.length }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return { kind: 'encoding', encoding: 'not UTF-8 (probably Latin-1 or Windows-1252)', size: bytes.length }
  }
  return { kind: 'text', text, eol: detectEol(text), bom: text.startsWith(BOM) }
}

/** A file's text, or why there is none. `maxBytes` bounds what is read whole. */
export function readText(path: string, maxBytes = EDIT_MAX_BYTES): TextRead {
  let size: number
  try {
    const st = statSync(path)
    if (st.isDirectory()) return { kind: 'directory' }
    size = st.size
  } catch {
    return { kind: 'missing' }
  }
  if (size > maxBytes) {
    // Too large to hold, but still worth telling binary from text.
    const head = sniff(path)
    const utf16 = head ? bomEncoding(head) : null
    if (utf16) return { kind: 'encoding', encoding: utf16, size }
    if (head?.includes(0)) return { kind: 'binary', size }
    return { kind: 'large', size }
  }
  try {
    return decode(readFileSync(path))
  } catch {
    return { kind: 'missing' }
  }
}

function sniff(path: string): Buffer | null {
  let fd: number | null = null
  try {
    fd = openSync(path, 'r')
    const buf = Buffer.alloc(SNIFF_BYTES)
    const n = readSync(fd, buf, 0, SNIFF_BYTES, 0)
    return buf.subarray(0, n)
  } catch {
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

/** Text as the model should see it: no byte-order mark, no `\r` at line ends. */
export function forDisplay(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

export function stripBom(text: string): string {
  return text.startsWith(BOM) ? text.slice(1) : text
}

/** Restores a byte-order mark the original had and the replacement lacks. */
export function withBom(text: string, bom: boolean): string {
  return bom && !text.startsWith(BOM) ? `${BOM}${text}` : text
}

/**
 * Lines `offset` to `offset + limit - 1` (1-based) of a file too large to read
 * whole, streamed so neither the main process nor memory carries the rest.
 * Stops reading at the last line it needs.
 */
export async function streamLines(
  path: string,
  offset: number,
  limit: number
): Promise<{ lines: string[]; atEnd: boolean; total?: number }> {
  const stream = createReadStream(path, { encoding: 'utf8', highWaterMark: 256 * 1024 })
  const reader = createInterface({ input: stream, crlfDelay: Infinity })
  const lines: string[] = []
  let n = 0
  try {
    for await (const line of reader) {
      n++
      if (n < offset) continue
      lines.push(n === 1 ? stripBom(line) : line)
      if (lines.length >= limit) return { lines, atEnd: false }
    }
    return { lines, atEnd: true, total: n }
  } finally {
    reader.close()
    stream.destroy()
  }
}
