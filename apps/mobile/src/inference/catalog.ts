/**
 * Models offered for download on the phone.
 *
 * Deliberately empty for now. An entry names an exact Hugging Face repo and
 * file, and an entry that points at a renamed or missing file turns into a
 * 404 after the user has waited for a 2 GB download to start. The list was
 * drafted in an environment that could not reach huggingface.co, so nothing
 * here is verified yet; see README "Teil 2" for candidates and how to check
 * them (file listing, size, SHA-256 from the LFS pointer).
 *
 * What belongs here (section 7.4 of the checkup): 0.5–4B instruct models in
 * Q4_0 (ARM's fastest path in llama.cpp, repacked at load time) or Q4_K_M,
 * single-file GGUF, licence that allows redistribution of outputs.
 */

export interface MobileModel {
  id: string
  name: string
  /** Hugging Face `owner/repo`. */
  repo: string
  /** File name inside the repo (single-file GGUF; shards are not supported on the phone). */
  file: string
  /** Exact size of `file`, used for the free-space check and the progress bar. */
  sizeBytes: number
  /** SHA-256 of `file` from its LFS pointer, lowercase hex, when known. */
  sha256: string | null
  quant: 'Q4_0' | 'Q4_K_M' | 'Q8_0'
  parameterCount: number
  /** The context the app runs it with on the phone, not the model's maximum. */
  contextLength: number
  license: string
  /** Pinned revision (commit) so a repo update cannot change the bytes under a known SHA. */
  revision: string
}

export const MOBILE_CATALOG: MobileModel[] = []

export function downloadUrl(model: Pick<MobileModel, 'repo' | 'file' | 'revision'>): string {
  const file = model.file.split('/').map(encodeURIComponent).join('/')
  return `https://huggingface.co/${model.repo}/resolve/${encodeURIComponent(model.revision)}/${file}`
}

/** Where a model lives on the device, relative to the app's document directory. */
export function modelFileName(model: Pick<MobileModel, 'id' | 'file'>): string {
  const base = model.file.split('/').pop() ?? model.file
  return `${model.id}--${base}`
}
