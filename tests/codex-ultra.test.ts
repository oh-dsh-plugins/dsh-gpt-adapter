import { describe, expect, it } from 'vitest'
import { createRequestBridge } from '../src/bridge.js'
import {
  GPT_REASONING_LEVELS,
  mergeCapabilities,
  resolveCapabilities,
} from '../src/capabilities.js'
import {
  fetchCapabilityCatalog,
  restoreSnapshot,
  synchronize,
} from '../src/sync.js'
import { ultraContext, supportsProactiveUltra } from '../src/codex-ultra.js'
import type { ModelCapabilities, ReasoningChoice } from '../src/types.js'

const legacyPreset: ReasoningChoice[] = GPT_REASONING_LEVELS.map((id) => ({
  id,
  label: id,
  wireValue: id,
  source: 'catalog',
}))
const payload = (cap: ModelCapabilities, reasoningId?: string) =>
  createRequestBridge({
    currentSnapshot: () => undefined,
    resolveCapabilities: () => cap,
  }).prepare({
    modelId: cap.modelId,
    protocol: 'openai-responses',
    ...(reasoningId === undefined ? {} : { reasoningId }),
  })

async function fromListing(row: Record<string, unknown>) {
  const { snapshot } = await synchronize(
    {
      baseUrl: 'https://fixture.invalid/v1',
      apiKey: 'fixture',
      cacheIdentity: 'test',
      refreshIntervalMs: 1000,
    },
    undefined,
    async () => Response.json({ data: [row] }),
  )
  return snapshot.capabilities[String(row.id)]!
}

