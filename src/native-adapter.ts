import { symbols } from '@deepseek-ai/cordis'
import { ultraContext } from './codex-ultra.js'
import { installCallReasoningBridge } from './call-reasoning.js'
import type { NativeExtension } from './host.js'
import type { PreparedGptRequest } from './types.js'

// This internal runtime seam is version- and source-hash-checked by the Host. Transport,
// message conversion, tools, cancellation and replay stay with the host adapter.
type Snapshot = {
  profiles: Map<string, Record<string, any>>
  models: {
    stream(model: any, context: any, options: any): any
    getModel?(provider: string, model: string): NativeModel | undefined
    [key: string]: any
  }
}
/** An older SDK call may have recorded the UI token as a provider effort.
 * It has no trustworthy historical wire value; do not replay that update. */
function withoutLegacyResponsesEffort<T extends { messages?: readonly any[] }>(
  context: T,
): T {
  if (
    !context.messages?.some(
      (m) => m.role === 'assistant' && m.providerThinkingLevel === 'ultra',
    )
  )
    return context
  return {
    ...context,
    messages: context.messages.map((m) => {
      if (m.role !== 'assistant' || m.providerThinkingLevel !== 'ultra')
        return m
      const { providerThinkingLevel: _, ...message } = m
      return message
    }),
  }
}

type NativeModel = {
  api?: string
  thinkingLevelMap?: Record<string, string | null>
}

/** Read the same resolved model descriptor used by the verified native adapter. */
export function nativeModelOf(
  snapshot: object | undefined,
  provider: string,
  model: string,
) {
  return (snapshot as Snapshot | undefined)?.models?.getModel?.(provider, model)
}

export function registeredNativeModel(
  adapter: unknown,
  provider: string,
  model: string,
) {
  return nativeModelOf((adapter as NativeAdapter).current(), provider, model)
}
type NativeAdapter = {
  current(): Snapshot
  modelInfo(snapshot: Snapshot, provider: string, model: string): any
  streamWithSnapshot(options: any, snapshot: Snapshot): AsyncIterable<any>
  prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<any>
  stream(options: any): AsyncIterable<any>
}

type Capture = (
  provider: string,
  model: string,
  base: any,
  snapshot: Snapshot,
  protocol: string | null,
) => NativeExtension | undefined
// Isolated Cordis services and separately loaded plugin modules can share a prototype.
const bridgeOwner = Symbol.for('dsh-gpt-adapter.native-adapter.owner')
type Runtime = { adapters?: ReadonlyMap<string, { adapter: unknown }> }

function nativeRuntime(llm: object): Runtime {
  return Reflect.get(llm, symbols.original) ?? llm
}

export function registeredAdapter(llm: object, provider: string): unknown {
  return nativeRuntime(llm).adapters?.get(provider)?.adapter
}

/** Install one dispatcher per prototype and one capture per LLM service. */
export function installNativeAdapterBridge(
  prototype: NativeAdapter,
  capture: Capture,
  llm: object = prototype,
): () => void {
  const runtime = nativeRuntime(llm)
  const state =
    (Reflect.get(prototype, bridgeOwner) as
      ReturnType<typeof patch> | undefined) ?? patch(prototype)
  if (state.owners.has(runtime))
    throw new Error('A GPT adapter bridge already owns this LLM service')
  let disposeCallBridge: () => void
  try {
    disposeCallBridge = installCallReasoningBridge(
      runtime,
      (info) => state.managedModels.get(info) === capture,
    )
  } catch (error) {
    if (!state.owners.size) state.restore()
    throw error
  }
  state.owners.set(runtime, capture)
  let active = true
  return () => {
    if (!active) return
    active = false
    disposeCallBridge()
    state.owners.delete(runtime)
    if (!state.owners.size) state.restore()
  }
}

