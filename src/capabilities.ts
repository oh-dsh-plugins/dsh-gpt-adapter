import { codexUltraChoice } from './codex-ultra.js'
export { activeReasoning } from './codex-ultra.js'
import type {
  ModelCapabilities,
  ModelOverride,
  ReasoningChoice,
  ServiceTier,
  ServiceTierChoice,
  UpstreamModel,
} from './types.js'

const presetTier = (
  id: ServiceTier,
  label: string,
  source: ServiceTierChoice['source'] = 'catalog',
): ServiceTierChoice => ({ id, label, wireValue: id, source })

const GPT_SPEED_PRESET: ServiceTierChoice[] = [
  presetTier('default', 'Standard'),
  { ...presetTier('fast', 'Fast'), wireValue: 'priority' },
]

/** Recognized GPT profile defaults. */
export const GPT_REASONING_LEVELS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const

// Keep existing GPT selections working on ID-only gateways.
const GPT_REASONING_PRESET: ReasoningChoice[] = GPT_REASONING_LEVELS.map(
  (id) => ({ id, label: id, wireValue: id, source: 'catalog' }),
)

/** @deprecated Legacy utility; the GPT picker uses exact values, not aliases. */
export function reasoningAliases<T extends { id: string; label: string }>(
  choices: readonly T[],
  canMap: (choice: T) => boolean,
): Array<{ id: string; label: string; target: T }> {
  const direct = choices.map((target) => ({
    id: target.id,
    label: target.label,
    target,
  }))
  const eligible = choices.filter(canMap)
  const ranks = ['minimal', ...GPT_REASONING_LEVELS]
  const ranked = ranks.flatMap(
    (id) => eligible.find((choice) => choice.id === id) ?? [],
  )
  for (const id of GPT_REASONING_LEVELS) {
    if (choices.some((choice) => choice.id === id)) continue
    const rank = ranks.indexOf(id)
    const target =
      ranked.filter((choice) => ranks.indexOf(choice.id) <= rank).at(-1) ??
      ranked[0] ??
      (eligible.length === 1 ? eligible[0] : undefined)
    if (target) direct.push({ id, label: `${id} → ${target.label}`, target })
  }
  return direct.sort((left, right) => {
    const l = ranks.indexOf(left.id)
    const r = ranks.indexOf(right.id)
    return l < 0 || r < 0 ? Number(l >= 0) - Number(r >= 0) : l - r
  })
}

/** User-facing choices are not a provider allow-list. Missing standard levels
 * are invitations to try the exact API value, not aliases for another level. */
export function projectReasoningChoices(
  modelId: string,
  choices: readonly ReasoningChoice[],
  preferred: string | null | undefined,
  fullMenu: boolean,
  ultraSupported?: boolean,
): ReasoningChoice[] {
  const ultra = codexUltraChoice(modelId, choices, preferred, ultraSupported)
  if (!fullMenu)
    return choices.map((choice) => (choice.id === 'ultra' ? ultra : choice))
  const byId = new Map(choices.map((choice) => [choice.id, choice]))
  const standard = GPT_REASONING_PRESET.map((fallback) => ({
    ...(fallback.id === 'ultra' ? ultra : (byId.get(fallback.id) ?? fallback)),
    label: fallback.label,
  }))
  return [
    ...choices.filter((choice) => !standard.some(({ id }) => id === choice.id)),
    ...standard,
  ]
}

export function followsAutomaticReasoning(override: ModelOverride | undefined) {
  return override?.reasoningMode === 'auto'
}

const GPT_PRESET = {
  serviceTiers: GPT_SPEED_PRESET,
  defaultServiceTier: 'default' as const,
}

const cloneChoices = <T extends ReasoningChoice | ServiceTierChoice>(
  choices: T[],
): T[] => choices.map((choice) => ({ ...choice }))

function catalogFor(modelId: string) {
  return isGptModel({ id: modelId }) ? GPT_PRESET : undefined
}

