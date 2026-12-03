import z from '@deepseek-ai/schemastery'
import { symbols } from '@deepseek-ai/cordis'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { ModelCapabilities } from './types.js'
import { validContextWindow } from './context-window.js'
import {
  addressKey,
  profileAt,
  withProfile,
  type ProviderAddress,
} from './provider-address.js'

type JsonObject = Record<string, any>
type SettingsLike = {
  describe(options?: any): any[]
  write?: (
    ns: string,
    change: (current: any, base: any, schema: any) => any,
    expected?: number,
    paths?: string[][],
  ) => Promise<void>
}
export type CapabilityResolver = (
  provider: string,
  model: JsonObject,
  profile?: JsonObject,
) => ModelCapabilities | undefined

export type ContextWindowEdit = {
  provider: string
  modelId: string
  previousTokens: number | undefined
  appliedTokens: number | undefined
}
type ContextWrites = {
  editableContext?(provider: string, model: JsonObject): number | undefined
  validate?(provider: string, model: JsonObject, profile: JsonObject): void
  revision(): number | undefined
  saved(
    edits: ContextWindowEdit[],
    revision: number | undefined,
    assertCurrent: () => void,
  ): Promise<void>
}
export type SettingsResolution = {
  resolve: CapabilityResolver
  writes?: ContextWrites
  addresses?: readonly ProviderAddress[]
  owners?: ReadonlyMap<string, object>
  assertCurrent?(addresses: readonly ProviderAddress[]): void
}
export type ContextWindowWriter = (
  provider: string,
  modelId: string,
  tokens: number | undefined,
  expected?: number,
) => Promise<void>

function managesReasoning(capability: ModelCapabilities) {
  return (
    capability.reasoning.status !== 'unknown' &&
    !capability.reasoning.nativeConfigured
  )
}

export function projectModel(
  provider: string,
  model: JsonObject,
  resolve: CapabilityResolver,
  profile?: JsonObject,
  includeContext = true,
): JsonObject {
  const capability = resolve(provider, model, profile)
  if (!capability) return model
  return {
    ...model,
    ...(includeContext && validContextWindow(capability.contextWindow)
      ? { contextWindow: capability.contextWindow }
      : {}),
    ...(!managesReasoning(capability)
      ? {}
      : {
          reasoningEfforts:
            capability.reasoning.status === 'unsupported'
              ? false
              : Object.fromEntries(
                  capability.reasoning.choices.map((choice) => [
                    choice.id,
                    choice.wireValue,
                  ]),
                ),
        }),
  }
}

/** A view of native configuration; the original object and its stored fields stay intact. */
export function projectConfiguration(
  value: JsonObject | undefined,
  resolve: CapabilityResolver,
): JsonObject | undefined {
  if (!value?.providers || typeof value.providers !== 'object') return value
  return {
    ...value,
    providers: Object.fromEntries(
      Object.entries(value.providers).map(([provider, raw]) => {
        const profile = raw as JsonObject
        return [
          provider,
          Array.isArray(profile?.models)
            ? {
                ...profile,
                models: profile.models.map((model: JsonObject) =>
                  projectModel(provider, model, resolve, profile),
                ),
              }
            : profile,
        ]
      }),
    ),
  }
}

function projectSchema(
  json: any,
  levels: Set<string>,
  preserveNativeLevels: boolean,
  root = false,
): any {
  if (!json) return json
  const schema = new z(json)
  const profile = root ? schema : schema.dict?.providers?.inner
  const efforts = profile?.dict?.models?.inner?.dict?.reasoningEfforts
  const keys = efforts?.list?.find(
    (branch: any) => branch.type === 'dict',
  )?.sKey
  if (!keys?.list) throw new Error('Unsupported native Models reasoning schema')
  const offered = preserveNativeLevels
    ? [...new Set([...keys.list.map((entry: any) => entry.value), ...levels])]
    : [...levels]
  keys.list = offered.map((level) => z.const(level))
  return schema.toJSON()
}