function patch(prototype: NativeAdapter) {
  const owners = new Map<Runtime, Capture>()
  const managedModels = new WeakMap<object, Capture>()
  const capturedModel = (capture: Capture, extension: NativeExtension) => {
    if (extension.tierOnly === false)
      managedModels.set(extension.model, capture)
    return extension.model
  }
  function owner(
    adapter: NativeAdapter,
    provider: string,
  ): Capture | undefined {
    for (const [runtime, capture] of owners) {
      if (runtime.adapters?.get(provider)?.adapter === adapter) return capture
      // Direct bridge users can supply an adapter without a host registry.
      if (!runtime.adapters && owners.size === 1) return capture
    }
    return undefined
  }
  const protocolOf = (snapshot: Snapshot, provider: string, model: string) => {
    const api = nativeModelOf(snapshot, provider, model)?.api
    return typeof api === 'string' ? api : null
  }
  const original = {
    modelInfo: prototype.modelInfo,
    prepareCall: prototype.prepareCall,
    stream: prototype.stream,
    streamWithSnapshot: prototype.streamWithSnapshot,
  }
  for (const method of Object.values(original))
    if (typeof method !== 'function')
      throw new Error('Unsupported DSH Pi AI adapter')

  async function* stream(
    adapter: NativeAdapter,
    options: any,
    snapshot: Snapshot,
    extension: NativeExtension | undefined,
    base: any,
  ): AsyncIterable<any> {
    if (!extension) {
      yield* original.streamWithSnapshot.call(adapter, options, snapshot)
      return
    }
    // A native selection validates and dispatches by its original id. A
    // mapped selection already owns the physical value; DSH only needs a
    // valid placeholder to enter its normal dispatch and cancellation path.
    const reasoning = extension.resolveReasoning(options)
    const mapped = reasoning.kind === 'mapped'
    const nativeEffort =
      reasoning.kind === 'native'
        ? reasoning.id
        : (base.reasoning?.defaultEffort ?? base.reasoning?.efforts?.[0]?.id)
    const profiles = new Map(snapshot.profiles)
    if (mapped)
      profiles.set(options.provider, {
        ...profiles.get(options.provider),
        reasoning: undefined,
      })
    const models = new Proxy(snapshot.models, {
      get(target, key) {
        const getModel = key === 'getModel' ? target.getModel : undefined
        if (typeof getModel === 'function')
          return (provider: string, modelId: string) => {
            const model = getModel.call(target, provider, modelId)
            const capacity = extension.model.context as
              { contextWindow?: number } | undefined
            return model &&
              provider === options.provider &&
              modelId === options.model &&
              !extension.tierOnly &&
              capacity?.contextWindow
              ? { ...model, contextWindow: capacity.contextWindow }
              : model
          }
        if (key === 'streamSimple')
          return (model: any, context: any, settings: any) => {
            // An omitted profile API may still resolve to a non-Responses SDK
            // model (notably the built-in Anthropic provider).
            if (extension.tierOnly && model.api !== 'openai-responses')
              return target.streamSimple(model, context, settings)
            const call = extension.prepare(options, reasoning)
            const {
              reasoning: _responses,
              reasoning_effort: _completions,
              ...payload
            } = call.payload as PreparedGptRequest
            const omitManualTier =
              call.manualUltrafast && model.api !== 'openai-responses'
            if (omitManualTier) delete payload.service_tier
            if (extension.tierOnly && payload.service_tier === undefined)
              return target.streamSimple(model, context, settings)
            const send = mapped
              ? target.stream.bind(target)
              : target.streamSimple.bind(target)
            return send(
              mapped
                ? {
                    ...model,
                    reasoning: reasoning.effort !== null,
                    thinkingLevelMap: undefined,
                  }
                : model,
              ultraContext(
                extension.omitLegacyUltraReplay &&
                  model.api === 'openai-responses' &&
                  model.compat?.supportsMidConvoEffort
                  ? withoutLegacyResponsesEffort(context)
                  : context,
                call.proactiveUltra === true,
              ),
              {
                ...settings,
                // The SDK owns Responses serialization, including the choice
                // between top-level effort and a session configuration update.
                ...(mapped
                  ? { reasoningEffort: reasoning.effort ?? undefined }
                  : {}),
                ...(omitManualTier
                  ? {}
                  : { serviceTier: payload.service_tier }),
                onPayload(body: Record<string, any>) {
                  const next = { ...body }
                  // Responses may normalize omitted strictness into required fields.
                  // Keep the harness's optional arguments optional on GPT routes.
                  if (
                    !extension.tierOnly &&
                    model.api === 'openai-responses' &&
                    Array.isArray(next.tools)
                  )
                    next.tools = next.tools.map((tool: Record<string, any>) =>
                      tool.type === 'function' && tool.strict === undefined
                        ? { ...tool, strict: false }
                        : tool,
                    )
                  if (mapped && model.api === 'openai-completions') {
                    // GPT adaptation explicitly owns this Chat Completions
                    // field, including for gateways with no SDK effort hint.
                    delete next.reasoning
                    delete next.reasoning_effort
                    if (reasoning.effort !== null)
                      next.reasoning_effort = reasoning.effort
                  }
                  return { ...next, ...payload }
                },
                onProviderStreamEvent: call.observe,
              },
            )
          }
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    yield* original.streamWithSnapshot.call(
      adapter,
      nativeEffort === options.reasoningEffort
        ? options
        : { ...options, reasoningEffort: nativeEffort },
      { ...snapshot, profiles, models },
    )
  }

  function modelInfo(
    this: NativeAdapter,
    snapshot: Snapshot,
    provider: string,
    model: string,
  ) {
    const base = original.modelInfo.call(this, snapshot, provider, model)
    const capture = owner(this, provider)
    const extension = capture?.(
      provider,
      model,
      base,
      snapshot,
      protocolOf(snapshot, provider, model),
    )
    return capture && extension ? capturedModel(capture, extension) : base
  }
  function prepareCall(
    this: NativeAdapter,
    provider: string,
    model: string,
    signal?: AbortSignal,
  ) {
    const capture = owner(this, provider)
    if (!capture)
      return original.prepareCall.call(this, provider, model, signal)
    const snapshot = this.current()
    const base = original.modelInfo.call(this, snapshot, provider, model)
    const extension = capture(
      provider,
      model,
      base,
      snapshot,
      protocolOf(snapshot, provider, model),
    )
    if (!extension)
      return original.prepareCall.call(this, provider, model, signal)
    return Promise.resolve({
      model: capturedModel(capture, extension),
      stream: (options: any) =>
        stream(this, options, snapshot, extension, base),
    })
  }
  function directStream(this: NativeAdapter, options: any) {
    const capture = owner(this, options.provider)
    if (!capture) return original.stream.call(this, options)
    const snapshot = this.current()
    const base = original.modelInfo.call(
      this,
      snapshot,
      options.provider,
      options.model,
    )
    return stream(
      this,
      options,
      snapshot,
      capture(
        options.provider,
        options.model,
        base,
        snapshot,
        protocolOf(snapshot, options.provider, options.model),
      ),
      base,
    )
  }
  const state = { owners, managedModels, restore }
  Object.defineProperty(prototype, bridgeOwner, {
    configurable: true,
    value: state,
  })
  prototype.modelInfo = modelInfo
  prototype.prepareCall = prepareCall
  prototype.stream = directStream
  return state

  function restore() {
    Reflect.deleteProperty(prototype, bridgeOwner)
    if (prototype.modelInfo === modelInfo)
      prototype.modelInfo = original.modelInfo
    if (prototype.prepareCall === prepareCall)
      prototype.prepareCall = original.prepareCall
    if (prototype.stream === directStream) prototype.stream = original.stream
  }
}