describe('Ultra only translates when a protocol mapping is declared', () => {
  it.each([
    ['gpt-6.2-astra', 'xhigh'],
    ['gpt-6.2-sol', 'xhigh'],
    ['gpt-6-sol', 'ultra'],
    ['gpt-unknown', 'ultra'],
  ])(
    'resolves %s with only a model ID, including a saved v0.2.24 preset',
    (id, expected) => {
      for (const override of [
        undefined,
        { reasoningChoices: legacyPreset, defaultReasoningId: 'ultra' },
      ]) {
        const cap = resolveCapabilities({ id }, 'test', override)
        expect(payload(cap, 'ultra').reasoning?.effort).toBe(expected)
        expect(payload(cap, 'max').reasoning?.effort).toBe('max')
        if (override) expect(payload(cap).reasoning?.effort).toBe(expected)
      }
      expect(legacyPreset.at(-1)?.wireValue).toBe('ultra')
    },
  )

  it.each([
    [['low', 'high', 'max', 'ultra'], 'high', 'high'],
    [['low', 'max', 'xhigh', 'ultra'], 'ultra', 'ultra'],
    [['low', 'high', 'ultra'], 'not-listed', 'not-listed'],
    [['ultra'], undefined, 'ultra'],
    [['none', 'ultra'], undefined, 'ultra'],
    [['none', 'max', 'ultra'], 'none', 'none'],
  ] as const)(
    'resolves a Codex model menu %j with preferred effort %s',
    async (levels, preferred, expected) => {
      const cap = await fromListing({
        id: 'gpt-gateway',
        supported_reasoning_levels: levels.map((effort) => ({
          effort,
          description: 'menu label',
        })),
        default_reasoning_level: 'ultra',
        multi_agent_reasoning_effort: preferred,
        multi_agent_version: 'v2',
      })
      expect(cap.reasoning.defaultId).toBe('ultra')
      expect(payload(cap).reasoning?.effort).toBe(expected)
      expect(cap.reasoning.choices.map((c) => c.id)).toEqual(levels)
    },
  )

  it.each([
    ['high', 'high'],
    [null, 'ultra'],
    ['ultra', 'ultra'],
    ['not-supported', 'not-supported'],
  ] as const)(
    'honors a partial override of a bundled model’s delegation preference (%s)',
    async (preferred, expected) => {
      const cap = await fromListing({
        id: 'gpt-6.2-sol',
        default_reasoning_level: 'ultra',
        multi_agent_reasoning_effort: preferred,
      })
      expect(payload(cap).reasoning?.effort).toBe(expected)
    },
  )

  it('accepts the official Codex catalog shape without consuming its instructions', async () => {
    const catalog = await fetchCapabilityCatalog(
      'https://fixture.invalid/catalog',
      async () =>
        Response.json({
          models: [
            {
              slug: 'gpt-test',
              base_instructions: 'never imported',
              supported_reasoning_levels: [
                { effort: 'low' },
                { effort: 'max' },
                { effort: 'ultra' },
              ],
              multi_agent_reasoning_effort: 'low',
              multi_agent_version: 'v2',
            },
          ],
        }),
    )
    expect(JSON.stringify(catalog)).not.toContain('never imported')
    const cap = resolveCapabilities(
      { id: 'gpt-test', capabilities: catalog.models['gpt-test']! },
      'test',
    )
    expect(payload(cap, 'ultra').reasoning?.effort).toBe('low')
  })

  it('does not turn a v2 declaration or a generated picker entry into Ultra support', async () => {
    const cap = await fromListing({
      id: 'gpt-6-luna',
      supported_reasoning_levels: ['high', 'max'],
      multi_agent_reasoning_effort: 'high',
      multi_agent_version: 'v2',
    })
    expect(payload(cap, 'ultra').reasoning?.effort).toBe('ultra')
    expect(supportsProactiveUltra(cap.modelId, cap)).toBe(false)
  })

  it('keeps full selections and respects explicit mappings despite a narrow advertised list', () => {
    const override = { reasoningMode: 'auto' as const }
    const id = 'gpt-6.2-sol'
    expect(
      resolveCapabilities(
        { id, capabilities: { supportsReasoning: false } },
        'fresh',
        override,
      ).reasoning.status,
    ).toBe('unsupported')
    const model = {
      id,
      capabilities: {
        reasoningChoices: [
          {
            id: 'low',
            label: 'Low',
            wireValue: 'low',
            source: 'upstream' as const,
          },
        ],
      },
    }
    expect(
      payload(
        resolveCapabilities(model, 'fresh', override, false, true),
        'ultra',
      ).reasoning?.effort,
    ).toBe('xhigh')
    expect(
      payload(resolveCapabilities(model, 'fresh', override, false, true), 'max')
        .reasoning?.effort,
    ).toBe('max')
    const custom = legacyPreset.map((c) =>
      c.id === 'ultra' ? { ...c, wireValue: 'high' } : c,
    )
    expect(
      payload(
        resolveCapabilities(model, 'custom', { reasoningChoices: custom }),
        'ultra',
      ).reasoning?.effort,
    ).toBe('high')
  })

  it('updates explicit automatic mode without inferring ownership from old source tags', () => {
    const id = 'gpt-6.2-sol'
    const upstream = {
      id,
      capabilities: {
        reasoningChoices: ['max', 'ultra'].map((id) => ({
          id,
          label: id,
          wireValue: id,
          source: 'upstream' as const,
        })),
        multiAgentReasoningEffort: 'max',
        defaultReasoningId: 'max',
      },
    }
    const saved = {
      supportsReasoning: true,
      defaultReasoningId: 'ultra',
      reasoningChoices: [
        {
          id: 'high',
          label: 'High',
          wireValue: 'high',
          source: 'upstream' as const,
        },
        {
          id: 'ultra',
          label: 'ultra → High',
          wireValue: 'high',
          source: 'upstream' as const,
        },
      ],
    }
    const automatic = resolveCapabilities(upstream, 'test', {
      reasoningMode: 'auto',
    })
    expect(automatic.reasoning.defaultId).toBe('max')
    expect(payload(automatic, 'ultra').reasoning?.effort).toBe('max')
    for (const source of ['user', 'catalog', 'upstream'] as const) {
      const manual = resolveCapabilities(upstream, 'test', {
        ...saved,
        reasoningChoices: saved.reasoningChoices.map((c) => ({ ...c, source })),
      })
      expect(manual.reasoning.defaultId).toBe('ultra')
      expect(payload(manual, 'ultra').reasoning?.effort).toBe('high')
    }
  })

  it('retains the declaration when recomputing a projected capability', async () => {
    const cap = await fromListing({
      id: 'gpt-fixture',
      supported_reasoning_levels: ['high', 'max', 'ultra'],
      multi_agent_reasoning_effort: 'high',
    })
    const merged = mergeCapabilities(
      cap,
      { multiAgentReasoningEffort: 'max' },
      'next',
    )
    expect(payload(cap, 'ultra').reasoning?.effort).toBe('high')
    expect(payload(merged, 'ultra').reasoning?.effort).toBe('max')
  })

  it('withdraws multi-agent metadata on a fresh listing and after cache restoration', async () => {
    const id = 'gpt-6-luna'
    const config = {
      baseUrl: 'https://fixture.invalid/v1',
      apiKey: 'fixture',
      cacheIdentity: 'test',
      refreshIntervalMs: 1000,
    }
    const listing = (hints: Record<string, unknown>) => async () =>
      Response.json({ data: [{ id, ...hints }] })
    const before = await synchronize(
      config,
      undefined,
      listing({
        supported_reasoning_levels: ['high', 'max', 'ultra'],
        multi_agent_reasoning_effort: 'high',
        multi_agent_version: 'v2',
        default_reasoning_level: 'ultra',
      }),
    )
    const fresh = listing({ supported_reasoning_levels: ['high', 'max'] })
    const after = await synchronize(config, before.snapshot, fresh)
    // Rebuild a cache made by a version that inherited these hints across HTTP 200s.
    const legacy = structuredClone(after.snapshot)
    Object.assign(legacy.models[0]!.capabilities!, {
      multiAgentReasoningEffort: 'high',
      multiAgentVersion: 'v2',
      ultraSupported: true,
      defaultReasoningId: 'ultra',
    })
    for (const snapshot of [after.snapshot, restoreSnapshot(config, legacy)!]) {
      const cap = resolveCapabilities(
        snapshot.models[0]!,
        'test',
        undefined,
        false,
        true,
      )
      expect(payload(cap, 'ultra').reasoning?.effort).toBe('ultra')
      expect(payload(cap).reasoning).toBeUndefined()
      expect(supportsProactiveUltra(id, cap)).toBe(false)
    }
  })

  it('distinguishes a partial listing from explicit default withdrawal, even with cached rows', async () => {
    const id = 'gpt-6.2-sol'
    const config = {
      baseUrl: 'https://fixture.invalid/v1',
      apiKey: 'fixture',
      cacheIdentity: 'defaults',
      refreshIntervalMs: 1000,
      catalog: {
        version: 'fixture',
        models: { [id]: { defaultReasoningId: 'high' } },
      },
    }
    const list = (fields: Record<string, unknown>) => async () =>
      Response.json(
        { data: [{ id, ...fields }] },
        { headers: { etag: '"models"' } },
      )
    const levels = {
      supported_reasoning_levels: ['low', 'medium', 'high', 'ultra'],
    }
    const { snapshot: missing } = await synchronize(
      config,
      undefined,
      list(levels),
    )
    expect(payload(missing.capabilities[id]!).reasoning?.effort).toBe('high')
    const { snapshot: remembered } = await synchronize(
      config,
      missing,
      list({ ...levels, default_reasoning_level: 'low' }),
    )
    const { snapshot: partial } = await synchronize(
      config,
      remembered,
      list(levels),
    )
    expect(payload(partial.capabilities[id]!).reasoning?.effort).toBe('low')
    const { snapshot: withdrawn } = await synchronize(
      config,
      partial,
      list({ ...levels, default_reasoning_level: null }),
    )
    const { snapshot: afterWithdrawal } = await synchronize(
      config,
      withdrawn,
      list(levels),
    )
    for (const snapshot of [
      withdrawn,
      afterWithdrawal,
      restoreSnapshot(config, afterWithdrawal)!,
    ])
      expect(payload(snapshot.capabilities[id]!).reasoning).toBeUndefined()

    // v3 cannot distinguish true withdrawal from its synthetic null.
    const legacy = structuredClone(withdrawn)
    legacy.tierMetadataVersion = 3
    const { snapshot: migrated } = await synchronize(
      config,
      restoreSnapshot(config, legacy),
      list(levels),
    )
    expect(payload(migrated.capabilities[id]!).reasoning).toBeUndefined()
    const { snapshot: reloaded } = await synchronize(
      config,
      restoreSnapshot(config, migrated),
      async (_url, init) => {
        expect(new Headers(init?.headers).get('if-none-match')).toBe('"models"')
        return new Response(null, { status: 304 })
      },
    )
    expect(payload(reloaded.capabilities[id]!).reasoning).toBeUndefined()
    const { snapshot: explicitlyReplaced } = await synchronize(
      config,
      reloaded,
      list({ ...levels, default_reasoning_level: 'medium' }),
    )
    expect(
      payload(explicitlyReplaced.capabilities[id]!).reasoning?.effort,
    ).toBe('medium')
  })

  it.each(['low', 'high'])(
    'does not let catalog default %s replace a default removed by the upstream list',
    async (catalogDefault) => {
      const id = 'gpt-6.2-sol'
      const config = {
        baseUrl: 'https://fixture.invalid/v1',
        apiKey: 'fixture',
        cacheIdentity: 'catalog-revival',
        refreshIntervalMs: 1000,
        catalog: {
          version: 'fixture',
          models: { [id]: { defaultReasoningId: catalogDefault } },
        },
      }
      const list = (fields: Record<string, unknown>) => async () =>
        Response.json(
          { data: [{ id, ...fields }] },
          { headers: { etag: '"models"' } },
        )
      const first = await synchronize(
        config,
        undefined,
        list({
          supported_reasoning_levels: ['low', 'high'],
          default_reasoning_level: 'high',
        }),
      )
      const second = await synchronize(
        config,
        first.snapshot,
        list({
          supported_reasoning_levels: ['low'],
        }),
      )
      expect(first.snapshot.models[0]!.capabilities?.defaultReasoningId).toBe(
        'high',
      )
      const restored = restoreSnapshot(
        config,
        structuredClone(second.snapshot),
      )!
      const unchanged = await synchronize(
        config,
        restored,
        async (_url, init) => {
          expect(new Headers(init?.headers).get('if-none-match')).toBe(
            '"models"',
          )
          return new Response(null, { status: 304 })
        },
      )
      const partial = await synchronize(config, unchanged.snapshot, list({}))
      for (const snapshot of [
        second.snapshot,
        restored,
        unchanged.snapshot,
        partial.snapshot,
      ]) {
        const row = snapshot.models[0]!
        expect(row.capabilities?.defaultReasoningId).toBeNull()
        expect(payload(snapshot.capabilities[id]!).reasoning).toBeUndefined()
        // The Host builds the full picker independently from the same facts.
        const cap = resolveCapabilities(
          {
            ...row,
            capabilities: {
              ...config.catalog.models[id],
              ...row.capabilities,
            },
          },
          'full-menu',
          undefined,
          false,
          true,
        )
        expect(cap.reasoning.choices.map(({ id }) => id)).toEqual(
          GPT_REASONING_LEVELS,
        )
        expect(payload(cap).reasoning).toBeUndefined()
        expect(payload(cap, 'low').reasoning?.effort).toBe('low')
      }
      const newDefault = await synchronize(
        config,
        partial.snapshot,
        list({
          supported_reasoning_levels: ['low'],
          default_reasoning_level: 'low',
        }),
      )
      expect(
        payload(newDefault.snapshot.capabilities[id]!).reasoning?.effort,
      ).toBe('low')
      const manual = await synchronize(
        { ...config, overrides: { [id]: { defaultReasoningId: 'low' } } },
        second.snapshot,
        list({}),
      )
      expect(payload(manual.snapshot.capabilities[id]!).reasoning?.effort).toBe(
        'low',
      )
    },
  )

  it('does not resurrect an explicitly removed default on a partial capability override', () => {
    const cap = resolveCapabilities(
      { id: 'gpt-6.2-sol', capabilities: { defaultReasoningId: null } },
      'before',
    )
    const merged = mergeCapabilities(cap, { contextWindow: 100000 }, 'after')
    expect(payload(merged).reasoning).toBeUndefined()
  })

  it('lets an upstream denial defeat automatic Ultra mappings but not an explicit manual mapping', async () => {
    const id = 'gpt-6.2-sol'
    for (const wireValue of ['ultra', 'xhigh']) {
      const config = {
        baseUrl: 'https://fixture.invalid/v1',
        apiKey: 'fixture',
        cacheIdentity: 'denied',
        refreshIntervalMs: 1000,
        catalog: {
          version: 'fixture',
          models: {
            [id]: {
              supportsReasoning: true,
              ultraSupported: true,
              multiAgentVersion: 'v2' as const,
              multiAgentReasoningEffort: 'xhigh',
              reasoningChoices: [
                {
                  id: 'ultra',
                  label: 'Ultra',
                  wireValue,
                  source: 'catalog' as const,
                },
              ],
            },
          },
        },
      }
      const fetchModels = async () =>
        Response.json({ data: [{ id, supports_reasoning: false }] })
      const { snapshot } = await synchronize(config, undefined, fetchModels)
      const cap = resolveCapabilities(
        {
          id,
          capabilities: {
            ...config.catalog.models[id],
            ...snapshot.models[0]!.capabilities,
          },
        },
        'denied',
        undefined,
        false,
        true,
      )
      expect(cap.reasoning.choices.map(({ id }) => id)).toEqual(
        GPT_REASONING_LEVELS,
      )
      expect(payload(cap, 'ultra').reasoning?.effort).toBe('ultra')
      expect(
        payload(snapshot.capabilities[id]!, 'ultra').reasoning?.effort,
      ).toBe('ultra')
      expect(supportsProactiveUltra(id, cap)).toBe(false)
      const manual = {
        reasoningChoices: [
          {
            id: 'ultra',
            label: 'Ultra',
            wireValue: 'high',
            source: 'user' as const,
          },
        ],
      }
      const manualCap = resolveCapabilities(
        {
          id,
          capabilities: {
            ...config.catalog.models[id],
            ...snapshot.models[0]!.capabilities,
          },
        },
        'manual',
        manual,
        false,
        true,
      )
      expect(payload(manualCap, 'ultra').reasoning?.effort).toBe('high')
      expect(supportsProactiveUltra(id, manualCap)).toBe(false)
    }
  })

  it('retains the saved ordinary choice and default with a single manual Ultra mapping', () => {
    const cap = resolveCapabilities(
      { id: 'gpt-6.2-sol' },
      'test',
      {
        defaultReasoningId: 'medium',
        reasoningChoices: [
          { id: 'ultra', label: 'Ultra', wireValue: 'high', source: 'user' },
        ],
      },
      false,
      true,
    )
    expect(cap.reasoning.defaultId).toBe('medium')
    expect(payload(cap).reasoning?.effort).toBe('medium')
    expect(payload(cap, 'medium').reasoning?.effort).toBe('medium')
    expect(payload(cap, 'ultra').reasoning?.effort).toBe('high')
  })

  it('does not leak a stale compiled capability directly supplied to the request bridge', () => {
    const cap = resolveCapabilities({ id: 'gpt-6.2-sol' }, 'old')
    cap.reasoning.choices = legacyPreset
    expect(payload(cap, 'ultra').reasoning?.effort).toBe('xhigh')
  })

  it('uses current, scoped delegation tools, never edits history or promotes query tools', () => {
    const tool = { name: 'scene_agent_start' },
      inspect = { name: 'list_subagent_models' }
    const context = {
      systemPrompt: 'Original',
      tools: [inspect],
      messages: [{ role: 'system', toolsAdded: [tool] }],
    }
    expect(ultraContext(context, true).systemPrompt).toContain(
      'Original\n\nUltra mode:',
    )
    const enriched = ultraContext(context, true)
    expect(ultraContext(enriched, true)).toBe(enriched)
    expect(context.systemPrompt).toBe('Original')
    expect(ultraContext(context, false)).toBe(context)
    const removed = {
      ...context,
      messages: [...context.messages, { role: 'system', toolsRemoved: [tool] }],
    }
    expect(ultraContext(removed, true)).toBe(removed)
    const forged = {
      ...context,
      messages: [{ role: 'user', toolsAdded: [tool] }],
    }
    expect(ultraContext(forged, true)).toBe(forged)
    for (const version of ['v1', 'disabled'] as const)
      expect(
        supportsProactiveUltra('gpt-test', {
          ultraSupported: true,
          multiAgentVersion: version,
        }),
      ).toBe(false)
    expect(
      supportsProactiveUltra('gpt-6-luna', { multiAgentVersion: 'v2' }),
    ).toBe(false)
  })

  it('respects a model-specific wire map and does not invent an effort on disabled models', () => {
    const cap = resolveCapabilities({ id: 'gpt-6.2-astra' }, 'test', {
      reasoningChoices: [
        { id: 'ultra', label: 'Ultra', wireValue: 'high', source: 'user' },
      ],
    })
    expect(payload(cap, 'ultra').reasoning?.effort).toBe('high')
    expect(
      resolveCapabilities(
        { id: 'gpt-6.2-astra', capabilities: { supportsReasoning: false } },
        'test',
      ).reasoning.choices,
    ).toEqual([])
  })
})
