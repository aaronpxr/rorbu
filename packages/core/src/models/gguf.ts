/**
 * What Rorbu reads out of a GGUF header. The reader itself
 * (`src/main/models/gguf.ts`) stays on the desktop until the FileSystem port
 * (`ports.ts`) has an implementation with random access on every platform;
 * the fit arithmetic only needs the shape.
 */
export interface GgufMeta {
  architecture: string
  name: string
  contextLength: number
  blockCount: number
  embeddingLength: number
  headCount: number
  headCountKv: number
  parameterCount: number
  fileType: number
  quant: string
  chatTemplate?: string
  sizeBytes: number
  /** Anything we could not model explicitly, kept for the model inspector. */
  extra: Record<string, string | number | boolean>
}
