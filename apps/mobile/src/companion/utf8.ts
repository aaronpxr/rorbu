/**
 * Bytes to text for the event stream.
 *
 * The pinned-fetch module hands the stream over as base64 chunks exactly as
 * the network delivered them, and a network read can end in the middle of a
 * multi-byte character — an umlaut, an emoji, any CJK text. Decoding each
 * chunk on its own turns those into U+FFFD pairs in the middle of an answer.
 * `Utf8Stream` keeps the incomplete tail until the next chunk completes it.
 *
 * Written out by hand because Hermes' `TextDecoder` support has varied between
 * React Native versions, and `atob` returns a binary string rather than bytes.
 */

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_INDEX = (() => {
  const table = new Int16Array(128).fill(-1)
  for (let i = 0; i < B64.length; i++) table[B64.charCodeAt(i)] = i
  // URL-safe alphabet, in case a platform encoder ever produces it.
  table['-'.charCodeAt(0)] = 62
  table['_'.charCodeAt(0)] = 63
  return table
})()

export function decodeBase64(input: string): Uint8Array {
  const clean = input.replace(/[\s=]/g, '')
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4))
  let buffer = 0
  let bits = 0
  let o = 0
  for (let i = 0; i < clean.length; i++) {
    const code = clean.charCodeAt(i)
    const value = code < 128 ? B64_INDEX[code] : -1
    if (value < 0) throw new Error(`Invalid base64 character at ${i}`)
    buffer = (buffer << 6) | value
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[o++] = (buffer >> bits) & 0xff
    }
  }
  return out.subarray(0, o)
}

export function encodeBase64(bytes: Uint8Array): string {
  let out = ''
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63]
  }
  const rest = bytes.length - i
  if (rest === 1) {
    const n = bytes[i] << 16
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + '=='
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8)
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + '='
  }
  return out
}

/** How many bytes a sequence starting with this lead byte has; 0 for a stray continuation byte. */
function sequenceLength(lead: number): number {
  if (lead < 0x80) return 1
  if (lead >= 0xf0 && lead <= 0xf4) return 4
  if (lead >= 0xe0) return lead <= 0xef ? 3 : 0
  if (lead >= 0xc2) return 2
  return 0
}

const REPLACEMENT = '�'

/** Decodes complete UTF-8 bytes. Malformed sequences become U+FFFD, as a browser would. */
export function decodeUtf8(bytes: Uint8Array): string {
  let out = ''
  let i = 0
  while (i < bytes.length) {
    const lead = bytes[i]
    const len = sequenceLength(lead)
    if (len === 1) {
      out += String.fromCharCode(lead)
      i++
      continue
    }
    if (len === 0 || i + len > bytes.length) {
      out += REPLACEMENT
      i++
      continue
    }
    let cp = lead & (len === 2 ? 0x1f : len === 3 ? 0x0f : 0x07)
    let ok = true
    for (let k = 1; k < len; k++) {
      const b = bytes[i + k]
      if ((b & 0xc0) !== 0x80) {
        ok = false
        break
      }
      cp = (cp << 6) | (b & 0x3f)
    }
    // Overlong forms and surrogates are malformed, not just unusual.
    const min = len === 2 ? 0x80 : len === 3 ? 0x800 : 0x10000
    if (!ok || cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      out += REPLACEMENT
      i++
      continue
    }
    out += String.fromCodePoint(cp)
    i += len
  }
  return out
}

/** Where the last complete character ends: an incomplete sequence at the very end is held back. */
function completeLength(bytes: Uint8Array): number {
  const n = bytes.length
  // A sequence is at most 4 bytes, so only the last 3 can belong to an
  // unfinished one.
  for (let back = 1; back <= Math.min(3, n); back++) {
    const b = bytes[n - back]
    if ((b & 0xc0) === 0x80) continue
    const len = sequenceLength(b)
    return len > back ? n - back : n
  }
  return n
}

export class Utf8Stream {
  private pending = new Uint8Array(0)

  /** Feeds bytes and returns all text that is complete so far. */
  push(chunk: Uint8Array): string {
    let bytes = chunk
    if (this.pending.length > 0) {
      bytes = new Uint8Array(this.pending.length + chunk.length)
      bytes.set(this.pending, 0)
      bytes.set(chunk, this.pending.length)
    }
    const cut = completeLength(bytes)
    this.pending = bytes.slice(cut)
    return decodeUtf8(bytes.subarray(0, cut))
  }

  /** The stream ended: whatever is left is malformed and comes out as U+FFFD. */
  flush(): string {
    const rest = this.pending
    this.pending = new Uint8Array(0)
    return rest.length > 0 ? decodeUtf8(rest) : ''
  }
}
