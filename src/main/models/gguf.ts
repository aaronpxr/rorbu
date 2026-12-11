import { openSync, readSync, closeSync, statSync } from 'node:fs'
import type { GgufMeta } from '@core/models/gguf'
import { quantFromFilename } from '@core/models/quant'

/**
 * Minimal GGUF header reader. We only need the metadata block, which sits at
 * the front of the file, so we stream just enough bytes instead of mapping a
 * 20 GB weight file.
 */

const MAGIC = 0x46554747 // "GGUF" little-endian

enum VType {
  UINT8 = 0,
  INT8 = 1,
  UINT16 = 2,
  INT16 = 3,
  UINT32 = 4,
  INT32 = 5,
  FLOAT32 = 6,
  BOOL = 7,
  STRING = 8,
  ARRAY = 9,
  UINT64 = 10,
  INT64 = 11,
  FLOAT64 = 12
}

/** ggml file-type enum → the label people actually recognise. */
const FILE_TYPES: Record<number, string> = {
  0: 'F32',
  1: 'F16',
  2: 'Q4_0',
  3: 'Q4_1',
  7: 'Q8_0',
  8: 'Q5_0',
  9: 'Q5_1',
  10: 'Q2_K',
  11: 'Q3_K_S',
  12: 'Q3_K_M',
  13: 'Q3_K_L',
  14: 'Q4_K_S',
  15: 'Q4_K_M',
  16: 'Q5_K_S',
  17: 'Q5_K_M',
  18: 'Q6_K',
  19: 'IQ2_XXS',
  20: 'IQ2_XS',
  21: 'Q2_K_S',
  22: 'IQ3_XS',
  23: 'IQ3_XXS',
  24: 'IQ1_S',
  25: 'IQ4_NL',
  26: 'IQ3_S',
  27: 'IQ3_M',
  28: 'IQ2_S',
  29: 'IQ2_M',
  30: 'IQ4_XS',
  32: 'BF16',
  36: 'TQ1_0',
  37: 'TQ2_0',
  // gpt-oss ships in this one: its experts in MXFP4, everything else in 8 bits.
  38: 'MXFP4'
}

/**
 * The most metadata a GGUF may have before we stop reading it.
 *
 * Every limit below was per value — a string up to 64 MiB, an array up to four
 * million entries — and nothing bounded their sum. A crafted 900 MiB file made
 * of legal-looking entries held the main thread for 12–14 seconds and took the
 * process from 317 to 2 603 MiB, during the scan at startup; when that ran out
 * of memory, every later start did too. The largest real metadata blocks — a
 * 262k-token vocabulary with its scores and types, a long chat template — come
 * to around 10 MiB.
 */
export const MAX_METADATA_BYTES = 64 * 1024 * 1024

class Cursor {
  private buf: Buffer
  private pos = 0
  private readonly limit: number

  constructor(
    private readonly fd: number,
    private readonly fileSize: number,
    maxBytes = MAX_METADATA_BYTES,
    initial = 1 << 20
  ) {
    this.limit = Math.min(fileSize, maxBytes)
    this.buf = Buffer.alloc(0)
    this.grow(Math.min(initial, this.limit))
  }

  private grow(minBytes: number): void {
    const want = Math.min(this.limit, Math.max(this.buf.length * 2, this.buf.length + minBytes))
    if (want <= this.buf.length) {
      throw new Error(
        this.limit < this.fileSize
          ? `gguf: metadata block is larger than ${Math.round(this.limit / (1024 * 1024))} MiB`
          : 'gguf: metadata block exceeds file'
      )
    }
    const next = Buffer.alloc(want)
    this.buf.copy(next)
    readSync(this.fd, next, this.buf.length, want - this.buf.length, this.buf.length)
    this.buf = next
  }

  private need(n: number): void {
    while (this.pos + n > this.buf.length) this.grow(n)
  }

  u8(): number {
    this.need(1)
    return this.buf.readUInt8(this.pos++)
  }
  i8(): number {
    this.need(1)
    return this.buf.readInt8(this.pos++)
  }
  u16(): number {
    this.need(2)
    const v = this.buf.readUInt16LE(this.pos)
    this.pos += 2
    return v
  }
  i16(): number {
    this.need(2)
    const v = this.buf.readInt16LE(this.pos)
    this.pos += 2
    return v
  }
  u32(): number {
    this.need(4)
    const v = this.buf.readUInt32LE(this.pos)
    this.pos += 4
    return v
  }
  i32(): number {
    this.need(4)
    const v = this.buf.readInt32LE(this.pos)
    this.pos += 4
    return v
  }
  f32(): number {
    this.need(4)
    const v = this.buf.readFloatLE(this.pos)
    this.pos += 4
    return v
  }
  f64(): number {
    this.need(8)
    const v = this.buf.readDoubleLE(this.pos)
    this.pos += 8
    return v
  }
  u64(): number {
    this.need(8)
    const v = this.buf.readBigUInt64LE(this.pos)
    this.pos += 8
    return Number(v)
  }
  i64(): number {
    this.need(8)
    const v = this.buf.readBigInt64LE(this.pos)
    this.pos += 8
    return Number(v)
  }
  bool(): boolean {
    return this.u8() !== 0
  }
  str(): string {
    const len = this.u64()
    // Lengths come straight out of the file. A corrupt one would otherwise pull
    // the whole 20 GB of weights into memory looking for the end of a string.
    if (!Number.isSafeInteger(len) || len < 0 || len > 64 * 1024 * 1024) {
      throw new Error(`gguf: implausible string length ${len}`)
    }
    this.need(len)
    const s = this.buf.toString('utf8', this.pos, this.pos + len)
    this.pos += len
    return s
  }

