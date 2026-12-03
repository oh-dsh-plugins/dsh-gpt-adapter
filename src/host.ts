import { Service, symbols, type Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, bindTypertRemote } from '@deepseek-ai/dsh-typert-protocol'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-hmr'
import type { SessionId } from '@deepseek-ai/dsh-client-connection/client'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { encodeReasoning } from './bridge.js'
import { activeReasoning, supportsProactiveUltra } from './codex-ultra.js'
import { ModelSynchronizer } from './runtime.js'
import { restoreSnapshot, syncCacheKey, syncConfigKey } from './sync.js'
import { JsonStorage } from './storage.js'
import {
  addressKey,
  profileAt,
  withProfile,
  type ProviderAddress,
  type ProviderEditorAddress,
} from './provider-address.js'
import {
  apply as applyPiAi,
  Config as NativeConfig,
  PiAiAdapter,
} from '@deepseek-ai/dsh-llm-pi-ai'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all'
import {
  contextWindowTokens,
  resolveContextWindow,
  validContextWindow,
  type ContextWindowMode,
  type ContextWindowResolution,
} from './context-window.js'
import {
  installNativeAdapterBridge,
  nativeModelOf,
  registeredAdapter,
  registeredNativeModel,
} from './native-adapter.js'
import {
  followsAutomaticReasoning,
  isGptModel,
  GPT_REASONING_LEVELS,
  reasoningForSelection,
  resolveCapabilities,
  type NativeReasoningPolicy,
  serviceTierForSelection,
} from './capabilities.js'
import {
  installSettingsOverlay,
  projectModel,
  type ContextWindowEdit,
  type ContextWindowWriter,
  type SettingsResolution,
} from './settings-overlay.js'
import {
  installCodexCompatibility,
  type CodexCompatibilityConfig,
  type CodexCompatibilityRuntime,
} from './codex.js'
import type {
  GptProtocol,
  ModelCapabilities,
  ModelOverride,
  ServiceTier,
  SpeedSelection,
  SyncConfig,
  SyncSnapshot,
  UpstreamModel,
} from './types.js'

type RouteOptions = {
  enabled: boolean
  allowUnadvertisedUltrafast?: boolean
  refreshIntervalMs: number
  capabilityCatalogUrl?: string
  overridesJSON: string
}

/** Validate the free-form JSON before it can reach native model projection. */
function parseModelOverrides(text: string): Record<string, ModelOverride> {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('模型覆盖需要是有效的 JSON')
  }
  const object = (entry: unknown): entry is Record<string, any> =>
    entry !== null && typeof entry === 'object' && !Array.isArray(entry)
  const nonempty = (entry: unknown): entry is string =>
    typeof entry === 'string' && entry.trim().length > 0
  if (!object(value)) throw new Error('模型覆盖需要是 JSON 对象')
  for (const [model, entry] of Object.entries(value)) {
    if (!object(entry)) throw new Error(`模型 ${model} 的覆盖需要是 JSON 对象`)
    const invalid = (field: string): never => {
      throw new Error(`模型 ${model} 的 ${field} 格式无效`)
    }
    if ('displayName' in entry && !nonempty(entry.displayName))
      invalid('displayName')
    if (
      'defaultReasoningId' in entry &&
      entry.defaultReasoningId !== null &&
      typeof entry.defaultReasoningId !== 'string'
    )
      invalid('defaultReasoningId')
    if ('reasoningMode' in entry && entry.reasoningMode !== 'auto')
      invalid('reasoningMode')
    if (
      'supportsReasoning' in entry &&
      typeof entry.supportsReasoning !== 'boolean'
    )
      invalid('supportsReasoning')
    if (
      entry.multiAgentReasoningEffort != null &&
      !nonempty(entry.multiAgentReasoningEffort)
    )
      invalid('multiAgentReasoningEffort')
    if (
      'multiAgentVersion' in entry &&
      !['v1', 'v2', 'disabled'].includes(entry.multiAgentVersion)
    )
      invalid('multiAgentVersion')
    if ('contextWindow' in entry && !validContextWindow(entry.contextWindow))
      throw new Error('上下文窗口必须是正的安全整数')
    if (
      'maxOutputTokens' in entry &&
      !validContextWindow(entry.maxOutputTokens)
    )
      invalid('maxOutputTokens')
    if (
      'defaultServiceTier' in entry &&
      !['default', 'fast', 'ultrafast'].includes(entry.defaultServiceTier)
    )
      invalid('defaultServiceTier')
    if (
      'inputModalities' in entry &&
      (!Array.isArray(entry.inputModalities) ||
        entry.inputModalities.some(
          (v: unknown) => v !== 'text' && v !== 'image',
        ))
    )
      invalid('inputModalities')
    for (const field of ['reasoningChoices', 'serviceTiers']) {
      if (!(field in entry)) continue
      const choices = entry[field]
      if (
        !Array.isArray(choices) ||
        (field === 'serviceTiers' && !choices.length)
      )
        invalid(field)
      const ids = new Set<string>()
      for (const choice of choices) {
        if (
          !object(choice) ||
          !nonempty(choice.id) ||
          !nonempty(choice.label) ||
          ids.has(choice.id)
        )
          invalid(field)
        ids.add(choice.id)
        if (
          'source' in choice &&
          !['user', 'upstream', 'catalog'].includes(choice.source)
        )
          invalid(field)
        if (field === 'serviceTiers') {
          if (
            !['default', 'fast', 'ultrafast'].includes(choice.id) ||
            !['default', 'fast', 'ultrafast', 'priority'].includes(
              choice.wireValue,
            )
          )
            invalid(field)
        } else if (
          !(choice.wireValue === null || nonempty(choice.wireValue)) ||
          (choice.id === 'off' && choice.wireValue === null)
        ) {
          invalid(field)
        }
      }
    }
  }
  return value as Record<string, ModelOverride>
}

const MANUAL_ULTRAFAST = {
  id: 'manual-ultrafast',
  label: 'Ultrafast',
  wireValue: 'ultrafast',
  source: 'user',
} as const

const MANUAL_SPEED = {
  defaultServiceTier: 'default',
  serviceTiers: [
    {
      id: 'default',
      label: 'Standard',
      wireValue: 'default',
      source: 'catalog',
    },
    MANUAL_ULTRAFAST,
  ],
} satisfies SpeedCapability

type SpeedCapability = {
  defaultServiceTier: ServiceTier
  serviceTiers: Array<
    ModelCapabilities['serviceTiers'][number] | typeof MANUAL_ULTRAFAST
  >
}

function effectiveSpeed(
  capability: SpeedCapability | undefined,
  saved: ServiceTier | undefined,
): ServiceTier {
  return saved && capability?.serviceTiers.some((tier) => tier.id === saved)
    ? saved
    : (capability?.defaultServiceTier ?? 'default')
}

function validSpeedCache(
  value: unknown,
): value is Record<string, SpeedSelection> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  return Object.entries(value).every(([key, tier]) => {
    if (!['default', 'fast', 'ultrafast', 'manual-ultrafast'].includes(tier))
      return false
    try {
      const parts: unknown = JSON.parse(key)
      return (
        Array.isArray(parts) &&
        parts.length === 3 &&
        parts.every((part) => typeof part === 'string')
      )
    } catch {
      return false
    }
  })
}

type SessionSpeeds = {
  sessionId: string
  speeds: Record<string, SpeedSelection>
}

function validSessionSpeeds(value: unknown): value is SessionSpeeds {
  if (
    !value ||
    typeof value !== 'object' ||
    !('sessionId' in value) ||
    typeof value.sessionId !== 'string' ||
    !('speeds' in value) ||
    !validSpeedCache(value.speeds)
  )
    return false
  return Object.keys(value.speeds).every(
    (key) => JSON.parse(key)[0] === value.sessionId,
  )
}

type SettingsRead = {
  rows: any[]
  providers: Map<string, ProviderAddress & { defaultBaseURL?: string }>
  owners: Map<string, object>
  routes: PluginConfig['routes']
  manualUltrafast: Record<string, boolean>
  manualUltrafastCleanup: Record<string, boolean>
  snapshots: Map<string, SyncSnapshot>
  overrides: Map<string, Record<string, ModelOverride>>
  models: WeakMap<object, Map<string, any>>
  upstream: Map<string, Map<string, UpstreamModel>>
  builtin: Map<string, Map<string, any>>
  outputDefaults: WeakMap<object, number>
}
export type PluginConfig = {
  routes: Record<string, RouteOptions>
  manualUltrafast?: Record<string, boolean>
  /** Persisted with enable so interrupted cleanup cannot restore old selections. */
  manualUltrafastCleanup?: Record<string, boolean>
  codexCompatibility?: Partial<CodexCompatibilityConfig>
}

export const name = 'gpt-adapter'
export const inject = ['settings', 'credentials', 'llm']
export const Config: z<
  PluginConfig,
  {
    routes: { get(): PluginConfig['routes'] }
    manualUltrafast: { get(): Record<string, boolean> }
    manualUltrafastCleanup: { get(): Record<string, boolean> }
    codexCompatibility: CodexCompatibilityConfig
  }