/** Restore only plugin-managed fields before the native Config validates a save. */
function nativeWrite(
  next: JsonObject,
  current: JsonObject,
  base: JsonObject,
  resolve: CapabilityResolver,
  contextEdits: ContextWindowEdit[],
  contextWrites?: ContextWrites,
): JsonObject {
  if (!next.providers) return next
  return {
    ...next,
    providers: Object.fromEntries(
      Object.entries(next.providers).map(([provider, raw]) => {
        const profile = raw as JsonObject
        const inherited = base?.providers?.[provider] ?? {}
        const ownershipProfile = {
          ...inherited,
          ...current.providers?.[provider],
        }
        const effectiveProfile = { ...inherited, ...profile }
        const ownsModels = Array.isArray(profile?.models)
        const models = ownsModels
          ? profile.models
          : inherited.models?.map((model: JsonObject) =>
              projectModel(provider, model, resolve, ownershipProfile),
            )
        if (!Array.isArray(models)) return [provider, profile]
        const previous: JsonObject[] = ownershipProfile.models ?? []
        const previousById = new Map<string, JsonObject>()
        for (const row of previous)
          if (!previousById.has(row.id)) previousById.set(row.id, row)
        const savedModels = models.map((model: JsonObject) => {
          const original = previousById.get(model.id)
          const capability = resolve(provider, model, ownershipProfile)
          if (!capability) return model
          const managed = projectModel(
            provider,
            model,
            resolve,
            ownershipProfile,
          )
          if (
            managesReasoning(capability) &&
            original &&
            JSON.stringify(model.reasoningEfforts) !==
              JSON.stringify(managed.reasoningEfforts)
          )
            throw new Error(
              'GPT 思考等级由插件预设管理；请刷新后重试，或在模型能力覆盖中修改，停用自动适配可恢复原生编辑。',
            )
          const restored = { ...model }
          const projectedContext = original
            ? projectModel(provider, original, resolve, ownershipProfile)
                .contextWindow
            : undefined
          const editedContext =
            ownsModels &&
            (original
              ? model.contextWindow !== projectedContext
              : Object.hasOwn(model, 'contextWindow'))
          const budgetChanged =
            editedContext ||
            !original ||
            model.maxTokens !== original.maxTokens ||
            (model.maxTokens === undefined &&
              effectiveProfile.defaultMaxTokens !==
                ownershipProfile.defaultMaxTokens) ||
            (model.contextWindow === undefined &&
              effectiveProfile.defaultContextWindow !==
                ownershipProfile.defaultContextWindow)
          if (!editedContext) {
            if (original && Object.hasOwn(original, 'contextWindow'))
              restored.contextWindow = original.contextWindow
            else delete restored.contextWindow
          } else {
            if (
              model.contextWindow !== undefined &&
              !validContextWindow(model.contextWindow)
            )
              throw new Error('上下文窗口必须是正的安全整数')
            contextEdits.push({
              provider,
              modelId: model.id,
              previousTokens: original?.contextWindow,
              appliedTokens: model.contextWindow,
            })
          }
          if (budgetChanged)
            contextWrites?.validate?.(
              provider,
              editedContext
                ? model
                : { ...model, contextWindow: capability.contextWindow },
              profile,
            )
          if (managesReasoning(capability)) {
            if (original && Object.hasOwn(original, 'reasoningEfforts'))
              restored.reasoningEfforts = structuredClone(
                original.reasoningEfforts,
              )
            else delete restored.reasoningEfforts
          }
          return restored
        })
        // Validate inherited models without materializing a user-owned array.
        return [
          provider,
          ownsModels ? { ...profile, models: savedModels } : profile,
        ]
      }),
    ),
  }
}

function projectAddresses(
  value: any,
  addresses: readonly ProviderAddress[],
  resolve: CapabilityResolver,
) {
  for (const address of addresses) {
    const profile = profileAt(value, address.settingsPath)
    if (!Array.isArray(profile?.models)) continue
    value = withProfile(value, address.settingsPath, {
      ...profile,
      models: profile.models.map((model: JsonObject) =>
        projectModel(address.provider, model, resolve, profile),
      ),
    })
  }
  return value
}

function restoreAddresses(
  next: any,
  current: any,
  base: any,
  addresses: readonly ProviderAddress[],
  resolve: CapabilityResolver,
  edits: ContextWindowEdit[],
  writes?: ContextWrites,
) {
  for (const address of addresses) {
    const profile = profileAt(next, address.settingsPath)
    if (!profile) continue
    const wrap = (value: any) => ({
      providers: { [address.provider]: profileAt(value, address.settingsPath) },
    })
    const restored = nativeWrite(
      wrap(next),
      wrap(current),
      wrap(base),
      resolve,
      edits,
      writes,
    )
    next = withProfile(
      next,
      address.settingsPath,
      restored.providers[address.provider],
    )
  }
  return next
}