export function isGptModel(model: UpstreamModel): boolean {
  return /^(?:(?:gpt|codex|o[1345])[-.]|o[13]$)/i.test(model.id)
}

export type NativeReasoningPolicy = {
  /** Exact declarations from the unprojected DSH settings. */
  configured?: false | readonly ReasoningChoice[]
  /** Verified native model metadata, not a user declaration. */
  fallback?: { choices: readonly ReasoningChoice[]; defaultId?: string }
}

export function resolveCapabilities(
  model: UpstreamModel,
  revision: string,
  override?: ModelOverride,
  native: boolean | NativeReasoningPolicy = false,
  includeFullReasoningMenu = false,
): ModelCapabilities {
  const base = catalogFor(model.id)
  const upstream = model.capabilities
  const displayName = override?.displayName ?? model.displayName ?? model.id
  // Old configurations without a mode marker are ambiguous. Do not infer
  // permission to override them from choice.source or the shape of a menu.
  const automatic = followsAutomaticReasoning(override)
  const manualChoices = override?.reasoningChoices
  const manualSupport = override?.supportsReasoning
  const nativePolicy =
    typeof native === 'object' &&
    !automatic &&
    manualChoices === undefined &&
    manualSupport !== false
      ? native
      : undefined
  const configured = nativePolicy?.configured
  const authored = configured === false ? undefined : configured
  const advertised = upstream?.reasoningChoices
  // A listing supplements authored native entries; it does not own their
  // wire values. A confirmed automatic mode explicitly excludes them.
  const declaredChoices =
    manualChoices ??
    (configured === false
      ? []
      : authored
        ? [
            ...(advertised ?? []).filter(
              ({ id }) => !authored.some((choice) => choice.id === id),
            ),
            ...authored,
          ]
        : advertised)
  const fallback =
    declaredChoices === undefined && (automatic || native !== true) && !!base
  const inherited =
    fallback && upstream?.supportsReasoning !== false
      ? nativePolicy?.fallback
      : undefined
  const choices =
    declaredChoices ??
    inherited?.choices ??
    (fallback ? GPT_REASONING_PRESET : undefined)
  const supportsReasoning =
    manualSupport ??
    (configured !== undefined
      ? configured !== false
      : manualChoices === undefined
        ? upstream?.supportsReasoning
        : undefined)
  const nativeChoices = authored ?? inherited?.choices
  const nativeOff = nativeChoices?.some(({ id }) => id === 'off')
  const status =
    supportsReasoning === false || choices?.length === 0
      ? 'unsupported'
      : choices === undefined
        ? 'unknown'
        : 'known'
  const multiAgentReasoningEffort =
    override?.multiAgentReasoningEffort !== undefined
      ? override.multiAgentReasoningEffort
      : upstream?.multiAgentReasoningEffort
  const multiAgentVersion =
    override?.multiAgentVersion ?? upstream?.multiAgentVersion
  const ultraSupported =
    supportsReasoning === false || upstream?.supportsReasoning === false
      ? false
      : upstream?.ultraSupported
  // A live denial cannot be negated by the fallback catalog. Keep any exact
  // operator mapping, but do not treat it as evidence for proactive Ultra.
  const currentChoices =
    ultraSupported === false && !manualChoices
      ? choices?.map((choice) =>
          choice.id === 'ultra' && !authored?.includes(choice)
            ? { ...choice, wireValue: 'ultra' }
            : choice,
        )
      : choices
  const fullMenu = includeFullReasoningMenu && !!base
  const finalChoices =
    status === 'known' || fullMenu
      ? projectReasoningChoices(
          model.id,
          currentChoices ?? [],
          multiAgentReasoningEffort,
          fullMenu,
          ultraSupported,
        )
      : []
  const candidateDefaultReasoning =
    override?.defaultReasoningId !== undefined
      ? override.defaultReasoningId
      : upstream?.defaultReasoningId !== undefined
        ? upstream.defaultReasoningId
        : nativeChoices
          ? nativePolicy?.fallback?.defaultId
          : fallback
            ? 'medium'
            : undefined
  const defaultReasoningId =
    status === 'known' &&
    candidateDefaultReasoning !== null &&
    finalChoices.some((choice) => choice.id === candidateDefaultReasoning)
      ? candidateDefaultReasoning
      : undefined
  const tiers = override?.serviceTiers ??
    upstream?.serviceTiers ??
    base?.serviceTiers ?? [presetTier('default', 'Standard')]
  const availableTiers = tiers.filter(
    (choice) =>
      (choice.id !== 'ultrafast' && choice.wireValue !== 'ultrafast') ||
      (model.ultrafastSupported !== false &&
        !(
          model.stale &&
          !override?.serviceTiers &&
          choice.source === 'upstream'
        )),
  )
  const serviceTiers = availableTiers.length
    ? availableTiers
    : [presetTier('default', 'Standard')]
  const candidateServiceTier =
    override?.defaultServiceTier ??
    upstream?.defaultServiceTier ??
    base?.defaultServiceTier ??
    'default'
  const fallbackServiceTier =
    serviceTiers.find((choice) => choice.id === 'default')?.id ??
    serviceTiers[0]?.id ??
    'default'
  const defaultServiceTier = serviceTiers.some(
    (choice) => choice.id === candidateServiceTier,
  )
    ? candidateServiceTier
    : fallbackServiceTier
  const contextWindow = override?.contextWindow ?? upstream?.contextWindow
  const maxOutputTokens = override?.maxOutputTokens ?? upstream?.maxOutputTokens
  const inputModalities = override?.inputModalities ?? upstream?.inputModalities

  return {
    modelId: model.id,
    displayName,
    ...(multiAgentReasoningEffort === undefined
      ? {}
      : { multiAgentReasoningEffort }),
    ...(multiAgentVersion === undefined ? {} : { multiAgentVersion }),
    ...(ultraSupported === undefined ? {} : { ultraSupported }),
    reasoning: {
      status,
      choices: cloneChoices(finalChoices),
      ...(automatic ? { automatic: true as const } : {}),
      ...(configured === undefined ? {} : { nativeConfigured: true as const }),
      ...(nativeOff ? { nativeOff: true as const } : {}),
      ...(configured === false ||
      (nativeChoices && candidateDefaultReasoning === undefined)
        ? { nativeOmission: true as const }
        : {}),
      ...(fallback && status === 'known' ? { fallback: true as const } : {}),
      ...(status === 'known' &&
      declaredChoices &&
      (finalChoices.length !== declaredChoices.length ||
        finalChoices.some((choice, index) => choice !== declaredChoices[index]))
        ? { declaredChoices: cloneChoices(declaredChoices) }
        : {}),
      ...(candidateDefaultReasoning === null
        ? { defaultCleared: true as const }
        : {}),
      ...(defaultReasoningId === undefined
        ? {}
        : { defaultId: defaultReasoningId }),
    },
    serviceTiers: cloneChoices(serviceTiers),
    defaultServiceTier,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(inputModalities === undefined
      ? {}
      : { inputModalities: [...inputModalities] }),
    capabilityRevision: revision,
  }
}

