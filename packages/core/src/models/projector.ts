/**
 * Vision projectors: the `mmproj-*.gguf` file that lets llama.cpp read images.
 *
 * A vision model on Hugging Face is two kinds of file — the language model, in
 * however many quantisations the publisher made, and one projector that turns an
 * image into tokens the model understands. llama-server only reads images with
 * the projector passed as `--mmproj`. Without it the weights load fine and every
 * image is refused, which is what happened to every vision model Rorbu offered:
 * the projector was never downloaded, never passed, and showed up in the variant
 * table as a 0.8 GB "F16" quantisation of its own.
 *
 * Free of Electron and of the filesystem, like `catalog/parts.ts`, so the rules
 * can be tested directly.
 */

function baseName(path: string): string {
  return (path.split(/[\\/]/).pop() ?? '').toLowerCase()
}

/** True for a projector rather than language-model weights. */
export function isProjectorFile(path: string): boolean {
  const name = baseName(path)
  return name.endsWith('.gguf') && name.includes('mmproj')
}

/**
 * Most compatible first. F16 runs on every backend, Q8_0 is smaller and fine,
 * BF16 needs a backend that does bf16, and F32 is twice the size for nothing.
 */
const PRECISIONS = ['f16', 'q8_0', 'bf16', 'f32']

function precisionRank(path: string): number {
  const stem = baseName(path).replace(/\.gguf$/, '')
  const at = PRECISIONS.findIndex((p) => stem === p || stem.endsWith(`-${p}`) || stem.endsWith(`_${p}`) || stem.endsWith(`.${p}`))
  return at === -1 ? PRECISIONS.length : at
}

/** The projector to use out of several, by precision; top-level files first. */
export function preferredProjector<T extends string | { path: string }>(candidates: T[]): T | null {
  const pathOf = (c: T): string => (typeof c === 'string' ? c : c.path)
  const projectors = candidates.filter((c) => isProjectorFile(pathOf(c)))
  if (!projectors.length) return null
  return [...projectors].sort((a, b) => {
    const depth = pathOf(a).split('/').length - pathOf(b).split('/').length
    return depth || precisionRank(pathOf(a)) - precisionRank(pathOf(b))
  })[0]
}

function words(name: string): string[] {
  return name.split(/[-_.\s]+/).filter(Boolean)
}

/**
 * The words in a projector's name that say which model it belongs to — empty for
 * a generic name like `mmproj-F16.gguf` or `mmproj-model-f16.gguf`.
 */
export function projectorStem(path: string): string[] {
  const stem = baseName(path)
    .replace(/\.gguf$/, '')
    .replace(/mmproj/g, '')
    // The precision is a property of the projector, not of the model it serves.
    .replace(/[-_.](f16|bf16|f32|q\d(?:_[a-z0-9]+)*)$/, '')
  return words(stem).filter((w) => w !== 'model' && !PRECISIONS.includes(w))
}

/**
 * The projector for one set of weights, out of the files beside it.
 *
 * A downloaded repo has a folder to itself, so anything in it belongs to the
 * model — `mmproj-F16.gguf` names nothing and needs nothing named. A shared
 * folder (the import folder, the models root) can hold several families, and
 * pairing a projector with the wrong one makes the model refuse to load; there,
 * only a projector whose name matches the weights counts.
 */
export function projectorFor(modelPath: string, siblings: string[], opts: { sharedFolder: boolean }): string | null {
  const own = new Set(words(baseName(modelPath).replace(/\.gguf$/, '')))
  const projectors = siblings.filter(isProjectorFile)
  const named = projectors.filter((p) => {
    const stem = projectorStem(p)
    return stem.length > 0 && stem.every((w) => own.has(w))
  })
  if (named.length) return preferredProjector(named)
  return opts.sharedFolder ? null : preferredProjector(projectors)
}