> = z
  .object({
    routes: z
      .dict(
        z.object({
          enabled: z.boolean().default(false),
          allowUnadvertisedUltrafast: z.boolean().default(false),
          refreshIntervalMs: z
            .number()
            .min(1000)
            .max(2147483647)
            .default(1800000),
          capabilityCatalogUrl: z.string(),
          overridesJSON: z.string().default('{}'),
        }),
      )
      .default({})
      .volatile(),
    manualUltrafast: z.dict(z.boolean()).default({}).volatile(),
    manualUltrafastCleanup: z.dict(z.boolean()).default({}).volatile(),
    codexCompatibility: z
      .object({
        enabled: z.boolean().default(true),
        codexHome: z.string(),
        importInstructions: z.boolean().default(true),
        importSkills: z.boolean().default(true),
        importMcpServers: z.boolean().default(true),
        importPluginResources: z.boolean().default(true),
        watch: z.boolean().default(true),
        pollIntervalMs: z.number().min(250).max(60000).default(2000),
        mcpIdleTimeoutMs: z.number().min(0).max(2147483647).default(60000),
        mcpAllowlist: z.array(String).default([]),
      })
      .default({}),
  })
  .i18n({
    en: {
      routes: {
        $description: 'GPT adaptation routes',
        $value: {
          enabled: 'Enable GPT adaptation',
          allowUnadvertisedUltrafast:
            'Allow manual Ultrafast selection (requires upstream support)',
          refreshIntervalMs: 'Sync interval (milliseconds)',
          capabilityCatalogUrl: 'Capability catalog URL',
          overridesJSON: 'Model capability overrides (JSON)',
        },
      },
      manualUltrafast: {
        $description: 'Manual Ultrafast by Responses provider',
        $value: 'Allow manual Ultrafast selection (requires upstream support)',
      },
      codexCompatibility: {
        $description: 'Codex compatibility',
        enabled: 'Enable Codex compatibility',
        codexHome: 'Codex home directory',
        importInstructions: 'Import instructions',
        importSkills: 'Import skills',
        importMcpServers: 'Import MCP servers',
        importPluginResources: 'Import enabled plugin resources',
        watch: 'Watch for configuration and resource changes',
        pollIntervalMs: 'Configuration poll interval (milliseconds)',
        mcpIdleTimeoutMs:
          'MCP idle retention (milliseconds; 0 keeps connections)',
        mcpAllowlist:
          'MCP server allowlist (empty imports all enabled servers)',
      },
    },
    zh: {
      routes: {
        $description: 'GPT 适配路由',
        $value: {
          enabled: '启用 GPT 自动适配',
          allowUnadvertisedUltrafast: '允许手动选择 Ultrafast（需要上游支持）',
          refreshIntervalMs: '同步间隔（毫秒）',
          capabilityCatalogUrl: '能力目录 URL',
          overridesJSON: '模型能力覆盖（JSON）',
        },
      },
      manualUltrafast: {
        $description: '按 Responses 提供商启用手动 Ultrafast',
        $value: '允许手动选择 Ultrafast（需要上游支持）',
      },
      codexCompatibility: {
        $description: 'Codex 兼容',
        enabled: '启用 Codex 兼容',
        codexHome: 'Codex 主目录',
        importInstructions: '导入指令',
        importSkills: '导入技能',
        importMcpServers: '导入 MCP 服务器',
        importPluginResources: '导入已启用插件的资源',
        watch: '监听配置和资源变化',
        pollIntervalMs: '配置轮询间隔（毫秒）',
        mcpIdleTimeoutMs: 'MCP 空闲保留时间（毫秒；0 表示保持连接）',
        mcpAllowlist: 'MCP 服务器允许名单（空列表导入所有已启用服务器）',
      },
    },
  })

type BaseModelInfo = {
  provider: string
  id: string
  name: string
  reasoning?: {
    efforts: readonly { id: string; name: string }[]
    defaultEffort?: string
  }
  [key: string]: unknown
}
type NativeRequest = { reasoningEffort?: string; sessionId?: string }
export type NativeReasoning =
  | { kind: 'native'; id?: string }
  | { kind: 'mapped'; effort: string | null; ultra: boolean }

function nativeReasoningDeclaration(
  value: unknown,
): NativeReasoningPolicy['configured'] {
  if (value === false) return false
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return undefined
  const choices = Object.entries(value).flatMap(([id, wireValue]) =>
    (typeof wireValue === 'string' && wireValue.length > 0) ||
    (id === 'off' && wireValue === null)
      ? [
          {
            id,
            label: id.charAt(0).toUpperCase() + id.slice(1),
            wireValue: wireValue as string | null,
            source: 'user' as const,
          },
        ]
      : [],
  )
  return choices.length ? choices : undefined
}

export type NativeExtension = {
  model: BaseModelInfo
  preserveReasoning?: boolean
  tierOnly?: boolean
  omitLegacyUltraReplay?: boolean
  resolveReasoning(options: NativeRequest): NativeReasoning
  prepare(
    options: NativeRequest,
    resolved?: NativeReasoning,
  ): {
    payload: Record<string, unknown>
    manualUltrafast?: boolean
    proactiveUltra?: boolean
    observe(event: unknown): void
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    gptModels: GptModels
  }
}

/** Source-mode Remote markers are consumed by the existing authenticated Gateway. */
export class GptModels extends Service {
  codex?: CodexCompatibilityRuntime
  contextWriter: ContextWindowWriter | undefined
  modelRevision: ((rows: any[], provider: string) => number) | undefined
  readonly typertRemote: ReturnType<typeof bindTypertRemote>
  private readonly runners = new Map<string, ModelSynchronizer>()
  private readonly runnerStates = new Map<
    string,
    { configuration: string; identity: string }
  >()
  private readonly snapshots = new Map<string, SyncSnapshot>()
  private readonly publications = new Map<string, Promise<void>>()
  private speeds = new Map<string, SpeedSelection>()
  private readonly manualSpeedEpochs = new Map<string, symbol>()
  private readonly previousSpeedStore = new JsonStorage(
    dshHomePath('storages', 'gpt-adapter', 'session-speeds'),
  )
  private readonly results = new Map<
    string,
    {
      provider: string
      manualUltrafast: boolean
      tier: { requested: string; actual?: string }
    }
  >()
  private readonly store = new JsonStorage(
    dshHomePath('storages', 'gpt-adapter'),
  )
  private readonly nativeDescribe: Context['settings']['describe']
  private closed = false
  private speedWrites: Promise<void> = Promise.resolve()
  private nativeRead: { snapshot: object; read: SettingsRead } | undefined
  private readonly addressOwners = new Map<
    string,
    { key: string; token: object }
  >()

  constructor(
    ctx: Context,
    private readonly options: PluginConfig,
    private readonly settingsNs: string,
    private readonly adapterState: (
      provider: string,
    ) => 'pending' | 'native' | 'ready' = () => 'ready',
  ) {
    super(ctx, 'gptModels')
    this.nativeDescribe = ctx.settings.describe.bind(ctx.settings)
    this.typertRemote = bindTypertRemote(this, 'gptModels')
    ctx.on('settings/document-updated', () => {
      this.nativeRead = undefined
    })
    ctx.on('llm/models-updated', () => {
      this.nativeRead = undefined
    })
    // Observe every directory transition before microtask reconciliation. An
    // A → B → A change must invalidate writes captured by the first owner.
    ctx.on('llm/adapters-updated', () => {
      this.readSettings()
    })
    ctx.on('credentials/reference-updated', (ref) => {
      if (this.closed) return
      const read = this.readSettings()
      for (const [provider, profile] of Object.entries(
        this.configuredProfiles(read),
      )) {
        if (this.apiKeyRef(provider, profile) !== ref) continue
        this.runners.get(provider)?.dispose()
        this.runners.delete(provider)
        this.snapshots.delete(provider)
        this.nativeRead = undefined
        if (this.routeOptions(provider, profile, read)?.enabled)
          this.startRunner(provider)
        this.ctx.emit('llm/models-updated', provider)
      }
    })
    ctx.on('api-session/removed', (sessionId) => {
      const prefix = JSON.stringify([sessionId]).slice(0, -1) + ','
      for (const key of this.results.keys())
        if (key.startsWith(prefix)) this.results.delete(key)
      void this.writeSpeeds((next) => {
        for (const key of next.keys())
          if (key.startsWith(prefix)) next.delete(key)
      }).catch((error) =>
        this.ctx.logger.warn('Session speed cleanup failed', error),
      )
    })
    ctx.effect(() => async () => {
      this.closed = true
      for (const runner of this.runners.values()) runner.dispose()
      this.nativeRead = undefined
      this.results.clear()
      await Promise.allSettled([
        ...this.publications.values(),
        this.speedWrites,
      ])
    })
  }

