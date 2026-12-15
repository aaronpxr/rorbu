import type { Backend, ComputeSettings } from '@shared/types'

/**
 * The llama-server command line, as a pure function of what is being launched.
 *
 * It used to be assembled inline in `LlamaServer.start`, behind the runtime
 * resolver and a hardware probe, which is why nothing tested it — and two of the
 * things it got wrong were only visible in the arguments: a vision model was
 * started without its projector, and an embedding model with a batch too small
 * for its own inputs.
 */

export type ServerMode = 'chat' | 'embedding'

/**
 * b7407 is the first llama.cpp build that fits the model to the memory actually
 * free by itself (`--fit`, on by default) — but only for what is left unset:
 * `-ngl 999` switched it off.
 */
export const FIT_BUILD = 7407

/** Before b6325, `--flash-attn` was a bare switch and `--flash-attn on` an error. */
export const FLASH_ATTN_VALUE_BUILD = 6325

/**
 * `--load-mode` replaces `--no-mmap` and `--mlock`, which b10875 and later refuse.
 * It is older than this, but b10145 is the first build that knows `mmap+mlock`.
 */
export const LOAD_MODE_BUILD = 10145

/**
 * The build number from `llama-server --version`, which has had three forms:
 *
 *   version: 1.1.1-dev (build 13327, commit f8b8b0d8b)   now
 *   version: 7407 (b1f3a6e5)                             before that
 *   llama-server build 4628 (cde3833)                    older or repackaged
 *
 * "build" is looked for first, and a bare version only counts when it is a whole
 * number: reading 1.1.1 as build 1 gave a current runtime the arguments of an
 * ancient one, and it refused to start on them. Null when no build is named (a
 * distro package printing `version: 0`), which is treated as current.
 */
export function parseBuildNumber(text: string): number | null {
  const m = /\bbuild:?\s+b?(\d+)\b/i.exec(text) ?? /\bversion:\s*b?(\d+)(?![\w.])/i.exec(text)
  const n = m ? Number(m[1]) : 0
  return n > 0 ? n : null
}

const DEVICE_PREFIX: Record<Backend, string> = { cuda: 'CUDA', vulkan: 'Vulkan', rocm: 'ROCm', metal: 'MTL', cpu: '' }

/** Whether `--list-devices` names any device of this backend, i.e. the backend came up. */
export function listsDevice(listing: string, backend: Backend): boolean {
  const prefix = DEVICE_PREFIX[backend]
  return Boolean(prefix) && new RegExp(`^\\s*${prefix}\\d+:`, 'm').test(listing)
}

/**
 * The llama.cpp device for the GPU picked in Settings, from `--list-devices`:
 *
 *   Available devices:
 *     CUDA0: NVIDIA GeForce RTX 4090 (24563 MiB, 23879 MiB free)
 *     Vulkan1: AMD Radeon RX 7900 XTX (RADV NAVI31) (24560 MiB, 24000 MiB free)
 *
 * nvidia-smi, CUDA and Vulkan each number the GPUs their own way, so the index
 * from the hardware list is no use to llama.cpp as it stands. Matched by name
 * instead; two cards of the same model by their order among themselves.
 */