export function mergeCapabilities(
  capabilities: ModelCapabilities,
  override: ModelOverride | undefined,
  revision: string,
): ModelCapabilities {
  const currentHints: ModelOverride = {
    ...(capabilities.multiAgentReasoningEffort === undefined
      ? {}
      : { multiAgentReasoningEffort: capabilities.multiAgentReasoningEffort }),
    ...(capabilities.multiAgentVersion === undefined
      ? {}
      : { multiAgentVersion: capabilities.multiAgentVersion }),
    ...(capabilities.ultraSupported === undefined
      ? {}
      : { ultraSupported: capabilities.ultraSupported }),
    ...(capabilities.reasoning.status === 'unsupported'
      ? { supportsReasoning: false }
      : capabilities.reasoning.choices.length > 0 &&
          !capabilities.reasoning.fallback
        ? {
            supportsReasoning: true,
            reasoningChoices:
              capabilities.reasoning.declaredChoices ??
              capabilities.reasoning.choices,
          }
        : {}),
    ...(capabilities.reasoning.defaultCleared
      ? { defaultReasoningId: null }
      : capabilities.reasoning.defaultId === undefined
        ? {}
        : { defaultReasoningId: capabilities.reasoning.defaultId }),
    serviceTiers: capabilities.serviceTiers,
    defaultServiceTier: capabilities.defaultServiceTier,
    ...(capabilities.contextWindow === undefined
      ? {}
      : { contextWindow: capabilities.contextWindow }),
    ...(capabilities.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: capabilities.maxOutputTokens }),
    ...(capabilities.inputModalities === undefined
      ? {}
      : { inputModalities: capabilities.inputModalities }),
  }
  return resolveCapabilities(
    {
      id: capabilities.modelId,
      displayName: capabilities.displayName,
      capabilities: currentHints,
    },
    revision,
    capabilities.reasoning.automatic
      ? { reasoningMode: 'auto', ...override }
      : override,
    // A partial override must keep reasoning delegated to the native adapter.
    capabilities.reasoning.status === 'unknown',
  )
}