  async initialize(): Promise<void> {
    const loading = this.speedWrites.then(() =>
      this.store.withLock('speeds', async () => {
        const saved = await this.store.read('speeds', validSpeedCache)
        if (this.closed) return
        const next = new Map(Object.entries(saved ?? {}))
        if (
          !(await this.store.read(
            'session-speeds-migrated',
            (v): v is true => v === true,
          ))
        ) {
          const sessions =
            await this.previousSpeedStore.readAll(validSessionSpeeds)
          if (this.closed) return
          if (sessions.length) {
            const overridden = new Set(
              sessions.map(({ sessionId }) => sessionId),
            )
            for (const key of next.keys()) {
              if (overridden.has(JSON.parse(key)[0])) next.delete(key)
            }
            for (const { speeds } of sessions)
              for (const [key, value] of Object.entries(speeds))
                next.set(key, value)
            // The old release also reads this file. Record migration only after
            // the combined preference map has been committed.
            await this.store.write('speeds', Object.fromEntries(next))
            await this.store.write('session-speeds-migrated', true)
          }
        }
        this.speeds = next
      }),
    )
    this.speedWrites = loading.catch(() => undefined)
    await loading
    for (const provider of this.enabledProviders()) {
      const before = this.readSettings()
      const profile = this.configuredProfiles(before)[provider]
      if (!profile || !this.routeOptions(provider, profile, before)?.enabled)
        continue
      const state = this.routeState(provider, before)
      const identity = this.routeIdentity(provider, before)
      let initial = await this.store.read<SyncSnapshot>(`route:${provider}`)
      if (initial) {
        try {
          initial = restoreSnapshot(await this.routeConfig(provider), initial)
        } catch {
          initial = undefined
        }
      }
      if (this.closed) return
      // A credential event may have replaced this route while cache I/O waited.
      if (this.runners.has(provider)) continue
      const current = this.readSettings()
      const currentProfile = this.configuredProfiles(current)[provider]
      if (
        !currentProfile ||
        !this.routeOptions(provider, currentProfile, current)?.enabled
      )
        continue
      if (
        this.routeState(provider, current) !== state ||
        this.routeIdentity(provider, current) !== identity
      )
        initial = undefined
      if (initial) {
        this.snapshots.set(provider, structuredClone(initial))
        this.nativeRead = undefined
      }
      this.startRunner(provider, initial, current)
    }
    let scheduled = false
    const reconcile = () => {
      if (this.closed) return
      const read = this.readSettings()
      const profiles = this.configuredProfiles(read)
      const enabled = new Set(this.enabledProviders(read))
      const affected = new Set([...this.runners.keys(), ...enabled])
      for (const [provider, runner] of this.runners)
        if (!enabled.has(provider)) {
          runner.dispose()
          this.runners.delete(provider)
        }
      for (const provider of new Set([
        ...this.runnerStates.keys(),
        ...this.snapshots.keys(),
      ]))
        if (!Object.hasOwn(profiles, provider)) {
          this.runnerStates.delete(provider)
          this.snapshots.delete(provider)
        }
      for (const provider of enabled) {
        const previous = this.runnerStates.get(provider)
        const identity = this.routeIdentity(provider, read)
        if (previous && previous.identity !== identity) {
          this.snapshots.delete(provider)
          this.nativeRead = undefined
        }
        if (
          this.runners.has(provider) &&
          previous?.configuration !== this.routeState(provider, read)
        ) {
          this.runners.get(provider)!.dispose()
          this.runners.delete(provider)
        }
        if (!this.runners.has(provider))
          this.startRunner(provider, this.snapshots.get(provider), read)
      }
      for (const provider of affected)
        this.ctx.emit('llm/models-updated', provider)
    }
    const scheduleReconcile = () => {
      if (this.closed) return
      this.readSettings()
      if (scheduled) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        reconcile()
      })
    }
    this.ctx.on('llm/adapters-updated', scheduleReconcile)
    this.ctx.on('settings/document-updated', (ns) => {
      const read = this.readSettings()
      if (
        ns === this.settingsNs ||
        [...read.providers.values()].some((entry) => entry.settingsNs === ns)
      )
        scheduleReconcile()
    })
    // Settings events emitted during awaited cache work predate this listener.
    reconcile()
  }

  private readSettings(rows = this.nativeDescribe()): SettingsRead {
    const providers = new Map(
      this.ctx.llm
        .listConfigurableProviders()
        .filter(
          (entry) =>
            typeof entry.settingsNs === 'string' &&
            Array.isArray(entry.settingsPath),
        )
        .map(
          (entry) =>
            [
              entry.provider,
              { ...entry, settingsPath: [...entry.settingsPath] },
            ] as const,
        ),
    )
    const owners = new Map<string, object>()
    for (const provider of new Set([
      ...providers.keys(),
      ...this.addressOwners.keys(),
    ])) {
      const address = providers.get(provider)
      const key = address
        ? addressKey(address) + ':' + this.adapterState(provider)
        : ''
      const previous = this.addressOwners.get(provider)
      if (previous?.key !== key) {
        this.addressOwners.set(provider, { key, token: {} })
        if (previous) {
          this.runners.get(provider)?.dispose()
          this.runners.delete(provider)
          this.runnerStates.delete(provider)
          this.snapshots.delete(provider)
          this.nativeRead = undefined
        }
      }
      owners.set(provider, this.addressOwners.get(provider)!.token)
    }
    return {
      rows,
      providers,
      owners,
      routes: this.options.routes,
      manualUltrafast: this.options.manualUltrafast ?? {},
      manualUltrafastCleanup: this.options.manualUltrafastCleanup ?? {},
      snapshots: new Map(this.snapshots),
      overrides: new Map(),
      models: new WeakMap(),
      upstream: new Map(),
      builtin: new Map(),
      outputDefaults: new WeakMap(),
    }
  }

  private configuredProfiles(read = this.readSettings()): Record<string, any> {
    return Object.fromEntries(
      [...read.providers].flatMap(([provider, address]) => {
        if (this.adapterState(provider) !== 'ready') return []
        const descriptor = read.rows.find(
          (entry) => entry.ns === address.settingsNs,
        )
        const profile = profileAt(descriptor?.value, address.settingsPath)
        return profile ? [[provider, profile]] : []
      }),
    )
  }

  private assertOwnership(provider: string, read: SettingsRead): void {
    const current = this.readSettings()
    if (
      this.closed ||
      current.owners.get(provider) !== read.owners.get(provider) ||
      !current.providers.has(provider) ||
      this.adapterState(provider) !== 'ready'
    )
      throw new Error('配置归属已变更，请刷新后重试')
  }

  private modelIndex(read: SettingsRead, profile: Record<string, any>) {
    const key = profile.models ?? profile
    let index = read.models.get(key)
    if (!index) {
      index = new Map(
        (profile.models ?? []).map((model: any) => [model.id, model]),
      )
      read.models.set(key, index)
    }
    return index
  }

  private builtinIndex(read: SettingsRead, provider: string) {
    let index = read.builtin.get(provider)
    if (!index) {
      index = new Map(
        getBuiltinModels(provider as never).map((model) => [model.id, model]),
      )
      read.builtin.set(provider, index)
    }
    return index
  }

  private builtinModel(read: SettingsRead, provider: string, modelId: string) {
    return this.builtinIndex(read, provider).get(modelId)
  }

  /** Limit only an undeclared preset, never an explicit reasoning decision. */
  private resolveRouteCapabilities(
    provider: string,
    model: UpstreamModel,
    revision: string,
    profile: { api?: string; baseURL?: string; apiKeyEnv?: string },
    read: SettingsRead,
    override?: ModelOverride,
    nativeReasoning?: NativeReasoningPolicy,
    includeFullReasoningMenu = false,
  ): ModelCapabilities {
    const result = resolveCapabilities(
      model,
      revision,
      override,
      nativeReasoning,
      includeFullReasoningMenu,
    )
    if (
      !result.reasoning.fallback ||
      model.capabilities?.supportsReasoning !== undefined ||
      model.capabilities?.defaultReasoningId !== undefined ||
      override?.supportsReasoning !== undefined ||
      override?.defaultReasoningId !== undefined ||
      // Without an explicit key reference, native OAuth/ambient auth may repoint
      // the endpoint at dispatch. A configured URL alone is not evidence then.
      profile.apiKeyEnv === undefined
    )
      return result
    const builtin = this.builtinModel(read, provider, model.id)
    if (builtin?.reasoning !== false) return result
    const api = profile.api ?? builtin.api
    if (
      !['openai-responses', 'openai-completions'].includes(api) ||
      !['openai-responses', 'openai-completions'].includes(builtin.api)
    )
      return result
    // Native model materialization inherits reasoning independently of the API
    // override. Compare the endpoint using that API's actual SDK URL joining:
    // /v1 and /v1/ agree, while /v1// is a different endpoint.
    const path = api === 'openai-responses' ? '/responses' : '/chat/completions'
    const endpoint = (base: string) =>
      new URL(base + (base.endsWith('/') ? path.slice(1) : path)).href
    try {
      if (
        endpoint(profile.baseURL ?? builtin.baseUrl) !==
        endpoint(builtin.baseUrl)
      )
        return result
    } catch {
      return result
    }
    return resolveCapabilities(
      {
        ...model,
        capabilities: { ...model.capabilities, supportsReasoning: false },
      },
      revision,
      override,
      nativeReasoning,
      includeFullReasoningMenu,
    )
  }

  private upstreamModel(read: SettingsRead, provider: string, modelId: string) {
    let index = read.upstream.get(provider)
    if (!index) {
      index = new Map(
        read.snapshots
          .get(provider)
          ?.models.map((model) => [model.id, model]) ?? [],
      )
      read.upstream.set(provider, index)
    }
    return index.get(modelId)
  }

  private modelOverrides(read: SettingsRead, provider: string, profile: any) {
    let overrides = read.overrides.get(provider)
    if (!overrides) {
      overrides = parseModelOverrides(
        this.routeOptions(provider, profile, read)?.overridesJSON ?? '{}',
      )
      read.overrides.set(provider, overrides!)
    }
    return overrides!
  }

  private routeOptions(
    provider: string,
    profile?: Record<string, any>,
    read?: SettingsRead,
  ): RouteOptions | undefined {
    const explicit = (read?.routes ?? this.options.routes)[provider]
    if (explicit) return explicit
    profile ??= this.configuredProfiles(read)[provider]
    if (
      !profile ||
      !['openai-responses', 'openai-completions'].includes(
        profile.api ?? 'openai-responses',
      ) ||
      !profile.models?.some((model: { id: string }) => isGptModel(model))
    )
      return undefined
    return { enabled: true, refreshIntervalMs: 1800000, overridesJSON: '{}' }
  }

  enabledProviders(read = this.readSettings()): string[] {
    const profiles = this.configuredProfiles(read)
    return [
      ...new Set([...Object.keys(profiles), ...Object.keys(read.routes)]),
    ].filter(
      (provider) =>
        this.routeOptions(provider, profiles[provider], read)?.enabled &&
        profiles[provider],
    )
  }

  private startRunner(
    provider: string,
    initial?: SyncSnapshot,
    read = this.readSettings(),
  ): void {
    if (this.closed || this.runners.has(provider)) return
    this.runnerStates.set(provider, {
      configuration: this.routeState(provider, read),
      identity: this.routeIdentity(provider, read),
    })
    const runner = new ModelSynchronizer(
      () => this.routeConfig(provider),
      async (snapshot) => {
        await this.publish(
          provider,
          snapshot,
          () =>
            this.runners.get(provider) === runner &&
            runner.getStatus().state !== 'stopped',
        )
      },
      fetch,
      initial,
    )
    this.runners.set(provider, runner)
    runner.start()
  }

  private profile(provider: string, read = this.readSettings()) {
    const address = read.providers.get(provider)
    const descriptor = read.rows.find(
      (entry) => entry.ns === address?.settingsNs,
    )
    const profile = address
      ? profileAt(descriptor?.value, address.settingsPath)
      : undefined
    if (
      !address ||
      !descriptor ||
      !profile ||
      this.adapterState(provider) !== 'ready'
    )
      throw new Error('Configure this provider in Settings → Models first')
    return {
      address,
      descriptor,
      profile: profile as {
        api?: string
        apiKeyEnv?: string
        baseURL?: string
        models?: any[]
        [key: string]: any
      },
    }
  }

  private apiKeyRef(provider: string, profile: { apiKeyEnv?: string }) {
    return (
      profile.apiKeyEnv ??
      (provider === 'openai' ? 'OPENAI_API_KEY' : undefined)
    )
  }

  private async routeConfig(provider: string): Promise<SyncConfig> {
    const read = this.readSettings()
    const { profile } = this.profile(provider, read)
    const options = this.routeOptions(provider, profile, read)
    if (!options?.enabled) throw new Error('GPT adaptation is disabled')
    const protocol = profile.api ?? 'openai-responses'
    if (protocol !== 'openai-completions' && protocol !== 'openai-responses')
      throw new Error('GPT adaptation requires an OpenAI protocol')
    const ref = this.apiKeyRef(provider, profile)
    if (!ref)
      throw new Error('Save an API key on the existing provider card first')
    const credential = await this.ctx.credentials.resolve(credentialRef(ref))
    if (!credential) throw new Error('Provider API key is unavailable')
    this.assertOwnership(provider, read)
    const defaults = read.providers.get(provider)
    const baseUrl = profile.baseURL ?? defaults?.defaultBaseURL
    if (!baseUrl) throw new Error('Set the provider base URL')
    const overrides = parseModelOverrides(options.overridesJSON)
    return {
      baseUrl,
      apiKey: credential.value,
      cacheIdentity: `${provider}:${ref}`,
      protocol,
      refreshIntervalMs: options.refreshIntervalMs,
      ...(options.capabilityCatalogUrl
        ? { capabilityCatalogUrl: options.capabilityCatalogUrl }
        : {}),
      overrides,
    }
  }

  private routeState(provider: string, read: SettingsRead): string {
    const { profile } = this.profile(provider, read)
    const options = this.routeOptions(provider, profile, read)
    // This switch changes request selection, not the model-list runner inputs.
    const { allowUnadvertisedUltrafast: _, ...syncOptions } = options ?? {}
    return JSON.stringify([
      read.providers.get(provider),
      profile.api,
      profile.baseURL,
      profile.apiKeyEnv,
      options ? syncOptions : undefined,
    ])
  }

  private routeIdentity(provider: string, read: SettingsRead): string {
    const { profile } = this.profile(provider, read)
    return JSON.stringify([
      read.providers.get(provider),
      profile.api ?? 'openai-responses',
      profile.baseURL ?? read.providers.get(provider)?.defaultBaseURL,
      this.apiKeyRef(provider, profile),
      this.routeOptions(provider, profile, read)?.capabilityCatalogUrl ?? '',
    ])
  }

  private publish(
    provider: string,
    snapshot: SyncSnapshot,
    ownsRoute: () => boolean,
  ): Promise<void> {
    const work = (this.publications.get(provider) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.publishSnapshot(provider, snapshot, ownsRoute))
    this.publications.set(provider, work)
    const finished = () => {
      if (this.publications.get(provider) === work)
        this.publications.delete(provider)
    }
    void work.then(finished, finished)
    return work
  }

  private async publishSnapshot(
    provider: string,
    snapshot: SyncSnapshot,
    ownsRoute: () => boolean,
  ): Promise<void> {
    const assertOwner = () => {
      if (this.closed || !ownsRoute()) throw new Error('synchronizer stopped')
    }
    assertOwner()
    const read = this.readSettings()
    const state = this.routeState(provider, read)
    const assertCurrent = () => {
      assertOwner()
      if (this.routeState(provider, this.readSettings()) !== state)
        throw new Error('configuration changed during publication')
    }
    const config = await this.routeConfig(provider)
    assertCurrent()
    if (
      snapshot.cacheKey !== syncCacheKey(config) ||
      snapshot.configKey !== syncConfigKey(config)
    )
      throw new Error('configuration changed during publication')
    const { address, profile } = this.profile(provider, read)
    const existing = profile.models ?? []
    const ids = new Set(existing.map((model) => model.id))
    const added = snapshot.models
      .filter((model) => !model.stale && !ids.has(model.id))
      .map((model) => ({ id: model.id, name: model.displayName ?? model.id }))
    // Native catalog overrides cannot coexist with an explicit model list.
    // Keep catalog mode intact; discovery still updates the plugin snapshot.
    if (added.length && !Object.keys(profile.modelOverrides ?? {}).length) {
      const models = [...existing, ...added].map((model) =>
        this.editableModel(provider, model, ids.has(model.id), read),
      )
      const settings = this.ctx.settings as unknown as Parameters<
        typeof installSettingsOverlay
      >[0]
      await settings.write!(
        address.settingsNs,
        (current: any) => {
          assertCurrent()
          this.assertOwnership(provider, read)
          return withProfile(current, address.settingsPath, {
            ...profileAt(current, address.settingsPath),
            models,
          })
        },
        this.modelsRevision(read, provider),
        [[...address.settingsPath, 'models']],
      )
    }
    assertCurrent()
    await this.store.write(`route:${provider}`, snapshot, assertCurrent)
    assertCurrent()
    this.snapshots.set(provider, snapshot)
    this.nativeRead = undefined
    this.ctx.emit('llm/models-updated', provider)
  }

  @Remote
  codexStatus() {
    return (
      this.codex?.status() ?? { enabled: false, refreshing: false, items: [] }
    )
  }

  @Remote
  async refreshCodex(): Promise<void> {
    await this.codex?.refresh()
  }

  @Remote
  providerAddresses(): ProviderEditorAddress[] {
    type Mount = {
      options: { id: string }
      moduleNamespace?: { apply?: unknown }
      fiber?: { ctx: Context }
    }
    const read = this.readSettings()
    const activeSettings = new Set(read.rows.map((row) => row.ns))
    const editor = this.ctx.get?.('configEditor' as never) as
      { entries(): Mount[] } | undefined
    const mounts = new Map(
      editor
        ?.entries()
        .filter((entry) => entry.fiber && activeSettings.has(entry.options.id))
        .map((entry) => [entry.options.id, entry]),
    )
    return [...read.providers.values()].flatMap(
      ({ provider, settingsNs, settingsPath }) => {
        const mount = mounts.get(settingsNs)
        if (!mount) return []
        const address = { provider, settingsNs, settingsPath }
        const state = this.adapterState(provider)
        if (
          settingsPath.length === 2 &&
          settingsPath[0] === 'providers' &&
          settingsPath[1] === provider &&
          mount.moduleNamespace?.apply === applyPiAi &&
          state !== 'native'
        )
          return [address]
        if (settingsPath.length || state !== 'ready') return []
        try {
          const row = createRequire(import.meta.url)(
            '@deepseek-ai/dsh-llm-pi-ai/provider',
          )
          if (mount.moduleNamespace?.apply !== row.apply) return []
          const scoped = mount.fiber!.ctx.get('piAiProviders' as never) as
            | { [symbols.original]?: { ctx?: Context }; ctx?: Context }
            | undefined
          const owner = (scoped?.[symbols.original] ?? scoped)?.ctx?.fiber
          const discoveryNs = owner?.entry?.options.id
          // The registry can be provisioned by a child fiber of the adapter.
          return discoveryNs &&
            mounts.get(discoveryNs)?.moduleNamespace?.apply === applyPiAi
            ? [{ ...address, discoveryNs }]
            : []
        } catch {
          // Alpha.2 has no independent provider-row export.
          return []
        }
      },
    )
  }

  private assertCardAddress(
    provider: string,
    expected?: ProviderAddress,
  ): void {
    if (!expected) return
    const read = this.readSettings()
    const current = read.providers.get(provider)
    if (!current || addressKey(current) !== addressKey(expected))
      throw new Error('配置归属已变更，请刷新后重试')
    this.assertOwnership(provider, read)
  }

  @Remote
  status(provider: string, expectedAddress?: ProviderAddress) {
    this.assertCardAddress(provider, expectedAddress)
    const read = this.readSettings()
    const snapshot = read.snapshots.get(provider)
    const adapter = this.adapterState(provider)
    const capabilities =
      adapter === 'ready' ? { ...snapshot?.capabilities } : {}
    const profile = this.configuredProfiles(read)[provider]
    const options = this.routeOptions(provider, profile, read)
    const contextWindows: Record<string, ContextWindowResolution> = {}
    if (options?.enabled && profile) {
      const models = profile.models?.length
        ? profile.models
        : (snapshot?.models ?? [])
      for (const model of models) {
        const value = this.capability(
          provider,
          model.id,
          model.name as string | undefined,
          undefined,
          read,
        )
        if (value) {
          capabilities[model.id] = value
          contextWindows[model.id] = this.contextWindow(
            provider,
            model.id,
            undefined,
            undefined,
            read,
          )
        }
      }
    }
    return {
      enabled: options?.enabled ?? false,
      adapter,
      status: this.runners.get(provider)?.getStatus() ?? { state: 'idle' },
      models:
        snapshot?.models.map((model) => ({
          id: model.id,
          stale: model.stale ?? false,
        })) ?? [],
      capabilities,
      contextWindows,
      contextRevision: this.modelsRevision(read, provider),
      canConfigureUltrafastFallback: this.supportsManualUltrafast(
        provider,
        profile,
        read,
      ),
      optionsRevision: read.rows.find((row) => row.ns === this.settingsNs)
        ?.revision as number | undefined,
      options: {
        ...(options ?? {
          enabled: false,
          refreshIntervalMs: 1800000,
          overridesJSON: '{}',
        }),
        allowUnadvertisedUltrafast: this.manualUltrafastConfigured(
          provider,
          read,
        ),
      },
    }
  }

  @Remote
  modelStatus(provider: string, modelId: string) {
    const capability = this.speedCapability(provider, modelId)
    return {
      enabled: !!capability,
      serviceTiers: capability?.serviceTiers ?? [],
    }
  }

  @Remote
  reasoningManaged(provider: string, modelId: string): boolean {
    if (this.adapterState(provider) !== 'ready') return false
    const adapter = registeredAdapter(this.ctx.llm, provider)
    if (!adapter) return false
    const protocol = registeredNativeModel(adapter, provider, modelId)?.api
    return !!this.capability(
      provider,
      modelId,
      undefined,
      undefined,
      undefined,
      protocol ?? null,
    )
  }

  @Remote
  async configure(
    provider: string,
    enabled: boolean,
    overwriteReasoning?: boolean,
    expectedAddress?: ProviderAddress,
  ): Promise<void> {
    this.assertCardAddress(provider, expectedAddress)
    const read = this.readSettings()
    this.profile(provider, read)
    const descriptor = read.rows.find((entry) => entry.ns === this.settingsNs)
    if (!descriptor) throw new Error('GPT plugin settings unavailable')
    const assertCurrent = () => this.assertOwnership(provider, read)
    await this.writeProviderSettings(
      [
        {
          path: ['routes', provider],
          value: {
            ...read.routes[provider],
            enabled,
            refreshIntervalMs:
              read.routes[provider]?.refreshIntervalMs ?? 1800000,
            overridesJSON: read.routes[provider]?.overridesJSON ?? '{}',
          },
        },
      ],
      descriptor.revision,
      assertCurrent,
    )
    if (enabled && overwriteReasoning) {
      try {
        assertCurrent()
        await this.refresh(provider, true)
      } catch (cause) {
        throw new Error('自动适配已启用，思考等级未完成更新；请刷新核对', {
          cause,
        })
      }
    }
  }

  private async writeProviderSettings(
    updates: Array<{ path: string[]; value: unknown }>,
    revision: number | undefined,
    assertCurrent: () => void,
  ): Promise<void> {
    const settings = this.ctx.settings as unknown as Parameters<
      typeof installSettingsOverlay
    >[0]
    await settings.write!(
      this.settingsNs,
      (current) => {
        assertCurrent()
        for (const { path, value } of updates) {
          const parent = path.slice(0, -1)
          current = withProfile(current, parent, {
            ...profileAt(current, parent),
            [path.at(-1)!]: value,
          })
        }
        return current
      },
      revision,
      updates.map(({ path }) => path),
    )
  }

  private modelProtocol(
    provider: string,
    modelId: string,
    explicit: string | undefined,
    read: SettingsRead,
  ): string | undefined {
    if (explicit !== undefined) return explicit
    const builtin = this.builtinIndex(read, provider)
    const exact = builtin.get(modelId)?.api
    if (exact !== undefined) return exact
    const protocols = new Set([...builtin.values()].map((model) => model.api))
    return protocols.size === 1 ? protocols.values().next().value : undefined
  }

  private supportsManualUltrafast(
    provider: string,
    profile: { api?: string; models?: readonly { id: string }[] } | undefined,
    read: SettingsRead,
    modelId?: string,
  ): boolean {
    if (!profile || this.adapterState(provider) !== 'ready') return false
    if (profile.api !== undefined) return profile.api === 'openai-responses'
    const usesResponses = (id: string) =>
      this.modelProtocol(provider, id, profile.api, read) === 'openai-responses'
    return modelId !== undefined
      ? usesResponses(modelId)
      : (profile.models?.length
          ? profile.models
          : [...this.builtinIndex(read, provider).values()]
        ).some((model) => usesResponses(model.id))
  }

  private manualUltrafastConfigured(
    provider: string,
    read: SettingsRead,
  ): boolean {
    // Retain settings saved by older versions that stored this on the GPT route.
    return (
      read.manualUltrafast[provider] ??
      read.routes[provider]?.allowUnadvertisedUltrafast ??
      false
    )
  }

  private manualUltrafastEnabled(
    provider: string,
    modelId: string,
    profile: { api?: string; models?: readonly { id: string }[] },
    read: SettingsRead,
  ): boolean {
    return (
      this.manualUltrafastConfigured(provider, read) &&
      !read.manualUltrafastCleanup[provider] &&
      this.supportsManualUltrafast(provider, profile, read, modelId)
    )
  }

  private speedCapability(
    provider: string,
    modelId: string,
    read = this.readSettings(),
  ): SpeedCapability | undefined {
    const profile = this.configuredProfiles(read)[provider]
    if (!profile) return undefined
    const automatic = this.capability(
      provider,
      modelId,
      undefined,
      profile,
      read,
    )
    if (!this.manualUltrafastEnabled(provider, modelId, profile, read))
      return automatic
    if (!automatic) return MANUAL_SPEED
    return {
      ...automatic,
      serviceTiers: [...automatic.serviceTiers, MANUAL_ULTRAFAST],
    }
  }

  @Remote
  async setUltrafastFallback(
    provider: string,
    enabled: boolean,
    expectedRevision?: number,
    expectedAddress?: ProviderAddress,
  ): Promise<void> {
    this.assertCardAddress(provider, expectedAddress)
    const captured = this.readSettings()
    this.profile(provider, captured)
    const assertCurrent = () => this.assertOwnership(provider, captured)
    await this.queueSpeedWrite(async () => {
      assertCurrent()
      const read = this.readSettings()
      const { profile } = this.profile(provider, read)
      if (
        typeof enabled !== 'boolean' ||
        !this.supportsManualUltrafast(provider, profile, read)
      )
        throw new Error('Ultrafast fallback is unavailable for this provider')
      const descriptor = read.rows.find((entry) => entry.ns === this.settingsNs)
      if (!descriptor) throw new Error('GPT plugin settings unavailable')
      const revision = expectedRevision ?? descriptor.revision
      // Keep dormant selections inaccessible until cleanup is durable. The
      // marker shares the native enable commit and survives cleanup failures.
      const clearDormantSpeeds =
        enabled &&
        (!this.manualUltrafastConfigured(provider, read) ||
          read.manualUltrafastCleanup[provider] === true) &&
        revision === descriptor.revision
      await this.writeProviderSettings(
        [
          { path: ['manualUltrafast', provider], value: enabled },
          {
            path: ['manualUltrafastCleanup', provider],
            value: clearDormantSpeeds,
          },
        ],
        revision,
        assertCurrent,
      )
      if (clearDormantSpeeds) {
        try {
          assertCurrent()
          await this.clearUltrafastFallbackSpeeds(provider, assertCurrent)
          this.manualSpeedEpochs.set(provider, Symbol())
          const assertCleanupCurrent = () => {
            assertCurrent()
            const current = this.readSettings()
            if (
              !this.manualUltrafastConfigured(provider, current) ||
              !current.manualUltrafastCleanup[provider]
            )
              throw new Error('Ultrafast 设置已变更，请刷新后重试')
          }
          await this.writeProviderSettings(
            [{ path: ['manualUltrafastCleanup', provider], value: false }],
            this.readSettings().rows.find(
              (entry) => entry.ns === this.settingsNs,
            )?.revision,
            assertCleanupCurrent,
          )
        } catch (cause) {
          throw new Error('Ultrafast 回退已开启，偏好未完成清理；请刷新核对', {
            cause,
          })
        }
      }
      if (!enabled) {
        try {
          assertCurrent()
          this.manualSpeedEpochs.set(provider, Symbol())
          for (const [key, result] of this.results) {
            if (result.provider === provider && result.manualUltrafast)
              this.results.delete(key)
          }
          await this.clearUltrafastFallbackSpeeds(provider, assertCurrent)
        } catch (cause) {
          throw new Error('Ultrafast 回退已关闭，偏好未完成清理；请刷新核对', {
            cause,
          })
        }
      }
    })
  }

  private async clearUltrafastFallbackSpeeds(
    provider: string,
    assertCurrent: () => void,
  ): Promise<void> {
    await this.persistSpeeds((next) => {
      for (const [key, tier] of next) {
        if (tier !== MANUAL_ULTRAFAST.id) continue
        const [, savedProvider] = JSON.parse(key) as [string, string, string]
        if (savedProvider === provider) next.delete(key)
      }
    }, assertCurrent)
  }

  @Remote
  async updateOptions(
    provider: string,
    refreshIntervalMs: number,
    capabilityCatalogUrl: string,
    overridesJSON: string,
    expectedRevision?: number,
    expectedAddress?: ProviderAddress,
  ): Promise<void> {
    this.assertCardAddress(provider, expectedAddress)
    const read = this.readSettings()
    const { profile } = this.profile(provider, read)
    if (
      !Number.isInteger(refreshIntervalMs) ||
      refreshIntervalMs < 1000 ||
      refreshIntervalMs > 2147483647
    )
      throw new Error('同步间隔必须在 1 秒到 2147483647 毫秒之间')
    if (capabilityCatalogUrl) {
      let url: URL
      try {
        url = new URL(capabilityCatalogUrl)
      } catch {
        throw new Error('能力目录地址需要使用 HTTP 或 HTTPS')
      }
      if (!['http:', 'https:'].includes(url.protocol))
        throw new Error('能力目录地址需要使用 HTTP 或 HTTPS')
    }
    parseModelOverrides(overridesJSON)
    const descriptor = read.rows.find((entry) => entry.ns === this.settingsNs)
    if (!descriptor) throw new Error('GPT plugin settings unavailable')
    await this.writeProviderSettings(
      [
        {
          path: ['routes', provider],
          value: {
            ...read.routes[provider],
            enabled:
              this.routeOptions(provider, profile, read)?.enabled ?? false,
            refreshIntervalMs,
            capabilityCatalogUrl,
            overridesJSON,
          },
        },
      ],
      expectedRevision ?? descriptor.revision,
      () => this.assertOwnership(provider, read),
    )
  }

  @Remote
  async refresh(
    provider: string,
    overwriteReasoning?: boolean,
    expectedAddress?: ProviderAddress,
  ): Promise<void> {
    this.assertCardAddress(provider, expectedAddress)
    const runner = this.runners.get(provider)
    if (!runner) throw new Error('Enable GPT adaptation first')
    const snapshot = await runner.refresh()
    if (!overwriteReasoning) return
    const read = this.readSettings()
    const state = this.routeState(provider, read)
    const published = read.snapshots.get(provider)
    const assertCurrent = () => {
      if (
        this.closed ||
        this.runners.get(provider) !== runner ||
        runner.getStatus().state === 'stopped'
      )
        throw new Error('synchronizer stopped')
      if (
        this.routeState(provider, this.readSettings()) !== state ||
        this.snapshots.get(provider) !== published
      )
        throw new Error(
          'configuration changed during refresh; retry with the current provider settings',
        )
    }
    assertCurrent()
    const { profile } = this.profile(provider, read)
    const options = this.routeOptions(provider, profile, read)!
    const overrides = structuredClone(
      this.modelOverrides(read, provider, profile),
    )
    const upstream = new Map(
      snapshot.upstreamModels?.map((model) => [model.id, model]),
    )
    let changed = false
    for (const model of snapshot.models) {
      if (model.stale || !isGptModel(model)) continue
      const protocol = this.modelProtocol(provider, model.id, profile.api, read)
      if (protocol !== 'openai-responses' && protocol !== 'openai-completions')
        continue
      // Rebuild from automatic sources, excluding both native and plugin manual
      // reasoning overrides. Keep every unrelated override and native field.
      const raw = upstream.get(model.id) ?? { id: model.id }
      const { reasoning } = this.resolveRouteCapabilities(
        provider,
        {
          ...raw,
          capabilities: {
            ...snapshot.catalog?.models[model.id],
            ...raw.capabilities,
          },
        },
        snapshot.capabilities[model.id]?.capabilityRevision ?? 'gpt-preset',
        profile,
        read,
      )
      if (reasoning.status === 'unknown') continue
      const override = (overrides[model.id] ??= {})
      // Store the source decision, not this refresh's computed menu. Otherwise
      // an automatic Ultra mapping becomes indistinguishable from a manual one.
      if (
        override.reasoningMode === 'auto' &&
        override.supportsReasoning === undefined &&
        override.reasoningChoices === undefined &&
        override.defaultReasoningId === undefined
      )
        continue
      override.reasoningMode = 'auto'
      delete override.supportsReasoning
      delete override.reasoningChoices
      delete override.defaultReasoningId
      changed = true
    }
    if (!changed) return
    const descriptor = read.rows.find((row) => row.ns === this.settingsNs)
    if (!descriptor) throw new Error('GPT plugin settings unavailable')
    const settings = this.ctx.settings as unknown as Parameters<
      typeof installSettingsOverlay
    >[0]
    await settings.write!(
      this.settingsNs,
      (current) => {
        assertCurrent()
        current.routes ??= {}
        current.routes[provider] = {
          ...options,
          ...current.routes[provider],
          overridesJSON: JSON.stringify(overrides),
        }
        return current
      },
      descriptor.revision,
      [['routes', provider, 'overridesJSON']],
    )
  }

  @Remote
  async removeStale(
    provider: string,
    expectedAddress?: ProviderAddress,
  ): Promise<void> {
    this.assertCardAddress(provider, expectedAddress)
    const runner = this.runners.get(provider)
    if (!runner) throw new Error('Enable GPT adaptation first')
    const snapshot = runner.current()
    const staleIds =
      snapshot?.models
        .filter((model) => model.stale)
        .map((model) => model.id) ?? []
    if (!staleIds.length) return
    const read = this.readSettings()
    const state = this.routeState(provider, read)
    const assertCurrent = () => {
      if (
        this.closed ||
        this.runners.get(provider) !== runner ||
        runner.getStatus().state === 'stopped'
      )
        throw new Error('synchronizer stopped')
      if (this.routeState(provider, this.readSettings()) !== state)
        throw new Error('configuration changed during cleanup')
      const stale = new Set(
        this.snapshots
          .get(provider)
          ?.models.filter((model) => model.stale)
          .map((model) => model.id),
      )
      if (staleIds.some((id) => !stale.has(id)))
        throw new Error('model list changed during cleanup')
    }
    const config = await this.routeConfig(provider)
    assertCurrent()
    if (snapshot?.configKey !== syncConfigKey(config))
      throw new Error('configuration changed during cleanup; refresh first')
    const { address, profile } = this.profile(provider, read)
    const staleIdSet = new Set(staleIds)
    const nextModels = profile.models?.filter(
      (model) => !staleIdSet.has(model.id),
    )
    if (nextModels) {
      const models = nextModels.map((model) =>
        this.editableModel(provider, model, true, read),
      )
      const settings = this.ctx.settings as unknown as Parameters<
        typeof installSettingsOverlay
      >[0]
      await settings.write!(
        address.settingsNs,
        (current: any) => {
          assertCurrent()
          this.assertOwnership(provider, read)
          return withProfile(current, address.settingsPath, {
            ...profileAt(current, address.settingsPath),
            models,
          })
        },
        this.modelsRevision(read, provider),
        [[...address.settingsPath, 'models']],
      )
    }
    assertCurrent()
    await runner.removeStale(staleIds)
  }

  /** Internal model-list writes must use the same manual fields as native drafts. */
  private editableModel(
    provider: string,
    model: Record<string, any>,
    existing = true,
    read = this.readSettings(),
  ) {
    const capability = this.capability(
      provider,
      model.id,
      model.name,
      undefined,
      read,
    )
    if (!capability) return model
    const tokens = existing
      ? this.editableContextWindow(provider, model, read)
      : model.contextWindow
    const draft =
      tokens === undefined ? model : { ...model, contextWindow: tokens }
    if (capability.reasoning.fallback) return draft
    return projectModel(provider, draft, () => capability, undefined, false)
  }

  editableContextWindow(
    provider: string,
    model: Record<string, any>,
    read = this.readSettings(),
  ) {
    const context = this.contextWindow(
      provider,
      model.id,
      undefined,
      undefined,
      read,
    )
    return context.source === 'legacy-override'
      ? context.effectiveTokens
      : model.contextWindow
  }

  /** Resolve raw metadata separately from merged capabilities and cached overrides. */
  contextWindow(
    provider: string,
    modelId: string,
    nativeDefault?: number,
    profileOverride?: {
      defaultContextWindow?: number
      models?: Array<{ id: string; [key: string]: unknown }>
      modelOverrides?: Record<string, Record<string, unknown>>
    },
    read = this.readSettings(),
  ): ContextWindowResolution {
    const {
      address,
      descriptor,
      profile: storedProfile,
    } = this.profile(provider, read)
    const inherited = profileAt(descriptor.base, address.settingsPath)
    const profile = profileOverride
      ? { ...inherited, ...profileOverride }
      : storedProfile
    const overrides = this.modelOverrides(read, provider, profile)
    const row = profile.models?.length
      ? this.modelIndex(read, profile).get(modelId)
      : profile.modelOverrides?.[modelId]
    const snapshot = read.snapshots.get(provider)
    const raw = this.upstreamModel(read, provider, modelId)
    const userProfile =
      profileOverride ?? profileAt(descriptor.user, address.settingsPath)
    // Drafts replace the user layer; absent fields fall back to the inherited
    // profile. Schema defaults alone do not express a provider override.
    const providerDefault =
      userProfile?.defaultContextWindow ??
      (profile.defaultContextWindow !== 1000000 ||
      (descriptor.base === undefined && descriptor.user === undefined)
        ? profile.defaultContextWindow
        : undefined)
    const catalogModel = this.builtinModel(read, provider, modelId)
    return resolveContextWindow({
      modelId,
      legacy: overrides[modelId]?.contextWindow,
      native: row?.contextWindow,
      providerDefault,
      upstream: raw?.capabilities?.contextWindow,
      catalog: snapshot?.catalog?.models[modelId]?.contextWindow,
      nativeDefault:
        nativeDefault ??
        catalogModel?.contextWindow ??
        profile.defaultContextWindow,
    })
  }

  /** Both native form saves and the compatibility RPC validate the same budget. */
  validateContextWindow(
    provider: string,
    model: Record<string, any>,
    profile: Record<string, any>,
    read = this.readSettings(),
  ): void {
    const effective =
      model.contextWindow ??
      this.contextWindow(provider, model.id, undefined, profile, read)
        .defaultTokens
    const compaction = read.rows.find(
      (entry) => entry.ns === 'compaction-basic',
    )?.value as any
    const policy = compaction?.modelPolicies?.find(
      (entry: any) => entry.provider === provider && entry.model === model.id,
    )
    const headroom = policy?.headroomTokens ?? compaction?.headroomTokens ?? 0
    const { address, descriptor } = this.profile(provider, read)
    const inherited = profileAt(descriptor.base, address.settingsPath)
    let defaultMaxTokens = read.outputDefaults.get(profile)
    if (defaultMaxTokens === undefined) {
      defaultMaxTokens = NativeConfig({
        providers: {
          [provider]: {
            defaultMaxTokens:
              profile.defaultMaxTokens ?? inherited?.defaultMaxTokens,
          },
        },
      }).providers.get()[provider]!.defaultMaxTokens
      read.outputDefaults.set(profile, defaultMaxTokens)
    }
    // Match native catalog resolution: explicit model, catalog, provider default.
    const output =
      model.maxTokens ??
      this.builtinModel(read, provider, model.id)?.maxTokens ??
      defaultMaxTokens
    if (effective <= output + headroom)
      throw new Error('上下文窗口必须大于当前最大输出和压缩预留的总和')
  }

  contextWriteRevision(read = this.readSettings()): number | undefined {
    return read.rows.find((row) => row.ns === this.settingsNs)?.revision
  }

  /** Public form revisions also cover changes to projected model capacities. */
  private modelsRevision(read: SettingsRead, provider: string): number {
    if (this.modelRevision && this.configuredProfiles(read)[provider])
      return this.modelRevision(read.rows, provider)
    const address = read.providers.get(provider)
    return (
      read.rows.find((row) => row.ns === address?.settingsNs)?.revision ?? 0
    )
  }

  settingsResolution(rows: any[]): SettingsResolution {
    const read = this.readSettings(rows)
    return {
      addresses: [...read.providers.values()].filter(
        (address) =>
          this.adapterState(address.provider) === 'ready' &&
          !!profileAt(
            read.rows.find((row) => row.ns === address.settingsNs)?.value,
            address.settingsPath,
          ),
      ),
      owners: read.owners,
      assertCurrent: (addresses) => {
        for (const address of addresses)
          this.assertOwnership(address.provider, read)
      },
      resolve: (provider, model, profile) =>
        typeof model.id === 'string'
          ? this.capability(provider, model.id, model.name, profile, read)
          : undefined,
      writes: {
        editableContext: (provider, model) =>
          this.editableContextWindow(provider, model, read),
        validate: (provider, model, profile) =>
          this.validateContextWindow(provider, model, profile, read),
        revision: () => this.contextWriteRevision(read),
        saved: (edits, expected, assertCurrent) =>
          this.clearLegacyContext(edits, expected, assertCurrent),
      },
    }
  }

  /** Remove only legacy context fields after the matching native save commits. */
  async clearLegacyContext(
    edits: ContextWindowEdit[],
    expected: number | undefined,
    assertCurrent: () => void,
  ): Promise<void> {
    assertCurrent()
    const operations: Array<{ path: string[]; value: string }> = []
    for (const provider of new Set(edits.map((edit) => edit.provider))) {
      const text = this.options.routes[provider]?.overridesJSON
      if (!text) continue
      const overrides = parseModelOverrides(text)
      let changed = false
      for (const edit of edits.filter((entry) => entry.provider === provider)) {
        const override = overrides[edit.modelId]
        if (override && Object.hasOwn(override, 'contextWindow')) {
          delete override.contextWindow
          changed = true
        }
      }
      if (changed)
        operations.push({
          path: ['routes', provider, 'overridesJSON'],
          value: JSON.stringify(overrides),
        })
    }
    if (operations.length)
      await this.writeProviderSettings(operations, expected, assertCurrent)
  }

  @Remote
  async setContextWindow(
    provider: string,
    modelId: string,
    mode: ContextWindowMode,
    customTokens?: number,
    expectedRevision?: number,
    expectedAddress?: ProviderAddress,
  ): Promise<void> {
    this.assertCardAddress(provider, expectedAddress)
    const tokens = contextWindowTokens(mode, customTokens)
    const read = this.readSettings()
    const { profile } = this.profile(provider, read)
    if (!this.capability(provider, modelId, undefined, undefined, read))
      throw new Error('请先启用该 GPT 模型的自动适配')
    const index =
      profile.models?.findIndex((model) => model.id === modelId) ?? -1
    if (index < 0) throw new Error('模型已变更，请刷新后重试')
    if (!this.contextWriter) throw new Error('上下文设置暂不可用')
    await this.contextWriter(
      provider,
      modelId,
      tokens,
      expectedRevision ?? this.modelsRevision(read, provider),
    )
    this.ctx.emit('llm/models-updated', provider)
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  async setSpeed(
    sessionId: SessionId,
    provider: string,
    modelId: string,
    tier: SpeedSelection,
  ): Promise<void> {
    const key = JSON.stringify([sessionId, provider, modelId])
    await this.writeSpeeds((next) => {
      const read = this.readSettings()
      const capability = this.speedCapability(provider, modelId, read)
      if (!capability?.serviceTiers.some((choice) => choice.id === tier))
        throw new Error('This speed is unavailable for the selected model')
      next.set(key, tier)
    })
  }

  private writeSpeeds(
    change: (next: Map<string, SpeedSelection>) => void,
  ): Promise<void> {
    return this.queueSpeedWrite(() => this.persistSpeeds(change))
  }

  private queueSpeedWrite(work: () => Promise<void>): Promise<void> {
    const write = this.speedWrites.then(work)
    this.speedWrites = write.catch(() => undefined)
    return write
  }

  private async persistSpeeds(
    change: (next: Map<string, SpeedSelection>) => void,
    assertCurrent?: () => void,
  ): Promise<void> {
    await this.store.withLock('speeds', async () => {
      const saved = (await this.store.read('speeds', validSpeedCache)) ?? {}
      assertCurrent?.()
      const next = new Map(Object.entries(saved))
      change(next)
      if (
        next.size !== Object.keys(saved).length ||
        [...next].some(([key, value]) => saved[key] !== value)
      ) {
        await this.store.write(
          'speeds',
          Object.fromEntries(next),
          assertCurrent,
        )
      }
      this.speeds = next
    })
  }

  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  speed(sessionId: SessionId, provider: string, modelId: string) {
    const read = this.readSettings()
    const key = JSON.stringify([sessionId, provider, modelId])
    const saved = this.speeds.get(key)
    const capability = this.speedCapability(provider, modelId, read)
    return {
      selected:
        saved && capability?.serviceTiers.some((tier) => tier.id === saved)
          ? saved
          : (capability?.defaultServiceTier ?? 'default'),
      last: capability ? (this.results.get(key)?.tier ?? null) : null,
    }
  }

  /** The same effective capability supplies the native settings page and requests. */
  capability(
    provider: string,
    modelId: string,
    displayName?: string,
    profileOverride?: {
      api?: string
      baseURL?: string
      apiKeyEnv?: string
      reasoning?: string
      models?: Array<{ id: string; reasoningEfforts?: unknown }>
      modelOverrides?: Record<string, { reasoningEfforts?: unknown }>
    },
    read?: SettingsRead,
    nativeProtocol?: string | null,
    includeFullReasoningMenu = false,
    nativeFallback?: NativeReasoningPolicy['fallback'],
  ): ModelCapabilities | undefined {
    if (this.adapterState(provider) !== 'ready' || !isGptModel({ id: modelId }))
      return undefined
    read ??= this.readSettings()
    const profile = profileOverride ?? this.profile(provider, read).profile
    const options = this.routeOptions(provider, profile, read)
    if (!options?.enabled) return undefined
    const protocol =
      nativeProtocol === undefined
        ? this.modelProtocol(provider, modelId, profile.api, read)
        : nativeProtocol
    if (protocol !== 'openai-responses' && protocol !== 'openai-completions')
      return undefined
    const stored = this.modelOverrides(read, provider, profile)[modelId]
    const override = {
      ...(!followsAutomaticReasoning(stored) &&
      typeof profile.reasoning === 'string' &&
      profile.reasoning.length > 0
        ? { defaultReasoningId: profile.reasoning }
        : {}),
      ...stored,
    }
    const snapshot = read.snapshots.get(provider)
    const raw = this.upstreamModel(read, provider, modelId)
    const catalog = snapshot?.catalog?.models[modelId]
    const nativeModel = profile.models?.length
      ? this.modelIndex(read, profile).get(modelId)
      : profile.modelOverrides?.[modelId]
    const configured = nativeReasoningDeclaration(nativeModel?.reasoningEfforts)
    // Cached capabilities already contain old local overrides. Rebuild from
    // raw metadata so removing an override takes effect without a network refresh.
    const result = this.resolveRouteCapabilities(
      provider,
      {
        ...(raw ?? { id: modelId, ...(displayName ? { displayName } : {}) }),
        capabilities: {
          ...catalog,
          ...(catalog?.reasoningChoices
            ? {
                reasoningChoices: catalog.reasoningChoices.map((choice) => ({
                  ...choice,
                  source: 'catalog' as const,
                })),
              }
            : {}),
          ...raw?.capabilities,
        },
      },
      snapshot?.capabilities[modelId]?.capabilityRevision ?? 'gpt-preset',
      profile,
      read,
      override,
      {
        ...(configured === undefined ? {} : { configured }),
        ...(nativeFallback === undefined ? {} : { fallback: nativeFallback }),
      },
      includeFullReasoningMenu,
    )
    return {
      ...result,
      contextWindow: this.contextWindow(
        provider,
        modelId,
        undefined,
        undefined,
        read,
      ).effectiveTokens,
    }
  }

  /** Capture request controls for the version-checked native runtime extension. */
  capture(
    provider: string,
    modelId: string,
    base: BaseModelInfo,
    nativeSnapshot?: object,
    nativeProtocol?: string | null,
  ): NativeExtension | undefined {
    let read: SettingsRead
    if (nativeSnapshot && this.nativeRead?.snapshot === nativeSnapshot) {
      read = this.nativeRead.read
    } else {
      read = this.readSettings()
      if (nativeSnapshot) this.nativeRead = { snapshot: nativeSnapshot, read }
    }
    const profile = this.configuredProfiles(read)[provider]
    if (!profile) return undefined
    const protocol =
      nativeProtocol === undefined
        ? this.modelProtocol(provider, modelId, profile.api, read)
        : nativeProtocol
    if (protocol !== 'openai-responses' && protocol !== 'openai-completions')
      return undefined
    const nativeThinking = nativeModelOf(
      nativeSnapshot,
      provider,
      modelId,
    )?.thinkingLevelMap
    const native = base.reasoning
    const capabilities = this.capability(
      provider,
      modelId,
      base.name,
      profile,
      read,
      protocol,
      true,
      native?.efforts.length
        ? {
            choices: native.efforts.map(({ id, name }) => ({
              id,
              label: name,
              wireValue:
                nativeThinking?.[id] === undefined ? id : nativeThinking[id],
              source: 'catalog' as const,
            })),
            ...(native.defaultEffort === undefined
              ? {}
              : { defaultId: native.defaultEffort }),
          }
        : undefined,
    )
    const manualEnabled =
      protocol === 'openai-responses' &&
      this.adapterState(provider) === 'ready' &&
      this.manualUltrafastConfigured(provider, read) &&
      !read.manualUltrafastCleanup[provider]
    if (!capabilities && !manualEnabled) return undefined
    // Outside GPT adaptation, the manual switch only forwards a selected tier.
    const tierOnly = !capabilities
    const effectiveDefault = capabilities?.reasoning.defaultId
    const resolveReasoning = (options: NativeRequest): NativeReasoning => {
      const id = options.reasoningEffort
      const selection = id ?? effectiveDefault
      // Native Off can be an API switch instead of an effort field. Keep
      // that explicit convention, but do not run other choices through the
      // SDK's native effort allow-list or closest-level clamp.
      if (
        !capabilities ||
        (selection === undefined && capabilities.reasoning.nativeOmission) ||
        (selection === 'off' && capabilities.reasoning.nativeOff)
      )
        return id === undefined ? { kind: 'native' } : { kind: 'native', id }
      const selected = reasoningForSelection(capabilities, selection)
      return {
        kind: 'mapped',
        effort: selected?.wireValue ?? null,
        ultra: selected?.id === 'ultra',
      }
    }
    const speeds = this.speeds
    const manualEpoch = this.manualSpeedEpochs.get(provider)
    const model = capabilities
      ? {
          ...base,
          context: {
            ...((base.context as object) ?? {}),
            contextWindow: this.contextWindow(
              provider,
              modelId,
              (base.context as { contextWindow?: number } | undefined)
                ?.contextWindow,
              undefined,
              read,
            ).effectiveTokens,
          },
          name:
            capabilities.displayName === modelId
              ? base.name
              : capabilities.displayName,
        }
      : base
    if (capabilities)
      model.reasoning = {
        efforts: capabilities.reasoning.choices.map((choice) => ({
          id: choice.id,
          name: choice.label,
        })),
        ...(effectiveDefault ? { defaultEffort: effectiveDefault } : {}),
      }
    const ultraWire = capabilities?.reasoning.choices.find(
      ({ id }) => id === 'ultra',
    )?.wireValue
    return {
      model,
      preserveReasoning: !!capabilities?.reasoning.nativeConfigured,
      resolveReasoning,
      tierOnly,
      omitLegacyUltraReplay:
        typeof ultraWire === 'string' && ultraWire !== 'ultra',
      prepare: (options, resolved = resolveReasoning(options)) => {
        const key = JSON.stringify([options.sessionId ?? '', provider, modelId])
        const saved = speeds.get(key)
        // Plain 'ultrafast' records are ambiguous: use them only as an
        // automatic choice, never as permission to send a manual tier.
        const manualPermissionCurrent =
          manualEpoch === this.manualSpeedEpochs.get(provider) &&
          !this.options.manualUltrafastCleanup?.[provider]
        const manualUltrafast =
          manualEnabled &&
          manualPermissionCurrent &&
          saved === MANUAL_ULTRAFAST.id
        if (!capabilities && !manualUltrafast) {
          if (manualPermissionCurrent) this.results.delete(key)
          return { payload: {}, observe() {} }
        }
        const payload: Record<string, unknown> = capabilities
          ? {
              model: modelId,
              ...encodeReasoning(
                protocol,
                resolved.kind === 'mapped' ? resolved.effort : undefined,
              ),
              service_tier: serviceTierForSelection(
                capabilities,
                effectiveSpeed(
                  capabilities,
                  saved === 'manual-ultrafast' ? undefined : saved,
                ),
              ).wireValue,
            }
          : {}
        const proactiveUltra =
          resolved.kind === 'mapped' &&
          resolved.ultra &&
          activeReasoning('ultra', resolved.effort) &&
          supportsProactiveUltra(modelId, capabilities)
        if (manualUltrafast) payload.service_tier = MANUAL_ULTRAFAST.wireValue
        const tier: { requested: string; actual?: string } = {
          requested: String(payload.service_tier ?? 'default'),
        }
        const result = { provider, manualUltrafast, tier }
        if (!this.closed) {
          this.results.delete(key)
          this.results.set(key, result)
          if (this.results.size > 512)
            this.results.delete(this.results.keys().next().value!)
        }
        return {
          payload,
          manualUltrafast,
          proactiveUltra,
          observe: (event: unknown) => {
            const response =
              (
                event as {
                  response?: { service_tier?: string }
                  service_tier?: string
                } | null
              )?.response ?? (event as { service_tier?: string } | null)
            if (
              !this.closed &&
              this.results.get(key) === result &&
              typeof response?.service_tier === 'string'
            )
              tier.actual = response.service_tier
          },
        }
      },
    }
  }
}