/** Dispose returns the native settings page to its original schema and values. */
export function installSettingsOverlay(
  settings: SettingsLike,
  resolve: CapabilityResolver,
  contextWrites?: ContextWrites,
  prepare?: (rows: any[]) => SettingsResolution,
  onConfigCommit?: (listener: () => void) => () => void,
) {
  // Cordis returns a fresh tracing proxy on service access. Patch the actual
  // service so every caller sees the view, and disposal can compare identities.
  settings = (settings as any)[symbols.original] ?? settings
  const originalDescribe = settings.describe
  const originalWrite = settings.write
  let pendingWrite: Promise<unknown> = Promise.resolve()
  function serialize<T>(action: () => Promise<T>): Promise<T> {
    const work = pendingWrite.then(action)
    pendingWrite = work.catch(() => undefined)
    return work
  }
  // Keep automatic capacities and compatibility fallbacks in the effective view.
  // The editable draft exposes native fields so their first manual save sticks.
  function operation(rows?: any[]) {
    const scope: SettingsResolution = prepare?.(
      rows ?? originalDescribe.call(settings),
    ) ?? {
      resolve,
      ...(contextWrites === undefined ? {} : { writes: contextWrites }),
    }
    const editableResolve: CapabilityResolver = (provider, model, profile) => {
      const capability = scope.resolve(provider, model, profile)
      if (!capability) return undefined
      const manual = scope.writes?.editableContext
        ? scope.writes.editableContext(provider, model)
        : model.contextWindow
      const projected = { ...capability }
      if (capability.reasoning.fallback)
        projected.reasoning = { status: 'unknown', choices: [] }
      if (manual === undefined) delete projected.contextWindow
      else projected.contextWindow = manual
      return projected
    }
    const addresses =
      scope.addresses ??
      Object.keys(
        (rows ?? originalDescribe.call(settings)).find(
          (row) => row.ns === 'llm-pi-ai',
        )?.value?.providers ?? {},
      ).map((provider) => ({
        provider,
        settingsNs: 'llm-pi-ai',
        settingsPath: ['providers', provider],
      }))
    return { ...scope, addresses, editableResolve }
  }
  function addressesFor(ns: string, scope: ReturnType<typeof operation>) {
    return scope.addresses.filter((address) => address.settingsNs === ns)
  }
  function projectLayers(row: any, scope: ReturnType<typeof operation>) {
    const addresses = addressesFor(row.ns, scope)
    return {
      value: projectAddresses(row.value, addresses, scope.resolve),
      base: projectAddresses(row.base, addresses, scope.editableResolve),
      user: projectAddresses(row.user, addresses, scope.editableResolve),
    }
  }
  const viewRevisions = new Map<
    string,
    {
      native: number
      models: string
      owners: readonly (object | undefined)[]
      revision: number
    }
  >()
  let nextRevision = 0
  type Commit = { ns: string; staged: boolean; revision?: number }
  const commits = new AsyncLocalStorage<Commit>()
  const stopObserving = onConfigCommit?.(() => {
    const commit = commits.getStore()
    if (!commit?.staged) return
    commit.staged = false
    // The profile reload event runs inside this native write's file lock.
    // Associate it with this call, never with a later descriptor read.
    try {
      commit.revision = describe
        .call(settings)
        .find((row) => row.ns === commit.ns)?.revision
    } catch {
      // Without a confirmed revision, leave the native save in place.
    }
  })
  async function writeAndObserve(
    receiver: SettingsLike,
    ns: string,
    change: Parameters<NonNullable<SettingsLike['write']>>[1],
    expected?: number,
    paths?: string[][],
  ) {
    const commit: Commit = { ns, staged: false }
    await commits.run(commit, () =>
      originalWrite!.call(
        receiver,
        ns,
        (current, base, schema) => {
          const next = change(current, base, schema)
          commit.staged = true
          return next
        },
        expected,
        paths,
      ),
    )
    commit.staged = false
    return commit.revision
  }
  function revision(
    row: any,
    layers: ReturnType<typeof projectLayers>,
    scope: ReturnType<typeof operation>,
  ) {
    // A fallback can change the editable draft while the effective map stays
    // identical. Compare both views before accepting a saved model list.
    const addresses = addressesFor(row.ns, scope)
    const models = JSON.stringify([
      addresses.map(addressKey),
      [layers.value, layers.base, layers.user].map((layer) =>
        addresses.map((address) =>
          profileAt(layer, address.settingsPath)?.models?.map(
            (model: JsonObject) => [
              model.id,
              model.contextWindow,
              model.reasoningEfforts,
            ],
          ),
        ),
      ),
    ])
    const owners = addresses.map((address) =>
      scope.owners?.get(address.provider),
    )
    let view = viewRevisions.get(row.ns)
    if (
      typeof row.revision === 'number' &&
      (!view ||
        view.native !== row.revision ||
        view.models !== models ||
        owners.length !== view.owners.length ||
        owners.some((owner, index) => owner !== view!.owners[index]))
    ) {
      nextRevision = Math.max(row.revision, nextRevision + 1)
      view = { native: row.revision, models, owners, revision: nextRevision }
      viewRevisions.set(row.ns, view)
    }
    return view?.revision
  }
  function modelRevision(rows: any[], provider?: string) {
    const scope = operation(rows)
    const address = scope.addresses.find((entry) => entry.provider === provider)
    const row = rows.find(
      (entry) => entry.ns === (address?.settingsNs ?? 'llm-pi-ai'),
    )
    if (!row) throw new Error('模型设置暂不可用')
    return revision(row, projectLayers(row, scope), scope)!
  }
  function describe(this: SettingsLike, options?: any) {
    const rows = originalDescribe.call(this, options)
    const scope = operation(rows)
    const { resolve: resolveModel } = scope
    return rows.map((row) => {
      const addresses = addressesFor(row.ns, scope)
      if (!addresses.length && !viewRevisions.has(row.ns)) return row
      let managed = false
      let other = false
      const declared = new Set<string>()
      const root = addresses.some((address) => !address.settingsPath.length)
      const profiles: [string, any][] = root
        ? addresses.map((address) => [
            address.provider,
            profileAt(row.value, address.settingsPath),
          ])
        : Object.entries(row.value?.providers ?? {})
      for (const [provider, profile] of profiles)
        for (const model of profile?.models ?? []) {
          const active = addresses.some(
            (address) => address.provider === provider,
          )
          const capability = active
            ? resolveModel(provider, model, profile)
            : undefined
          if (capability) managed = true
          if (
            !capability ||
            !managesReasoning(capability) ||
            capability.reasoning.fallback
          )
            other = true
          if (capability)
            for (const choice of capability.reasoning.choices)
              declared.add(choice.id)
        }
      const layers = projectLayers(row, scope)
      const projectedRevision = revision(row, layers, scope)
      return {
        ...row,
        ...(managed
          ? {
              ...layers,
              schema: declared.size
                ? projectSchema(row.schema, declared, other, root)
                : row.schema,
            }
          : {}),
        ...(typeof row.revision === 'number'
          ? { revision: projectedRevision }
          : {}),
      }
    })
  }
  async function write(
    this: SettingsLike,
    ns: string,
    change: (current: any, base: any, schema: any) => any,
    expected?: number,
    paths?: string[][],
  ) {
    const captured = operation()
    const addresses = addressesFor(ns, captured)
    if (!addresses.length && !viewRevisions.has(ns))
      return originalWrite!.call(this, ns, change, expected, paths)
    return serialize(() =>
      writeModels.call(this, ns, change, expected, paths, captured, addresses),
    )
  }
  async function writeModels(
    this: SettingsLike,
    ns: string,
    change: (current: any, base: any, schema: any) => any,
    expected: number | undefined,
    paths: string[][] | undefined,
    captured: ReturnType<typeof operation>,
    addresses: readonly ProviderAddress[],
  ) {
    const edits: ContextWindowEdit[] = []
    let writes: ContextWrites | undefined
    let legacyRevision: number | undefined
    const committedRevision = await writeAndObserve(
      this,
      ns,
      (current, base, schema) => {
        // The native writer acquires its lock before invoking this callback.
        captured.assertCurrent?.(addresses)
        const scope = operation()
        writes = scope.writes
        legacyRevision = writes?.revision()
        return restoreAddresses(
          change(
            projectAddresses(
              structuredClone(current),
              addresses,
              scope.editableResolve,
            ),
            projectAddresses(
              structuredClone(base),
              addresses,
              scope.editableResolve,
            ),
            schema,
          ),
          current,
          base,
          addresses,
          scope.editableResolve,
          edits,
          writes,
        )
      },
      expected,
      paths,
    )
    await finishContextWrite.call(
      this,
      ns,
      edits,
      legacyRevision,
      paths,
      writes,
      addresses,
      committedRevision,
      captured,
    )
  }
  async function finishContextWrite(
    this: SettingsLike,
    ns: string,
    edits: ContextWindowEdit[],
    legacyRevision: number | undefined,
    paths: string[][] | undefined,
    writes: ContextWrites | undefined,
    addresses: readonly ProviderAddress[],
    committedRevision: number | undefined,
    captured: ReturnType<typeof operation>,
  ) {
    if (!edits.length || !writes) return
    const affected = addresses.filter((address) =>
      edits.some((edit) => edit.provider === address.provider),
    )
    const assertCurrent = () => captured.assertCurrent?.(affected)
    try {
      assertCurrent()
      await writes.saved(edits, legacyRevision, assertCurrent)
    } catch (error) {
      try {
        assertCurrent()
        if (committedRevision === undefined)
          throw new Error('无法确认本次保存的版本')
        await originalWrite!.call(
          this,
          ns,
          (current) => {
            assertCurrent()
            // A profile reload can bypass this overlay's write queue.
            // Never compensate a field another writer has since replaced.
            for (const edit of edits) {
              const row = profileAt(
                current,
                addresses.find((address) => address.provider === edit.provider)!
                  .settingsPath,
              )?.models?.find((model: any) => model.id === edit.modelId)
              if (!row || row.contextWindow !== edit.appliedTokens)
                throw new Error('上下文已被其他保存修改，未执行恢复')
            }
            const restored = structuredClone(current)
            for (const edit of edits) {
              const row = profileAt(
                restored,
                addresses.find((address) => address.provider === edit.provider)!
                  .settingsPath,
              )?.models?.find((model: any) => model.id === edit.modelId)
              if (!row) continue
              if (edit.previousTokens === undefined) delete row.contextWindow
              else row.contextWindow = edit.previousTokens
            }
            return restored
          },
          committedRevision,
          paths,
        )
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          '模型设置已保存，旧覆盖未清理，未执行恢复；请刷新核对',
        )
      }
      throw error
    }
  }
  settings.describe = describe
  if (originalWrite) settings.write = write
  const dispose = () => {
    stopObserving?.()
    if (settings.describe === describe) settings.describe = originalDescribe
    if (originalWrite && settings.write === write)
      settings.write = originalWrite
  }
  const setContextWindow: ContextWindowWriter = (
    provider,
    modelId,
    tokens,
    expected,
  ) => {
    const captured = operation()
    const address = captured.addresses.find(
      (entry) => entry.provider === provider,
    )
    if (!address) return Promise.reject(new Error('模型设置暂不可用'))
    return serialize(() =>
      writeContextWindow(
        provider,
        modelId,
        tokens,
        expected,
        captured,
        address,
      ),
    )
  }
  async function writeContextWindow(
    provider: string,
    modelId: string,
    tokens: number | undefined,
    expected: number | undefined,
    captured: ReturnType<typeof operation>,
    address: ProviderAddress,
  ) {
    if (!originalWrite) throw new Error('上下文设置暂不可用')
    if (tokens !== undefined && !validContextWindow(tokens))
      throw new Error('上下文窗口必须是正的安全整数')
    const edits: ContextWindowEdit[] = []
    let writes: ContextWrites | undefined
    let legacyRevision: number | undefined
    const addresses = [address]
    const paths = [[...address.settingsPath, 'models']]
    const committedRevision = await writeAndObserve(
      settings,
      address.settingsNs,
      (current) => {
        captured.assertCurrent?.(addresses)
        const scope = operation()
        writes = scope.writes
        legacyRevision = writes?.revision()
        const next = structuredClone(current)
        const profile = profileAt(next, address.settingsPath)
        const model = profile?.models?.find((row: any) => row.id === modelId)
        if (!model) throw new Error('模型已变更，请刷新后重试')
        edits.push({
          provider,
          modelId,
          previousTokens: model.contextWindow,
          appliedTokens: tokens,
        })
        if (tokens === undefined) delete model.contextWindow
        else model.contextWindow = tokens
        writes?.validate?.(provider, model, profile!)
        return next
      },
      expected,
      paths,
    )
    await finishContextWrite.call(
      settings,
      address.settingsNs,
      edits,
      legacyRevision,
      paths,
      writes,
      addresses,
      committedRevision,
      captured,
    )
  }
  return Object.assign(dispose, { setContextWindow, modelRevision })
}