export function pickDevice(listing: string, gpuNames: string[], index: number, backend: Backend): string | null {
  const prefix = DEVICE_PREFIX[backend]
  if (!prefix) return null
  const norm = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
  const devices = [...listing.matchAll(/^\s*([A-Za-z]+\d+):\s*(.+?)\s*\(\d+ MiB/gm)]
    .map((m) => ({ id: m[1], name: norm(m[2]) }))
    .filter((d) => d.id.startsWith(prefix))
  const wanted = gpuNames[index]
  if (!wanted || !devices.length) return null
  const target = norm(wanted)
  const same = devices.filter((d) => d.name.includes(target) || target.includes(d.name))
  const twins = gpuNames.slice(0, index).filter((n) => norm(n) === target).length
  return same[twins]?.id ?? null
}

export interface ServerArgsInput {
  modelPath: string
  /** What the model is called on the wire. */
  alias: string
  port: number
  contextLength: number
  mode: ServerMode
  backend: Backend
  compute: ComputeSettings
  physicalCores: number
  gpuCount: number
  /** The vision projector to load alongside, already known to be on disk. Chat only. */
  projector?: string | null
  /** Whether the weights name a pooling of their own. Embedding only. */
  declaresPooling?: boolean
  /** The runtime's llama.cpp build, when it says; see `parseBuildNumber`. */
  build?: number | null
  /** Layers that fit on the GPU by our own estimate, for builds without `--fit`; null for all. */
  gpuLayersThatFit?: number | null
  /** The llama.cpp device for the chosen GPU (`CUDA1`), when there is a choice to make. */
  device?: string | null
}

/**
 * `-ngl`, or nothing at all. "auto" used to become `-ngl 999`: every layer on
 * the GPU whatever the "Tight" verdict said, and on current builds it also
 * switched off llama.cpp's own fitting, so a model that would have run with a
 * few layers on the CPU failed to load instead.
 */
function gpuLayerArgs(input: ServerArgsInput): string[] {
  if (input.backend === 'cpu') return ['-ngl', '0']
  const c = input.compute
  if (c.gpuLayers !== 'auto') return ['-ngl', String(Math.max(0, Number(c.gpuLayers)))]
  if (input.build != null && input.build >= FIT_BUILD) return []
  return ['-ngl', String(input.gpuLayersThatFit ?? 999)]
}

/** How the weights get into memory. Nothing for the default, which is mmap in every build. */
function loadModeArgs({ build, compute: { mmap, mlock } }: ServerArgsInput): string[] {
  if (mmap && !mlock) return []
  if (build != null && build < LOAD_MODE_BUILD) return [...(mmap ? [] : ['--no-mmap']), ...(mlock ? ['--mlock'] : [])]
  return ['--load-mode', mlock ? (mmap ? 'mmap+mlock' : 'mlock') : 'none']
}

export function splitArgs(s: string): string[] {
  const out: string[] = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3])
  return out
}

export function serverArgs(input: ServerArgsInput): string[] {
  const c = input.compute
  const embedding = input.mode === 'embedding'
  const threads = c.threads === 'auto' ? Math.max(1, Math.floor(input.physicalCores)) : Number(c.threads)

  // An embedding model is not causal: llama.cpp has to see each input whole in
  // one micro-batch, and refuses anything longer with "input is too large to
  // process. increase the physical batch size". The compute settings size the
  // batch for chat (512 by default), which one long passage was enough to break
  // — and with it the whole index build. Here the batch covers the context.
  const batch = embedding ? input.contextLength : c.batchSize
  const ubatch = embedding ? input.contextLength : c.ubatchSize

  const args = [
    '-m',
    input.modelPath,
    '--host',
    '127.0.0.1',
    '--port',
    String(input.port),
    '-c',
    String(input.contextLength),
    ...gpuLayerArgs(input),
    '-t',
    String(threads),
    '-b',
    String(batch),
    '-ub',
    String(ubatch),
    '-a',
    input.alias
  ]

  if (embedding) {
    args.push('--embeddings')
    // Pooling belongs to the model: nomic and e5 average over the sequence,
    // bge and mxbai read the first token, Qwen3-Embedding the last. Forcing mean
    // on all of them quietly degraded every model not trained for it. Only
    // weights that name no pooling get one, because without it llama-server
    // will not answer /v1/embeddings at all.
    if (!input.declaresPooling) args.push('--pooling', 'mean')
  } else {
    args.push('--jinja') // the model's own chat template, and with it tool calling
    // Without the projector the weights load fine and every image is refused.
    if (input.projector) args.push('--mmproj', input.projector)
  }

  if (c.flashAttention) {
    args.push(...(input.build != null && input.build < FLASH_ATTN_VALUE_BUILD ? ['--flash-attn'] : ['--flash-attn', 'on']))
  }
  args.push(...loadModeArgs(input))
  // "Only the one you pick is used": `--main-gpu` alone did not do that — with
  // the default split mode every GPU still takes a share of the layers.
  if (input.backend !== 'cpu' && input.gpuCount > 1) {
    if (input.device) args.push('--device', input.device)
    else args.push('--split-mode', 'none', '--main-gpu', String(c.gpuIndex))
  }
  if (c.extraArgs.trim()) args.push(...splitArgs(c.extraArgs.trim()))
  return args
}
