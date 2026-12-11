// Kept apart from the GGUF reader so that the catalogue, which only ever sees
// file names, does not bring a file-system dependency along with it.

/**
 * The quantisation as written in the filename. `IQ\d[^.\-_]*` used to stop at
 * the underscore, so every IQ build — IQ4_XS, IQ3_M, IQ2_XXS — came back null
 * and fell through to the file-type enum.
 */
export function quantFromFilename(filename: string): string | null {
  const m = /[.-](MXFP4(?:_MOE)?|IQ\d[A-Z0-9_]*|Q\d(?:_[A-Z0-9]+)*|TQ\d_\d|BF16|F16|F32)(?:[.-]|$)/i.exec(filename)
  if (!m) return null
  // `gpt-oss-20b-mxfp4.gguf` and `…-MXFP4_MOE.gguf` are the same quantisation.
  // Without this, gpt-oss had no variants at all.
  return m[1].toUpperCase().replace(/^MXFP4_MOE$/, 'MXFP4')
}
