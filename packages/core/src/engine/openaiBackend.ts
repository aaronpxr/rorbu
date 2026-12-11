import type { ChatRequest, InferenceBackend, InferenceCapabilities } from '../ports'
import type { ProviderKind } from './structured'
import { streamChat } from './openaiClient'

/**
 * An `InferenceBackend` over any OpenAI-compatible endpoint: llama-server,
 * Ollama, LM Studio. It is `streamChat` with the endpoint bound, so the
 * events are exactly the ones the desktop's chat has always consumed.
 */
export function openAICompatibleBackend(opts: {
  endpoint: string
  apiKey?: string
  provider?: ProviderKind
  capabilities: InferenceCapabilities
}): InferenceBackend {
  return {
    kind: 'openai-compatible',
    capabilities: () => opts.capabilities,
    chat: (request: ChatRequest, signal?: AbortSignal) =>
      streamChat({ provider: opts.provider, ...request, endpoint: opts.endpoint, apiKey: opts.apiKey, signal })
  }
}
