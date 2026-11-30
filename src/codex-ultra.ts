import type { MultiAgentHints, ReasoningChoice } from './types.js'

// Exact declarations from openai/codex@ab95e048, models-manager/models.json.
// null means the model advertises Ultra but declares no fixed API mapping.
// Do not apply Codex's Max/last/Medium fallback on behalf of the gateway.
const declaredUltra = new Map<string, string | null>([
  ['gpt-6.2-astra', 'xhigh'],
  ['gpt-6.2-sol', 'xhigh'],
  ['gpt-6-astra', 'xhigh'],
  ['gpt-6.1-sol', 'xhigh'],
  ['gpt-6.1-terra', 'xhigh'],
  ['gpt-6-sol', null],
  ['gpt-5.6-sol', null],
  ['gpt-5.6-terra', null],
  ['gpt-daybreak-blue-latest', null],
  ['gpt-daybreak-red-latest', null],
])

export function supportsProactiveUltra(
  model: string,
  hints: MultiAgentHints = {},
) {
  const pinned = declaredUltra.has(model)
  return (
    (hints.ultraSupported ?? pinned) &&
    (hints.multiAgentVersion ?? (pinned ? 'v2' : undefined)) === 'v2'
  )
}

export const activeReasoning = (id: string, wire?: string | null) =>
  id !== 'off' &&
  id !== 'none' &&
  wire !== null &&
  wire !== 'none' &&
  wire !== 'off'

/** Translate only a declared Ultra API mapping. Otherwise send the selection
 * unchanged and let the upstream decide whether it accepts Ultra. */
export function codexUltraChoice(
  model: string,
  declared: readonly ReasoningChoice[] | undefined,
  preferred?: string | null,
  supported?: boolean,
): ReasoningChoice {
  const direct = declared?.find((c) => c.id === 'ultra')
  if (direct && direct.wireValue !== 'ultra') return direct
  // The preference is already an API value, not a menu id and not an
  // allow-list. If the gateway changes its policy it can reject the value.
  const published =
    supported === false
      ? undefined
      : preferred === undefined
        ? declaredUltra.get(model)
        : preferred
  return {
    id: 'ultra',
    label: 'ultra',
    wireValue: published || 'ultra',
    source: direct?.source ?? 'catalog',
  }
}

/** Only already-present DSH tools can execute a delegation. Do not install a
 * tool, bypass a guard, send hosted multi-agent fields or spawn on selection. */
const delegationTools = new Set([
  'subagent',
  'subagent_fork',
  'scene_agent_start',
])
const ultraHint =
  'Ultra mode: proactively delegate independent parts of complex tasks when useful, using only the available delegation tools and their normal authorization rules. Respect requests not to delegate. Handle simple or tightly coupled work directly.'
type ToolNames = readonly { name: string }[]
type ToolUpdate = {
  role: string
  toolsAdded?: ToolNames
  toolsRemoved?: ToolNames
}
export function ultraContext<
  T extends {
    systemPrompt?: string
    tools?: ToolNames
    messages?: readonly ToolUpdate[]
  },
>(context: T, proactive: boolean): T {
  if (!proactive) return context
  const available = new Set(
    context.tools
      ?.filter((t) => delegationTools.has(t.name))
      .map((t) => t.name),
  )
  for (const msg of context.messages ?? []) {
    if (msg.role !== 'system') continue
    for (const t of msg.toolsRemoved ?? []) available.delete(t.name)
    for (const t of msg.toolsAdded ?? [])
      if (delegationTools.has(t.name)) available.add(t.name)
  }
  if (!available.size || context.systemPrompt?.endsWith(ultraHint))
    return context
  return {
    ...context,
    systemPrompt: context.systemPrompt
      ? `${context.systemPrompt}\n\n${ultraHint}`
      : ultraHint,
  }
}
