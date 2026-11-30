import { capabilityForSelection } from './capabilities.js'
import type {
  GptProtocol,
  ModelCapabilities,
  PreparedGptRequest,
  RequestSelection,
  SyncSnapshot,
} from './types.js'

/** Host-facing bridge kept small so it can be implemented against DSH's adapter seam. */
export type GptCapabilityProvider = {
  currentSnapshot(): SyncSnapshot | undefined
  resolveCapabilities(modelId: string): ModelCapabilities | undefined
}

export type GptRequestBridge = {
  prepare(selection: RequestSelection): PreparedGptRequest
}

export function encodeReasoning(
  protocol: GptProtocol | undefined,
  effort: string | null | undefined,
) {
  return effort == null
    ? {}
    : protocol === 'openai-completions'
      ? { reasoning_effort: effort }
      : { reasoning: { effort } }
}

export function createRequestBridge(
  provider: GptCapabilityProvider,
): GptRequestBridge {
  return {
    prepare(selection) {
      const capabilities = provider.resolveCapabilities(selection.modelId)
      if (!capabilities)
        throw new Error(`unknown GPT model "${selection.modelId}"`)
      const resolved = capabilityForSelection(
        capabilities,
        selection.reasoningId,
        selection.serviceTier,
      )
      return {
        model: selection.modelId,
        ...encodeReasoning(selection.protocol, resolved.reasoning?.wireValue),
        service_tier: resolved.serviceTier.wireValue,
      }
    },
  }
}
