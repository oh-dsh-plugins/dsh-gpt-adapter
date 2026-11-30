export const REASONING_OFF = 'off' as const
export type GptProtocol = 'openai-responses' | 'openai-completions'

export type ReasoningChoice = {
  /** Stable provider-facing identifier used by the DSH selection contract. */
  id: string
  /** Label shown in the existing model selector. */
  label: string
  /** Exact value sent to the upstream API. */
  wireValue: string | null
  /** Where this choice came from. */
  source: 'upstream' | 'catalog' | 'user'
}

export type ServiceTier = 'default' | 'fast' | 'ultrafast'
export type SpeedSelection = ServiceTier | 'manual-ultrafast'
export type ServiceTierWireValue = ServiceTier | 'priority'

export type ServiceTierChoice = {
  id: ServiceTier
  label: string
  wireValue: ServiceTierWireValue
  source: 'upstream' | 'catalog' | 'user'
}

export type MultiAgentHints = {
  multiAgentReasoningEffort?: string | null
  multiAgentVersion?: 'v1' | 'v2' | 'disabled'
  /** Model declaration, not a consequence of showing an Ultra menu item. */
  ultraSupported?: boolean
}

export type CapabilityHints = MultiAgentHints & {
  supportsReasoning?: boolean
  reasoningChoices?: ReasoningChoice[]
  /** null explicitly removes a previous/default preset choice. */
  defaultReasoningId?: string | null
  serviceTiers?: ServiceTierChoice[]
  defaultServiceTier?: ServiceTier
  contextWindow?: number
  maxOutputTokens?: number
  inputModalities?: Array<'text' | 'image'>
}

export type ModelCapabilities = MultiAgentHints & {
  modelId: string
  displayName: string
  reasoning: {
    status: 'known' | 'unknown' | 'unsupported'
    choices: ReasoningChoice[]
    defaultId?: string
    /** Carry explicit withdrawal across partial capability recomputation. */
    defaultCleared?: true
    /** The native settings field owns authored mappings (even after refresh). */
    nativeConfigured?: true
    /** Only these decisions retain the native SDK's protocol-specific handling. */
    nativeOff?: true
    nativeOmission?: true
    /** A confirmed sync opted into automatic reasoning instead of native overrides. */
    automatic?: true
    /** No advertised or explicit map; these choices come from the GPT preset. */
    fallback?: true
    /** Original declaration, when a projection changed it. Never persist a menu as a declaration. */
    declaredChoices?: ReasoningChoice[]
  }
  serviceTiers: ServiceTierChoice[]
  defaultServiceTier: ServiceTier
  contextWindow?: number
  maxOutputTokens?: number
  inputModalities?: Array<'text' | 'image'>
  capabilityRevision: string
}

export type UpstreamModel = {
  id: string
  displayName?: string
  created?: number
  ownedBy?: string
  shutdownDate?: string | null
  stale?: boolean
  /** Advertised Ultrafast support; false only for explicit upstream denial. */
  ultrafastSupported?: boolean
  capabilities?: CapabilityHints
}

export type UpstreamModelList = {
  data: UpstreamModel[]
}

export type ModelOverride = CapabilityHints & {
  displayName?: string
  /** Follow automatic sources even if the native model has a manual map. */
  reasoningMode?: 'auto'
}

export type SyncConfig = {
  baseUrl: string
  apiKey: string
  /** Stable non-secret identity for the credential/account used by this route. */
  cacheIdentity: string
  protocol?: GptProtocol
  refreshIntervalMs: number
  capabilityCatalogUrl?: string
  includeModel?: (model: UpstreamModel) => boolean
  overrides?: Record<string, ModelOverride>
  catalog?: CapabilityCatalog
}

export type CapabilityCatalog = {
  version: string
  models: Record<string, CapabilityHints>
}

export type SyncSnapshot = {
  models: UpstreamModel[]
  /** Latest unfiltered upstream list, separate from retained/stale models. */
  upstreamModels?: UpstreamModel[]
  capabilities: Record<string, ModelCapabilities>
  fetchedAt: string
  source: 'network' | 'cache'
  cacheKey: string
  /** Fingerprint of the input settings used to generate this snapshot. */
  configKey?: string
  etag?: string
  /** Version of the parser that produced the cached upstream tier metadata. */
  tierMetadataVersion?: number
  catalog?: CapabilityCatalog
  /** Source URL of a fetched catalog; absent for inline or legacy catalogs. */
  capabilityCatalogUrl?: string
}

export type RequestSelection = {
  modelId: string
  /** null explicitly follows the upstream default; undefined uses the configured default. */
  reasoningId?: string | null
  serviceTier?: ServiceTier
  protocol?: GptProtocol
}

export type PreparedGptRequest = {
  model: string
  reasoning?: { effort: string }
  reasoning_effort?: string
  service_tier?: ServiceTierWireValue
}
