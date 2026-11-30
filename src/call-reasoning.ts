import {
  LlmRuntime,
  type LlmCallConfig,
  type LlmResolvedModelInfo,
} from '@deepseek-ai/dsh-llm'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

// Published @deepseek-ai/dsh-llm lib/index.js for the supported host releases.
// These are independent of the Pi AI adapter fingerprints.
const reviewed = new Set([
  '8e541fc98a11897706a122fde1db42f8b2a41b3b354ba3fcb932e9a16929ac6a', // rc.1
  '6384b5f1e21404e997a41a31a22a079c9533f2ddc1ffd9148e684884ff62eb74', // rc.2–3
  '1ed664800193b1ee9906fdb6fb79971a5a2817c20b939d151bc0ec596c5827d2', // rc.4–5
  'cb0a38d1c75221538df88b7abc6f8d5f9d1cd1c456a20321c72a1a68b3428ea2', // alpha.1–2
])

type Info = LlmResolvedModelInfo
type Resolver = {
  normalizeModelInfo(registration: unknown, model: string, resolved: Info): Info
  resolveCallWithInfo(
    config: LlmCallConfig,
    info: Info,
  ): {
    config: LlmCallConfig
    context?: Info['context']
    modelInfo: Info
  }
}

export function installCallReasoningBridge(
  runtime: object,
  isManaged: (info: Info) => boolean,
): () => void {
  if (!Object.prototype.isPrototypeOf.call(LlmRuntime.prototype, runtime))
    return () => {} // A test double or another implementation owns its admission.
  const require = createRequire(import.meta.url)
  const source = readFileSync(require.resolve('@deepseek-ai/dsh-llm'))
  if (!reviewed.has(createHash('sha256').update(source).digest('hex')))
    throw new Error(
      'The installed DSH LLM runtime differs from the verified build',
    )

  const resolver = runtime as Resolver
  const normalizeDescriptor = Object.getOwnPropertyDescriptor(
    resolver,
    'normalizeModelInfo',
  )
  const resolveDescriptor = Object.getOwnPropertyDescriptor(
    resolver,
    'resolveCallWithInfo',
  )
  const normalize = resolver.normalizeModelInfo
  const resolve = resolver.resolveCallWithInfo
  if (typeof normalize !== 'function' || typeof resolve !== 'function')
    throw new Error('Unsupported DSH call reasoning boundary')

  // Transfer ownership through the host's normal detached/validated model info.
  // Only the specific adapter capture is authoritative, not the model id prefix.
  const managed = new WeakSet<Info>()
  const normalized: Resolver['normalizeModelInfo'] = function (
    this: Resolver,
    registration,
    model,
    info,
  ) {
    const value = normalize.call(this, registration, model, info)
    if (isManaged(info)) managed.add(value)
    return value
  }
  const resolved: Resolver['resolveCallWithInfo'] = function (
    this: Resolver,
    config,
    info,
  ) {
    const requested = config.reasoningEffort
    const reasoning = info.reasoning
    if (
      managed.has(info) &&
      config.provider === info.provider &&
      config.model === info.id &&
      typeof requested === 'string' &&
      requested.trim() &&
      reasoning &&
      !reasoning.efforts.some(({ id }) => id === requested)
    ) {
      // Admit the exact value for this call only. Keep host defaults, metadata,
      // middleware and the bound dispatch; never add this row to the picker.
      const accepted = resolve.call(this, config, {
        ...info,
        reasoning: {
          ...reasoning,
          efforts: [...reasoning.efforts, { id: requested, name: requested }],
        },
      })
      return { ...accepted, modelInfo: info }
    }
    return resolve.call(this, config, info)
  }
  Object.defineProperties(resolver, {
    normalizeModelInfo: {
      value: normalized,
      writable: true,
      configurable: true,
    },
    resolveCallWithInfo: {
      value: resolved,
      writable: true,
      configurable: true,
    },
  })
  return () => {
    if (resolver.normalizeModelInfo === normalized) {
      if (normalizeDescriptor)
        Object.defineProperty(
          resolver,
          'normalizeModelInfo',
          normalizeDescriptor,
        )
      else Reflect.deleteProperty(resolver, 'normalizeModelInfo')
    }
    if (resolver.resolveCallWithInfo === resolved) {
      if (resolveDescriptor)
        Object.defineProperty(
          resolver,
          'resolveCallWithInfo',
          resolveDescriptor,
        )
      else Reflect.deleteProperty(resolver, 'resolveCallWithInfo')
    }
  }
}