export function reasoningForSelection(
  capabilities: ModelCapabilities,
  reasoningId: string | null | undefined,
): ReasoningChoice | undefined {
  const effectiveReasoningId =
    reasoningId === null
      ? undefined
      : (reasoningId ?? capabilities.reasoning.defaultId)
  const selectedReasoning =
    capabilities.reasoning.choices.find(
      (choice) => choice.id === effectiveReasoningId,
    ) ??
    (effectiveReasoningId?.trim() && isGptModel({ id: capabilities.modelId })
      ? {
          id: effectiveReasoningId,
          label: effectiveReasoningId,
          wireValue: effectiveReasoningId,
          source: 'user' as const,
        }
      : undefined)
  if (effectiveReasoningId !== undefined && selectedReasoning === undefined) {
    throw new Error(
      `unsupported reasoning level "${effectiveReasoningId}" for ${capabilities.modelId}`,
    )
  }
  if (selectedReasoning?.id === 'off' && selectedReasoning.wireValue === null) {
    throw new Error(
      `Off requires an explicit disable value for ${capabilities.modelId}; omitting effort follows the upstream default`,
    )
  }
  if (
    selectedReasoning?.id === 'ultra' &&
    selectedReasoning.wireValue === 'ultra'
  )
    return codexUltraChoice(
      capabilities.modelId,
      [selectedReasoning],
      capabilities.multiAgentReasoningEffort,
      capabilities.ultraSupported,
    )
  return selectedReasoning
}

export function serviceTierForSelection(
  capabilities: ModelCapabilities,
  serviceTier: ServiceTier | undefined,
): ServiceTierChoice {
  const id = serviceTier ?? capabilities.defaultServiceTier
  const selected = capabilities.serviceTiers.find((choice) => choice.id === id)
  if (!selected)
    throw new Error(
      `unsupported service tier "${id}" for ${capabilities.modelId}`,
    )
  return selected
}

export function capabilityForSelection(
  capabilities: ModelCapabilities,
  reasoningId: string | null | undefined,
  serviceTier: ServiceTier | undefined,
): { reasoning?: ReasoningChoice; serviceTier: ServiceTierChoice } {
  const reasoning = reasoningForSelection(capabilities, reasoningId)
  return {
    ...(reasoning ? { reasoning } : {}),
    serviceTier: serviceTierForSelection(capabilities, serviceTier),
  }
}