  value(type: VType): string | number | boolean | Array<string | number | boolean> {
    switch (type) {
      case VType.UINT8:
        return this.u8()
      case VType.INT8:
        return this.i8()
      case VType.UINT16:
        return this.u16()
      case VType.INT16:
        return this.i16()
      case VType.UINT32:
        return this.u32()
      case VType.INT32:
        return this.i32()
      case VType.FLOAT32:
        return this.f32()
      case VType.BOOL:
        return this.bool()
      case VType.STRING:
        return this.str()
      case VType.UINT64:
        return this.u64()
      case VType.INT64:
        return this.i64()
      case VType.FLOAT64:
        return this.f64()
      case VType.ARRAY: {
        const itemType = this.u32() as VType
        const count = this.u64()
        // A corrupt count would spin this loop for hours on the main process.
        // Nothing real is larger than a token vocabulary.
        if (!Number.isSafeInteger(count) || count < 0 || count > 4_000_000) {
          throw new Error(`gguf: implausible array length ${count}`)
        }
        // Token vocabularies run to 150k entries; we never need their contents.
        if (count > 4096) {
          for (let i = 0; i < count; i++) this.value(itemType)
          return []
        }
        const out: Array<string | number | boolean> = []
        for (let i = 0; i < count; i++) out.push(this.value(itemType) as string | number | boolean)
        return out
      }
      default:
        throw new Error(`gguf: unknown value type ${type}`)
    }
  }
}

export function readGgufMeta(path: string, opts: { maxMetadataBytes?: number } = {}): GgufMeta {
  const size = statSync(path).size
  const fd = openSync(path, 'r')
  try {
    const cur = new Cursor(fd, size, opts.maxMetadataBytes)
    if (cur.u32() !== MAGIC) throw new Error('not a GGUF file')
    const version = cur.u32()
    if (version < 2 || version > 3) throw new Error(`unsupported GGUF version ${version}`)
    cur.u64() // tensor count
    const kvCount = cur.u64()
    if (!Number.isSafeInteger(kvCount) || kvCount < 0 || kvCount > 100_000) {
      throw new Error(`gguf: implausible metadata entry count ${kvCount}`)
    }

    const kv: Record<string, string | number | boolean | Array<string | number | boolean>> = {}
    for (let i = 0; i < kvCount; i++) {
      const key = cur.str()
      const type = cur.u32() as VType
      kv[key] = cur.value(type)
    }

    const arch = String(kv['general.architecture'] ?? 'unknown')
    const num = (k: string, fallback = 0): number => {
      const v = kv[k]
      return typeof v === 'number' ? v : fallback
    }

    const fileType = num('general.file_type', -1)
    const base = path.split(/[\\/]/).pop() ?? path
    const quant = quantFromFilename(base) ?? FILE_TYPES[fileType] ?? 'unknown'

    const extra: Record<string, string | number | boolean> = {}
    for (const [k, v] of Object.entries(kv)) {
      if (k.startsWith('tokenizer.ggml.')) continue
      if (Array.isArray(v)) continue
      if (typeof v === 'string' && v.length > 300) continue
      extra[k] = v
    }

    return {
      architecture: arch,
      name: String(kv['general.name'] ?? base.replace(/\.gguf$/i, '')),
      contextLength: num(`${arch}.context_length`, 4096),
      blockCount: num(`${arch}.block_count`, 32),
      embeddingLength: num(`${arch}.embedding_length`, 4096),
      headCount: num(`${arch}.attention.head_count`, 32),
      headCountKv: num(`${arch}.attention.head_count_kv`, num(`${arch}.attention.head_count`, 32)),
      parameterCount: num('general.parameter_count', 0),
      fileType,
      quant,
      chatTemplate: typeof kv['tokenizer.chat_template'] === 'string' ? (kv['tokenizer.chat_template'] as string) : undefined,
      sizeBytes: size,
      extra
    }
  } finally {
    closeSync(fd)
  }
}
