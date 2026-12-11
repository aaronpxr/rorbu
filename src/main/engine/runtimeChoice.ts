import type { Backend } from '@shared/types'
import { fallbackChain } from './releaseAssets'

/**
 * Which llama-server binary the engine launches.
 *
 * Settings → Compute lists every installed runtime with a Use button, and the
 * button saved the choice — but only "manual" and "system" were ever read back.
 * A managed runtime picked by hand was ignored whenever the recommended backend
 * was installed too, so choosing Vulkan over CUDA did nothing at all. The
 * order is now: the runtime picked by hand, the configured backend, what that
 * backend falls back to, any system install.
 *
 * Pure, so the order can be tested; the filesystem lookups happen in the caller.
 */
export interface RuntimeCandidates {
  /** `compute.runtimeId`: 'manual', 'system', a managed id, or null. */
  selected: string | null
  /** The hand-picked binary, when it still exists. */
  manual: string | null
  /** A llama-server found on PATH or in the usual places. */
  system: string | null
  /** The configured backend, or the recommended one under "auto". */
  backend: Backend
  /** Installed managed binaries, by backend. */
  managed: Partial<Record<Backend, string>>
  /** Backends this machine can serve, in preference order. */
  available: Backend[]
  /** The id a managed runtime for a backend is saved under. */
  idFor: (backend: Backend) => string
}

export function chooseRuntime(c: RuntimeCandidates): { path: string; backend: Backend } | null {
  if (c.selected === 'manual' && c.manual) return { path: c.manual, backend: c.backend }
  if (c.selected === 'system' && c.system) return { path: c.system, backend: c.backend }

  for (const [backend, path] of Object.entries(c.managed) as [Backend, string][]) {
    if (path && c.selected === c.idFor(backend)) return { path, backend }
  }

  for (const backend of [c.backend, ...fallbackChain(c.backend), ...c.available]) {
    const path = c.managed[backend]
    if (path) return { path, backend }
  }

  return c.system ? { path: c.system, backend: c.backend } : null
}