export async function apply(
  ctx: Context,
  config: ReturnType<typeof Config>,
): Promise<void> {
  const require = createRequire(import.meta.url)
  const version = require('@deepseek-ai/dsh-llm-pi-ai/package.json').version
  const compatibility = JSON.parse(
    readFileSync(new URL('./compatibility.json', import.meta.url), 'utf8'),
  ) as { runtimes: Array<{ adapterVersion: string; sourceSha256: string }> }
  const runtime = compatibility.runtimes.find(
    (entry) => entry.adapterVersion === version,
  )
  if (!runtime)
    throw new Error(
      `Unsupported DSH Pi AI adapter ${version}; expected ${compatibility.runtimes.map((entry) => entry.adapterVersion).join(', ')}`,
    )
  const sourceHash = createHash('sha256')
    .update(readFileSync(require.resolve('@deepseek-ai/dsh-llm-pi-ai')))
    .digest('hex')
  if (sourceHash !== runtime.sourceSha256)
    throw new Error(
      'The installed DSH Pi AI adapter differs from the verified build',
    )
  ctx.effect(() => ctx.settings.configure({ auto: false }))
  const service = new GptModels(
    ctx,
    {
      get routes() {
        return config.routes.get() as PluginConfig['routes']
      },
      get manualUltrafast() {
        return config.manualUltrafast.get()
      },
      get manualUltrafastCleanup() {
        return config.manualUltrafastCleanup.get()
      },
    },
    ctx.fiber.entry?.options.id ?? name,
    (provider) => {
      const adapter = registeredAdapter(ctx.llm, provider)
      if (adapter === undefined) return 'pending'
      return adapter !== null &&
        Object.prototype.isPrototypeOf.call(PiAiAdapter.prototype, adapter)
        ? 'ready'
        : 'native'
    },
  )
  service.codex = installCodexCompatibility(ctx, config.codexCompatibility)
  ctx.effect(() =>
    installNativeAdapterBridge(
      PiAiAdapter.prototype as unknown as Parameters<
        typeof installNativeAdapterBridge
      >[0],
      (provider, model, base, snapshot, protocol) =>
        service.capture(provider, model, base, snapshot, protocol),
      ctx.llm,
    ),
  )
  ctx.effect(() => {
    const providers = service.enabledProviders()
    const dispose = installSettingsOverlay(
      ctx.settings as unknown as Parameters<typeof installSettingsOverlay>[0],
      (provider, model, profile) =>
        typeof model.id === 'string'
          ? service.capability(provider, model.id, model.name, profile)
          : undefined,
      undefined,
      (rows) => service.settingsResolution(rows),
      (listener) =>
        (ctx.on as (name: string, callback: () => void) => () => void)(
          'app-boot/config-reload',
          listener,
        ),
    )
    service.contextWriter = dispose.setContextWindow
    service.modelRevision = dispose.modelRevision
    return () => {
      service.contextWriter = undefined
      service.modelRevision = undefined
      dispose()
      for (const provider of providers) ctx.emit('llm/models-updated', provider)
    }
  })
  await service.initialize()
  for (const provider of service.enabledProviders())
    ctx.emit('llm/models-updated', provider)
}
