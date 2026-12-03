import { afterEach, describe, expect, it, vi } from 'vitest'
import { Config, PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import z from '@deepseek-ai/schemastery'
import { SettingsForms } from '@deepseek-ai/dsh-settings'
import { Config as PluginConfig, GptModels } from '../src/host.js'
import { installSettingsOverlay } from '../src/settings-overlay.js'
import {
  profileAt,
  withProfile,
  type ProviderAddress,
} from '../src/provider-address.js'

const dispose: Array<() => void> = []
afterEach(() => {
  while (dispose.length) dispose.pop()!()
})

function fixture(root: boolean, inherited = false) {
  const address = (settingsNs: string): ProviderAddress => ({
    provider: 'fixture',
    settingsNs,
    settingsPath: root ? [] : ['providers', 'fixture'],
  })
  const a = address(root ? 'provider-row-a' : 'custom-pi-a')
  const b = address(root ? 'provider-row-b' : 'custom-pi-b')
  let owner: ProviderAddress | undefined = a
  const profile = {
    api: 'openai-responses',
    apiKeyEnv: 'TEST_KEY',
    baseURL: 'https://fixture.invalid/v1',
    models: [{ id: 'gpt-example', maxTokens: 2048 }],
  }
  const states = new Map(
    [a, b].map((entry) => [
      entry.settingsNs,
      {
        revision: 1,
        base: inherited
          ? withProfile({}, entry.settingsPath, structuredClone(profile))
          : {},
        raw: withProfile(
          {},
          entry.settingsPath,
          inherited ? { apiKeyEnv: 'USER_KEY' } : structuredClone(profile),
        ),
      },
    ]),
  )
  const parseProfile = (value: any) => {
    const providers: any = Config({ providers: { fixture: value } }).providers
    return (typeof providers.get === 'function' ? providers.get() : providers)
      .fixture
  }
  // Standalone rows mark each profile field volatile, unlike the dictionary's outer providers field.
  const rowSchema = z.object(
    Object.fromEntries(
      Object.entries(Config.dict!.providers!.inner!.dict!).map(
        ([key, field]) => [key, field.volatile()],
      ),
    ),
  )
  const schema = (_entry: ProviderAddress) =>
    root ? rowSchema.toJSON() : Config.toJSON()
  const entries: Array<{
    options: { id: string }
    fiber: {
      runtime: {
        Config: typeof Config | typeof rowSchema | typeof PluginConfig
      }
    }
  }> = [a, b].map((entry) => ({
    options: { id: entry.settingsNs },
    fiber: { runtime: { Config: root ? rowSchema : Config } },
  }))
  const plugin = {
    options: { id: 'gpt-adapter' },
    fiber: { runtime: { Config: PluginConfig } },
  }
  entries.push(plugin)
  let pluginRevision = 1
  let afterEdit: ((ns: string) => void) | undefined
  let onCommit: (() => void) | undefined
  let beforeEdit: (() => Promise<void>) | undefined
  let saved: (() => Promise<void>) | undefined
  const settings: any = Object.create(SettingsForms.prototype)
  settings.ownerContext = {
    configEditor: {
      entries: () => entries,
      edit: async (
        entry: (typeof entries)[number],
        change: (current: any, base: any) => any,
      ) => {
        const gate = beforeEdit
        beforeEdit = undefined
        await gate?.()
        if (entry === plugin) {
          Object.assign(options, change(structuredClone(options), {}))
          pluginRevision++
          onCommit?.()
          afterEdit?.(entry.options.id)
          return
        }
        const state = states.get(entry.options.id)!
        const next = change(
          structuredClone(state.raw),
          structuredClone(state.base),
        )
        state.raw = next
        state.revision++
        onCommit?.()
        afterEdit?.(entry.options.id)
      },
    },
  }
  const options = {
    routes: {
      fixture: {
        enabled: true,
        refreshIntervalMs: 1800000,
        overridesJSON: '{}',
      },
    },
  }
  settings.describe = () =>
    [...states]
      .map(([ns, state]) => {
        const entry = ns === a.settingsNs ? a : b
        const baseProfile = profileAt(state.base, entry.settingsPath) ?? {}
        const userProfile = profileAt(state.raw, entry.settingsPath) ?? {}
        return {
          ns,
          revision: state.revision,
          schema: schema(entry),
          value: withProfile(
            {},
            entry.settingsPath,
            parseProfile({ ...baseProfile, ...userProfile }),
          ),
          user: structuredClone(state.raw),
          base: structuredClone(state.base),
        }
      })
      .concat([
        { ns: 'gpt-adapter', revision: pluginRevision, value: options } as any,
      ])
  const nativeDescribe = settings.describe.bind(settings)
  const adapters = new Map([
    ['fixture', { adapter: Object.create(PiAiAdapter.prototype) }],
  ])
  const service: any = Object.create(GptModels.prototype)
  Object.assign(service, {
    ctx: {
      llm: {
        adapters,
        listConfigurableProviders: () => (owner ? [owner] : []),
      },
      settings,
      credentials: { resolve: async () => ({ value: 'fixture-key' }) },
      emit: vi.fn(),
    },
    options,
    settingsNs: 'gpt-adapter',
    nativeDescribe,
    adapterState: () =>
      adapters.get('fixture')?.adapter instanceof PiAiAdapter
        ? 'ready'
        : 'native',
    addressOwners: new Map(),
    runners: new Map(),
    runnerStates: new Map(),
    snapshots: new Map(),
    speedWrites: Promise.resolve(),
  })
  const overlay = installSettingsOverlay(
    settings,
    () => undefined,
    undefined,
    (rows) => {
      const scope = service.settingsResolution(rows)
      if (saved) scope.writes.saved = saved
      return scope
    },
    (listener) => {
      onCommit = listener
      return () => {
        onCommit = undefined
      }
    },
  )
  dispose.push(overlay)
  return {
    a,
    b,
    service,
    settings,
    overlay,
    adapters,
    options,
    afterEdit(action: (ns: string) => void) {
      afterEdit = action
    },
    raw: (entry = a) =>
      profileAt(states.get(entry.settingsNs)!.raw, entry.settingsPath)!,
    view: (entry = a) =>
      settings.describe().find((row: any) => row.ns === entry.settingsNs),
    nativeView: (entry = a) =>
      nativeDescribe().find((row: any) => row.ns === entry.settingsNs),
    changeOwner(entry?: ProviderAddress) {
      owner = entry
      service.readSettings()
    },
    failAfterSave(action: () => Promise<void>) {
      saved = action
    },
    holdEdit() {
      let release!: () => void, enter!: () => void
      const started = new Promise<void>((resolve) => {
        enter = resolve
      })
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      beforeEdit = async () => {
        enter()
        await gate
      }
      return { started, release }
    },
  }
}

describe.each([false, true])('provider addressing (root=%s)', (root) => {
  it('saves through the directory address and preserves inherited fields', async () => {
    const f = fixture(root, true)
    const opened = f.view()
    const models = structuredClone(
      profileAt(opened.base, f.a.settingsPath)!.models,
    )
    models[0].name = 'Edited inherited row'
    models[0].contextWindow = 516000
    await f.settings.mutate(
      f.a.settingsNs,
      [{ op: 'set', path: [...f.a.settingsPath, 'models'], value: models }],
      opened.revision,
    )
    expect(f.raw()).toMatchObject({
      apiKeyEnv: 'USER_KEY',
      models: [
        {
          id: 'gpt-example',
          name: 'Edited inherited row',
          maxTokens: 2048,
          contextWindow: 516000,
        },
      ],
    })
    expect(f.raw()).not.toHaveProperty('baseURL')
    expect(f.raw(f.b)).not.toHaveProperty('models')
  })

  it('rejects a queued save after A → B → A and immediately retires old work', async () => {
    const f = fixture(root)
    const opened = f.view()
    const stopped = vi.fn()
    f.service.runners.set('fixture', { dispose: stopped })
    f.service.snapshots.set('fixture', { stale: true })
    const held = f.holdEdit()
    const pending = f.overlay.setContextWindow(
      'fixture',
      'gpt-example',
      516000,
      opened.revision,
    )
    const failure = expect(pending).rejects.toThrow()
    await held.started
    f.changeOwner(f.b)
    expect(stopped).toHaveBeenCalledOnce()
    expect(f.service.runners.has('fixture')).toBe(false)
    expect(f.service.snapshots.has('fixture')).toBe(false)
    f.changeOwner(f.a)
    held.release()
    await failure
    expect(f.raw().models[0]).not.toHaveProperty('contextWindow')
    expect(f.raw(f.b).models[0]).not.toHaveProperty('contextWindow')
    expect(f.view().revision).toBeGreaterThan(opened.revision)
  })

  it('does not reuse equal native revisions across namespaces', async () => {
    const f = fixture(root)
    const first = f.view().revision
    f.changeOwner(f.b)
    expect(f.view(f.b).revision).toBeGreaterThan(first)
    await expect(
      f.overlay.setContextWindow('fixture', 'gpt-example', 516000, first),
    ).rejects.toThrow()
    expect(f.raw(f.b).models[0]).not.toHaveProperty('contextWindow')
    await f.overlay.setContextWindow(
      'fixture',
      'gpt-example',
      516000,
      f.view(f.b).revision,
    )
    expect(f.raw(f.b).models[0].contextWindow).toBe(516000)
    expect(f.raw().models[0]).not.toHaveProperty('contextWindow')
  })

  it('rejects credential work captured before an ownership change', async () => {
    const f = fixture(root)
    let release!: (value: { value: string }) => void
    f.service.ctx.credentials.resolve = () =>
      new Promise((resolve) => {
        release = resolve
      })
    const pending = f.service.routeConfig('fixture')
    const failure = expect(pending).rejects.toThrow('配置归属已变更')
    f.changeOwner(f.b)
    f.changeOwner(f.a)
    release({ value: 'fixture-key' })
    await failure
  })

  it('keeps compensation at the original address and reports a partial save', async () => {
    const f = fixture(root)
    f.failAfterSave(async () => {
      f.changeOwner(f.b)
      throw new Error('legacy cleanup failed')
    })
    await expect(
      f.overlay.setContextWindow(
        'fixture',
        'gpt-example',
        516000,
        f.view().revision,
      ),
    ).rejects.toThrow('模型设置已保存，旧覆盖未清理')
    expect(f.raw().models[0].contextWindow).toBe(516000)
    expect(f.raw(f.b).models[0]).not.toHaveProperty('contextWindow')
  })

  it('restores a failed context save while preserving unrelated native fields', async () => {
    const f = fixture(root)
    f.failAfterSave(async () => {
      throw new Error('legacy cleanup failed')
    })
    await expect(
      f.overlay.setContextWindow(
        'fixture',
        'gpt-example',
        516000,
        f.view().revision,
      ),
    ).rejects.toThrow('legacy cleanup failed')
    expect(f.raw().models[0]).toEqual({ id: 'gpt-example', maxTokens: 2048 })
  })

  it('preserves the native save and the new owner’s legacy override after a switch', async () => {
    const f = fixture(root)
    const legacy = JSON.stringify({ 'gpt-example': { contextWindow: 600000 } })
    f.options.routes.fixture.overridesJSON = legacy
    f.afterEdit((ns) => {
      if (ns === f.a.settingsNs) f.changeOwner(f.b)
    })
    await expect(
      f.overlay.setContextWindow(
        'fixture',
        'gpt-example',
        516000,
        f.view().revision,
      ),
    ).rejects.toThrow('模型设置已保存，旧覆盖未清理')
    expect(f.raw().models[0].contextWindow).toBe(516000)
    expect(f.raw(f.b).models[0].contextWindow).toBeUndefined()
    expect(f.options.routes.fixture.overridesJSON).toBe(legacy)
  })

  it('checks cleanup ownership inside the settings lock after A → B → A', async () => {
    const f = fixture(root)
    const legacy = JSON.stringify({ 'gpt-example': { contextWindow: 600000 } })
    f.options.routes.fixture.overridesJSON = legacy
    let held: ReturnType<typeof f.holdEdit> | undefined
    f.afterEdit((ns) => {
      if (ns === f.a.settingsNs) held = f.holdEdit()
    })
    const pending = f.overlay.setContextWindow(
      'fixture',
      'gpt-example',
      516000,
      f.view().revision,
    )
    const result =
      expect(pending).rejects.toThrow('模型设置已保存，旧覆盖未清理')
    await vi.waitFor(() => expect(held).toBeDefined())
    await held!.started
    f.changeOwner(f.b)
    f.changeOwner(f.a)
    held!.release()
    await result
    expect(f.raw().models[0].contextWindow).toBe(516000)
    expect(f.options.routes.fixture.overridesJSON).toBe(legacy)
  })

  it('rejects an Ultrafast card action queued before A → B → A', async () => {
    const f = fixture(root)
    let release!: () => void
    f.service.speedWrites = new Promise<void>((resolve) => {
      release = resolve
    })
    const write = vi.spyOn(f.settings, 'write')
    const pending = f.service.setUltrafastFallback('fixture', false, 1, f.a)
    const result = expect(pending).rejects.toThrow('配置归属已变更')
    f.changeOwner(f.b)
    f.changeOwner(f.a)
    release()
    await result
    expect(write).not.toHaveBeenCalled()
  })

  it('does not sync another owner after saving the automatic adaptation switch', async () => {
    const f = fixture(root)
    f.options.routes.fixture.enabled = false
    f.afterEdit((ns) => {
      if (ns === 'gpt-adapter') f.changeOwner(f.b)
    })
    f.service.refresh = vi.fn()
    await expect(
      f.service.configure('fixture', true, true, f.a),
    ).rejects.toThrow('自动适配已启用，思考等级未完成更新')
    expect(f.options.routes.fixture.enabled).toBe(true)
    expect(f.service.refresh).not.toHaveBeenCalled()
  })

  it('leaves shadowed and unrelated adapter profiles native', async () => {
    const f = fixture(root)
    f.changeOwner(f.b)
    const shadowed = f.view()
    expect(shadowed.value).toEqual(f.nativeView().value)
    f.adapters.set('fixture', { adapter: {} })
    f.service.readSettings()
    expect(f.service.providerAddresses()).toEqual([])
    await expect(
      f.overlay.setContextWindow(
        'fixture',
        'gpt-example',
        516000,
        f.view(f.b).revision,
      ),
    ).rejects.toThrow('模型设置暂不可用')
  })
})
