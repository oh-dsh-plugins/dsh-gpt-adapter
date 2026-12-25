// @vitest-environment jsdom
import React, { act, forwardRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Config } from '@deepseek-ai/dsh-llm-pi-ai'
import { SettingsForms } from '@deepseek-ai/dsh-settings'
import { isGptModel, resolveCapabilities } from '../src/capabilities.js'
import { validContextWindow } from '../src/context-window.js'
import { installSettingsOverlay } from '../src/settings-overlay.js'
import {
  ContextWindowPreset,
  ContextWindowPresetScope,
  ManagedProviderAddresses,
  OwnedErrorMessage,
  ProviderPresetScope,
  useContextWindowPresets,
  useVerifiedProvider,
} from '../src/client/context-window-preset.js'
import { nativeLocale, localeContext } from './client-locale-fixture.js'
import { browserFactory } from './browser-factory-fixture.js'
import { NS, dictionaries } from '../src/client/locales.js'

const require = createRequire(import.meta.url)
const { nativeContextSettingsSource } = await import(
  pathToFileURL(resolve('scripts/native-context-settings.mjs')).href
)
const { compatibilityTargets } = await import(
  pathToFileURL(resolve('scripts/compat.mjs')).href
)
const packages: string[] = compatibilityTargets.map(
  (target: { settings: string }) => target.settings,
)
type NativeSource = {
  version: string
  source: string
  body: string
  expectedModelsSectionSource: string
}
const roots: Root[] = []
const cleanup: Array<() => void> = []
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
afterEach(async () => {
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount()
  })
  for (const dispose of cleanup.splice(0)) dispose()
  document.body.innerHTML = ''
})

let slotCore: any
function modules(name: string): any {
  if (
    name === '@deepseek-ai/dsh-client-ui-slots' ||
    name === '@deepseek-ai/dsh-client-ui-slots/client'
  )
    return (slotCore ??= browserFactory(
      require.resolve(
        require('@deepseek-ai/dsh-client-ui-slots/package.json').exports[
          './client'
        ]
          ? '@deepseek-ai/dsh-client-ui-slots/client'
          : '@deepseek-ai/dsh-client-ui-slots',
      ),
      modules,
    ))
  if (name === '@deepseek-ai/dsh-client-store') return {}
  if (
    name !== '@deepseek-ai/dsh-client-ui-primitives' &&
    name !== '@deepseek-ai/dsh-client-ui-primitives/client'
  )
    return require(name)
  return new Proxy(
    {
      AnimatedRows: ({ children }: any) =>
        React.createElement('div', null, children),
      Tooltip: ({ children }: any) => children,
      IconPlusOutlineRegular: () => null,
      IconDragHandleOutlineRegular: () => null,
      IconDragDotsFillRegular: () => null,
      IconChevronDownOutlineRegular: () => null,
      IconChevronRightOutlineRegular: () => null,
      IconTrashOutlineRegular: () => null,
      Checkbox: ({ label, checked, disabled, onChange }: any) =>
        React.createElement('input', {
          type: 'checkbox',
          'aria-label': label,
          checked,
          disabled,
          onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
            onChange(event.target.checked),
        }),
      Modal: ({ open, children, footer }: any) =>
        open ? React.createElement('div', null, children, footer) : null,
      Button: forwardRef(({ variant, size, icon, ...props }: any, ref: any) =>
        React.createElement('button', { ...props, ref }),
      ),
      Input: forwardRef((props: any, ref: any) =>
        React.createElement('input', { ...props, ref }),
      ),
      Switch: ({ checked, label, disabled, onChange }: any) =>
        React.createElement('button', {
          type: 'button',
          role: 'switch',
          'aria-label': label,
          'aria-checked': checked,
          disabled,
          onClick: () => onChange(!checked),
        }),
      useRowDragPreview: () => ({ start() {}, clear: () => false }),
      useAnchoredPosition: () => ({ left: 0, top: 0 }),
    },
    {
      get: (target, key) =>
        target[key as keyof typeof target] ??
        (() => React.createElement('span')),
    },
  )
}

function settingsSchema(ctx: unknown) {
  const { SettingsSchemaService } = browserFactory(
    require.resolve('@deepseek-ai/dsh-client-ui-settings/client'),
    modules,
    (source) =>
      source.replace(
        'exports.apply',
        'exports.SettingsSchemaService = SettingsSchemaService; exports.apply',
      ),
  )
  return new SettingsSchemaService(ctx)
}

function nativeComponents(adapted: NativeSource) {
  return new Function(
    'require',
    'ContextWindowPreset',
    'validContextWindow',
    'isGptModel',
    'OwnedErrorMessage',
    'ProviderPresetScope',
    'useContextWindowPresets',
    'useVerifiedProvider',
    adapted.body,
  )(
    modules,
    ContextWindowPreset,
    validContextWindow,
    isGptModel,
    OwnedErrorMessage,
    ProviderPresetScope,
    useContextWindowPresets,
    useVerifiedProvider,
  )
}

async function renderEditor(
  adapted: NativeSource,
  initial: any[],
  disabled = false,
  enabled = true,
) {
  const native = nativeComponents(adapted)
  const locale = nativeLocale(modules)
  locale.register(NS, dictionaries)
  let draft = initial
  const onBusyChange = () => {}
  function Editor() {
    const [models, setModels] = React.useState(initial)
    draft = models
    return React.createElement(
      ContextWindowPresetScope.Provider,
      { value: enabled ? locale.bind(NS) : undefined },
      React.createElement(native.ModelListEditor, {
        models,
        onChange: setModels,
        onBusyChange,
        disabled,
        probe: { settingsNs: 'llm-pi-ai', provider: 'fixture' },
        operations: {},
        t: (key: string) => key,
      }),
    )
  }
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  roots.push(root)
  await act(async () => root.render(React.createElement(Editor)))
  return {
    container,
    native,
    draft: () => draft,
    async open(position = 1) {
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="modelAdvanced ' + position + '"]',
          )!
          .click(),
      )
    },
    select(position = 1) {
      return container.querySelector<HTMLSelectElement>(
        'select[aria-label="contextWindow ' + position + '"]',
      )!
    },
    custom(position = 1) {
      return container.querySelector<HTMLInputElement>(
        'input[aria-label="contextWindow ' + position + ' 自定义数值"]',
      )
    },
    async choose(mode: string, position = 1) {
      await act(async () => {
        const select = this.select(position)
        select.value = mode
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
    },
    async type(value: string, position = 1) {
      await act(async () => {
        const input = this.custom(position)!
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
    },
  }
}

describe.each(packages)('native context presets (%s)', (packageName) => {
  const adapted = nativeContextSettingsSource(packageName)
  const editor = (initial: any[], disabled = false, enabled = true) =>
    renderEditor(adapted, initial, disabled, enabled)
  it('updates native context drafts and save errors through the real locale slot renderer', async () => {
    const renderer = browserFactory(
      require.resolve('@deepseek-ai/dsh-client-ui-renderer/client'),
      modules,
    )
    const { Context } = require('@deepseek-ai/cordis')
    const ctx = new Context()
    const locale = nativeLocale(modules)
    const release = locale.register(NS, dictionaries)
    ctx.provide('modules', {
      subscribeModules: () => () => {},
      activeRecords: () => [],
      resolveAsset: (path: string) => path,
    })
    renderer.apply(ctx)
    const slots = ctx.slots
    slots.installLocale(locale)
    const absent = { key: undefined, hooks: {}, keyedHooks: {}, props: {} }
    const source = { getSnapshot: () => absent, subscribe: () => () => {} }
    slots.installScope('session', {
      current: source,
      bindingSource: () => source,
    })
    const schema = settingsSchema(ctx)
    const native = nativeComponents(adapted)
    const value = {
      providers: {
        fixture: {
          api: 'openai-responses',
          models: [{ id: 'gpt-example', contextWindow: 750000 }],
        },
      },
    }
    const namespace = {
      ns: 'llm-pi-ai',
      revision: 1,
      value,
      user: value,
      base: {},
      schema: Config.toJSON(),
    }
    let writes = 0
    const operations = {
      writeSettings: async () => {
        writes++
        return {
          kind: 'rejected',
          message: '上下文窗口必须大于当前最大输出和压缩预留的总和',
        }
      },
    }
    const editorProps = {
      namespace,
      schema,
      settingsPath: ['providers', 'fixture'],
      provider: 'fixture',
      operations,
      t: (key: string) => key,
      onClose() {},
      declared: true,
    }
    slots.register({ name: 'root', locale: NS }, ({ t }: any) =>
      React.createElement(
        ContextWindowPresetScope.Provider,
        { value: t },
        React.createElement(ManagedProviderAddresses.Provider, {
          value: new Map([
            [
              JSON.stringify([
                'fixture',
                'llm-pi-ai',
                ['providers', 'fixture'],
              ]),
              {
                provider: 'fixture',
                settingsNs: 'llm-pi-ai',
                settingsPath: ['providers', 'fixture'],
              },
            ],
          ]),
          children: React.createElement<typeof editorProps>(
            native.ProviderEditor,
            editorProps,
          ),
        }),
      ),
    )
    const container = document.createElement('div')
    document.body.append(container)
    let unmount: () => void = () => {}
    try {
      await act(async () => {
        unmount = ctx.uiRenderer.mount(container)
      })
      await act(async () =>
        container
          .querySelector<HTMLButtonElement>(
            'button[aria-label="modelAdvanced 1"]',
          )!
          .click(),
      )
      const select = container.querySelector<HTMLSelectElement>(
        'select[aria-label="contextWindow 1"]',
      )!
      expect([...select.options].map((o) => o.textContent)).toEqual([
        '默认',
        '516K',
        '1M',
        '自定义',
      ])
      const input = container.querySelector<HTMLInputElement>(
        'input[placeholder="输入上下文窗口"]',
      )!
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, '760K')
        input.dispatchEvent(new Event('input', { bubbles: true }))
      })
      await act(async () =>
        [...container.querySelectorAll<HTMLButtonElement>('button')]
          .find((b) => b.textContent === 'apply')!
          .click(),
      )
      expect(writes).toBe(1)
      expect(container.textContent).toContain(
        '上下文窗口必须大于当前最大输出和压缩预留的总和',
      )
      await act(async () => locale.setLocale('en'))
      expect([...select.options].map((o) => o.textContent)).toEqual([
        'Default',
        '516K',
        '1M',
        'Custom',
      ])
      expect(input.value).toBe('760K')
      expect(input.placeholder).toBe('Enter context window')
      expect(input.getAttribute('aria-label')).toBe(
        'contextWindow 1 custom value',
      )
      expect(container.textContent).toContain(
        'Context window must exceed the maximum output and compaction reserve combined',
      )
      expect(writes).toBe(1)
      await act(async () => locale.setLocale('zh'))
      expect(input.value).toBe('760K')
      expect(container.textContent).toContain(
        '上下文窗口必须大于当前最大输出和压缩预留的总和',
      )
    } finally {
      await act(async () => unmount())
      release()
      await ctx.fiber.dispose()
    }
  })

  it('offers four choices at the original field and shows an input only for custom', async () => {
    const f = await editor([
      {
        id: 'gpt-example',
        maxTokens: 2048,
        input: ['text', 'image'],
        reasoningEfforts: false,
      },
    ])
    await f.open()
    expect(
      Array.from(f.select().options).map((option) => option.textContent),
    ).toEqual(['默认', '516K', '1M', '自定义'])
    expect(f.select().value).toBe('default')
    expect(f.custom()).toBeNull()
    expect(
      f.container.querySelector('input[aria-label="contextWindow 1"]'),
    ).toBeNull()
    await f.choose('516k')
    expect(f.draft()[0].contextWindow).toBe(516000)
    expect(f.custom()).toBeNull()
    await f.choose('1m')
    expect(f.draft()[0].contextWindow).toBe(1000000)
    expect(f.custom()).toBeNull()
    await f.choose('custom')
    expect(f.custom()!.value).toBe('1M')
    await f.type('750001')
    expect(f.draft()[0].contextWindow).toBe(750001)
    expect(f.custom()!.getAttribute('aria-invalid')).toBe('false')
    await f.choose('default')
    expect(f.draft()[0]).not.toHaveProperty('contextWindow')
    expect(f.custom()).toBeNull()
    expect(f.draft()[0]).toMatchObject({
      maxTokens: 2048,
      input: ['text', 'image'],
    })
    expect(
      f.container.querySelector<HTMLInputElement>(
        'input[aria-label="maxTokens 1"]',
      )!.value,
    ).toBe('2048')
  })

  it('keeps empty or invalid custom drafts invalid in the unchanged native validator', async () => {
    const f = await editor([{ id: 'gpt-example', reasoningEfforts: false }])
    await f.open()
    await f.choose('custom')
    expect(f.custom()!.value).toBe('')
    await f.open() // Collapse and reopen an empty custom draft.
    await f.open()
    expect(f.select().value).toBe('custom')
    expect(f.custom()!.value).toBe('')
    expect(f.native.validateDeepSeekModels(f.draft()).key).toBe(
      'modelContextInvalid',
    )
    for (const text of ['', '0', '1.5', '9007199254740992']) {
      await f.type(text)
      expect(f.custom()!.getAttribute('aria-invalid')).toBe('true')
      expect(f.native.validateDeepSeekModels(f.draft()).key).toBe(
        'modelContextInvalid',
      )
    }
    await f.type('750K')
    expect(f.draft()[0].contextWindow).toBe(750000)
    expect(f.native.validateDeepSeekModels(f.draft())).toBeUndefined()
    await f.choose('516k')
    expect(f.custom()).toBeNull()
    expect(f.native.validateDeepSeekModels(f.draft())).toBeUndefined()
  })

  it('recognizes existing custom values and preserves disabled/native non-GPT controls', async () => {
    const f = await editor(
      [{ id: 'gpt-example', contextWindow: 750000, reasoningEfforts: false }],
      true,
    )
    await f.open()
    expect(f.select().value).toBe('custom')
    expect(f.custom()!.value).toBe('750K')
    expect(f.select().disabled).toBe(true)
    expect(f.custom()!.disabled).toBe(true)
    const other = await editor([
      {
        id: 'claude-fixture',
        contextWindow: 750000,
        reasoningEfforts: false,
      },
    ])
    await other.open()
    expect(other.select()).toBeNull()
    expect(
      other.container.querySelector<HTMLInputElement>(
        'input[aria-label="contextWindow 1"]',
      )!.value,
    ).toBe('750K')
    const native = await editor(
      [{ id: 'gpt-example', contextWindow: 516000, reasoningEfforts: false }],
      false,
      false,
    )
    await native.open()
    expect(native.select()).toBeNull()
    expect(
      native.container.querySelector<HTMLInputElement>(
        'input[aria-label="contextWindow 1"]',
      )!.value,
    ).toBe('516K')
  })

  it.each(['10000000', '5160000'])(
    'keeps existing custom input mounted while typing %s past a preset value',
    async (target) => {
      const f = await editor([
        { id: 'gpt-example', contextWindow: 750000, reasoningEfforts: false },
      ])
      await f.open()
      for (const reopen of [false, true]) {
        if (reopen) {
          await f.type('750000')
          await f.open()
          await f.open()
        }
        const input = f.custom()!
        expect(f.select().value).toBe('custom')
        for (let length = 1; length <= target.length; length++) {
          const text = target.slice(0, length)
          await f.type(text)
          expect(f.select().value).toBe('custom')
          expect(f.custom()).toBe(input)
          expect(input.value).toBe(text)
        }
        expect(f.draft()[0].contextWindow).toBe(Number(target))
        expect(f.native.validateDeepSeekModels(f.draft())).toBeUndefined()
      }
      await f.choose('1m')
      expect(f.select().value).toBe('1m')
      expect(f.custom()).toBeNull()
      expect(f.draft()[0].contextWindow).toBe(1000000)
      await f.choose('default')
      expect(f.custom()).toBeNull()
      expect(f.draft()[0]).not.toHaveProperty('contextWindow')
    },
  )

  it('keeps custom text attached to the native row when reordering', async () => {
    const f = await editor([
      { id: 'gpt-first', contextWindow: 750000, reasoningEfforts: false },
      { id: 'gpt-second', reasoningEfforts: false },
    ])
    await f.open(1)
    await f.open(2)
    await f.type('750.')
    // The newer native editor permits dragging only folded rows and canonicalizes text on fold.
    for (const position of [1, 2]) await f.open(position)
    const rows = f.container.querySelectorAll('[data-row-key]')
    const dataTransfer = { effectAllowed: '', dropEffect: '', setData() {} }
    const drag = async (row: Element, type: string) =>
      act(async () => {
        const event = new Event(type, { bubbles: true, cancelable: true })
        Object.defineProperties(event, {
          dataTransfer: { value: dataTransfer },
          clientY: { value: 1 },
        })
        row.dispatchEvent(event)
      })
    await drag(rows[0]!, 'dragstart')
    await drag(rows[1]!, 'dragover')
    await drag(rows[1]!, 'drop')
    await f.open(2)
    expect(f.draft()[1].id).toBe('gpt-first')
    expect(f.draft()[1].contextWindow).toBeNaN()
    await f.type('750K', 2)
    expect(f.draft()[1].contextWindow).toBe(750000)
  })

  it('saves selected values through the native writer and leaves canceled drafts unsaved', async () => {
    let raw: any = {
      providers: {
        fixture: {
          api: 'openai-responses',
          models: [
            { id: 'gpt-example', maxTokens: 2048, reasoningEfforts: false },
          ],
        },
      },
    }
    let automatic = 1000000
    let revision = 1
    const entry = {
      options: { id: 'llm-pi-ai' },
      fiber: { runtime: { Config } },
    }
    const settings: any = Object.create(SettingsForms.prototype)
    settings.ownerContext = {
      configEditor: {
        entries: () => [entry],
        edit: async (
          _entry: unknown,
          change: (current: any, base: any) => any,
        ) => {
          const next = change(structuredClone(raw), {})
          Config(next)
          raw = next
          revision++
        },
      },
    }
    settings.describe = () => [
      {
        ns: 'llm-pi-ai',
        revision,
        schema: Config.toJSON(),
        value: structuredClone(raw),
        user: structuredClone(raw),
        base: {},
      },
    ]
    cleanup.push(
      installSettingsOverlay(settings, (_provider, model) => ({
        ...resolveCapabilities({ id: model.id }, 'fixture'),
        contextWindow:
          raw.providers.fixture.models[0].contextWindow ?? automatic,
      })),
    )
    const f = await editor(settings.describe()[0].user.providers.fixture.models)
    await f.open()
    const save = () =>
      settings.mutate(
        'llm-pi-ai',
        [
          {
            op: 'set',
            path: ['providers', 'fixture', 'models'],
            value: structuredClone(f.draft()),
          },
        ],
        settings.describe()[0].revision,
      )
    await f.choose('1m')
    expect(raw.providers.fixture.models[0]).not.toHaveProperty('contextWindow')
    await save()
    expect(raw.providers.fixture.models[0].contextWindow).toBe(1000000)
    automatic = 2000000
    expect(
      settings.describe()[0].value.providers.fixture.models[0].contextWindow,
    ).toBe(1000000)
    await f.choose('custom')
    await f.type('750000')
    // Cancel is the native editor discarding this array without settings.mutate.
    const reopened = await editor(
      settings.describe()[0].user.providers.fixture.models,
    )
    await reopened.open()
    expect(reopened.select().value).toBe('1m')
    await f.choose('default')
    await save()
    expect(raw.providers.fixture.models[0]).not.toHaveProperty('contextWindow')
    expect(
      settings.describe()[0].value.providers.fixture.models[0].contextWindow,
    ).toBe(2000000)
  })
})

function originalNative(adapted: NativeSource) {
  let result: any
  Object.assign(window, {
    __ModuleLoader__: {
      load: (entry: any) => {
        result = entry.factory(modules)
      },
    },
  })
  new Function(
    adapted.source.replace(
      'exports.apply',
      'exports.ModelsSection = ModelsSection; exports.apply',
    ),
  )()
  return result
}

function client() {
  let result: any
  Object.assign(window, {
    __ModuleLoader__: {
      load: (entry: any) => {
        result = entry.factory(modules)
      },
    },
  })
  new Function(readFileSync('lib/client.js', 'utf8'))()
  const loaded = result
  return {
    apply: (ctx: any) => {
      const ready = localeContext(ctx, modules, cleanup)
      ready.on ??= () => () => {}
      ready.remote ??= { $on: () => () => {} }
      loaded.apply(ready)
      return ready.locale
    },
  }
}

const nativePackageId = '@deepseek-ai/dsh-client-ui-settings-models'

function generationFixture(adapted: NativeSource) {
  let registration!: { factory: (require: typeof modules) => unknown }
  Object.assign(window, {
    __ModuleLoader__: {
      load: (entry: typeof registration) => {
        registration = entry
      },
    },
    __DSH_BOOT__: {
      release: { version: adapted.version },
      entries: [
        { id: nativePackageId, rev: 'settings-boot' },
        { id: 'dsh-gpt-adapter', rev: 'plugin-boot' },
      ],
    },
  })
  new Function(adapted.source)()
  const exports = registration.factory(modules)
  const active = {
    moduleNamespace: exports,
    fiber: { name: 'ui-settings-models' },
  }
  const runtime = {
    entries: {
      managed: new Map([[nativePackageId, active]]),
      revisions: new Map([[nativePackageId, 'settings-boot']]),
      release: { matches: true },
    },
    loadCache: new Map([[nativePackageId, { exports }]]),
    factories: new Map([
      [
        nativePackageId,
        { factory: registration.factory, rev: 'settings-boot' },
      ],
    ]),
  }
  return {
    active,
    runtime,
    get: (name: string) => (name === 'modules' ? runtime : undefined),
  }
}

function presetFixture(
  adapted: NativeSource,
  component: any,
  failRoot = false,
  hotUpdate = false,
) {
  const generation = generationFixture(adapted)
  if (hotUpdate) generation.runtime.entries.revisions.set('dsh-gpt-adapter', 'old')
  const entry = {
    component,
    module: nativePackageId,
    options: { id: 'models' },
    children: {
      'settings.models.provider-card': { kind: 'keyed', scope: 'root' },
    },
  }
  const listeners = new Set<() => void>()
  const components = new Map<string, React.ComponentType<any>>()
  const disposers: Array<() => void> = []
  const calls: string[] = []
  let policies = 0
  const notify = () => {
    for (const fn of listeners) fn()
  }
  const dispose = () => {
    for (const fn of disposers.splice(0).reverse()) fn()
  }
  cleanup.push(dispose)
  const locale = client().apply({
    get: generation.get,
    on: () => () => {},
    remote: { $on: () => () => {} },
    connection: {
      rpc: {
        call: async (_channel: string, endpoint: string) => {
          if (endpoint.endsWith('/providerAddresses'))
            return { ok: true, value: [] }
          calls.push(endpoint)
          return {
            ok: true,
            value: {
              enabled: false,
              models: [],
              status: { state: 'ready' },
            },
          }
        },
      },
    },
    slots: {
      entries: () => [entry],
      subscribe: (_key: string, listener: () => void) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      provideRoot: () => {
        if (failRoot) throw new Error('root source failed')
        policies++
        notify()
        return () => {
          policies--
          notify()
        }
      },
      inject: (_key: string, callback: () => () => void) => {
        disposers.push(callback())
      },
      register: (
        options: { name: string },
        Component: React.ComponentType<any>,
      ) => {
        components.set(options.name, Component)
        return () => {
          components.delete(options.name)
        }
      },
    },
  })
  return {
    entry,
    generation,
    listeners,
    components,
    calls,
    locale,
    notify,
    dispose,
    policies: () => policies,
    async render() {
      const container = document.createElement('div')
      document.body.append(container)
      const root = createRoot(container)
      roots.push(root)
      await act(async () =>
        root.render(
          React.createElement(
            components.get('settings.models.provider-card')!,
            { provider: { provider: 'fixture' }, configured: true },
          ),
        ),
      )
      return container
    },
  }
}

describe.each(packages)('native Models entry (%s)', (packageName) => {
  const adapted = nativeContextSettingsSource(packageName)
  it('preserves the entry/controller/child slots and restores the native renderer on disposal', () => {
    const original = originalNative(adapted).ModelsSection
    expect(Function.prototype.toString.call(original)).toBe(
      adapted.expectedModelsSectionSource,
    )
    const inject = () => ({ controller: {}, operations: {} })
    const children = {
      'settings.models.provider-card': { kind: 'keyed', scope: 'root' },
    }
    const entry = {
      component: original,
      options: { id: 'models', order: 10 },
      registrant: 'ui-settings-models',
      inject,
      children,
    }
    const listeners = new Set<() => void>()
    const rootProps: Record<string, unknown> = {}
    const dispose: Array<() => void> = []
    client().apply({
      get: generationFixture(adapted).get,
      slots: {
        entries: () => [entry],
        subscribe: (_key: string, listener: () => void) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        provideRoot: ({ props }: any) => {
          Object.assign(rootProps, props)
          return () => {
            for (const key of Object.keys(props)) delete rootProps[key]
          }
        },
        inject: (_key: string, callback: () => () => void) => {
          dispose.push(callback())
        },
        register: () => () => {},
      },
    })
    expect(entry.component).not.toBe(original)
    expect(entry.inject).toBe(inject)
    expect(entry.children).toBe(children)
    expect(rootProps.gptContextPresetControls).toBe(true)
    for (const fn of dispose.reverse()) fn()
    expect(entry.component).toBe(original)
    expect(rootProps).toEqual({})
    expect(listeners.size).toBe(0)
    expect(readFileSync(require.resolve(packageName + '/client'), 'utf8')).toBe(
      adapted.source,
    )
  })

  it.each([true, false])(
    'scopes presets to a verified editor (%s) and preserves the editor on removal',
    async (verified) => {
      const renderer = browserFactory(
        require.resolve('@deepseek-ai/dsh-client-ui-renderer/client'),
        modules,
      )
      const { Context } = require('@deepseek-ai/cordis')
      const ctx = new Context()
      ctx.provide('modules', {
        subscribeModules: () => () => {},
        activeRecords: () => [],
        resolveAsset: (path: string) => path,
      })
      renderer.apply(ctx)
      const flags: unknown[] = []
      const slots = ctx.slots
      const locale = nativeLocale(modules)
      slots.installLocale(locale)
      const absentBinding = {
        key: undefined,
        hooks: {},
        keyedHooks: {},
        props: {},
      }
      const absentSource = {
        getSnapshot: () => absentBinding,
        subscribe: () => () => {},
      }
      slots.installScope('session', {
        current: absentSource,
        bindingSource: () => absentSource,
      })
      slots.register(
        {
          name: 'root',
          children: { 'settings.section': { kind: 'list', scope: 'root' } },
        },
        (props: any) => {
          flags.push(props.gptContextPresetControls)
          return React.createElement(
            'main',
            null,
            props.renderSlot('settings.section', {}),
          )
        },
      )
      const original = originalNative(adapted).ModelsSection
      const value = {
        providers: {
          fixture: {
            api: 'openai-responses',
            models: [{ id: 'gpt-example', contextWindow: 750000 }],
          },
        },
      }
      const namespace = {
        ns: 'llm-pi-ai',
        revision: 1,
        value,
        user: value,
        base: {},
        schema: Config.toJSON(),
      }
      const snapshot = {
        status: 'ready',
        writable: true,
        namespaces: new Map([[namespace.ns, namespace]]),
        rows: [
          {
            entry: {
              provider: 'fixture',
              displayName: 'Fixture',
              settingsNs: namespace.ns,
              settingsPath: ['providers', 'fixture'],
              declared: true,
            },
            configured: true,
            models: [],
          },
        ],
      }
      const schema = settingsSchema(ctx)
      slots.register(
        {
          name: 'settings.section',
          id: 'models',
          inject: () => ({
            controller: { store: { getSnapshot: () => snapshot } },
            useSnapshot: (select: (value: typeof snapshot) => unknown) =>
              select(snapshot),
            operations: {},
            schema,
            t: (key: string) => key,
          }),
          children: {
            'settings.models.provider-card': { kind: 'keyed', scope: 'root' },
            'settings.models.footer': { kind: 'list', scope: 'root' },
          },
        },
        original,
      )
      const entry = slots.entries('settings.section')[0]
      const container = document.createElement('div')
      document.body.append(container)
      const generation = generationFixture(adapted)
      Object.assign(entry, { module: nativePackageId })
      const dispose: Array<() => void> = []
      await act(async () => {
        client().apply({
          locale,
          effect: (action: () => () => void) => dispose.push(action()),
          get: (name: string) => generation.get(name) ?? ctx.get(name),
          on: () => () => {},
          remote: { $on: () => () => {} },
          connection: {
            rpc: {
              call: async (_channel: string, endpoint: string) => ({
                ok: true,
                value: endpoint.endsWith('/providerAddresses')
                  ? [
                      {
                        provider: verified ? 'fixture' : 'other',
                        settingsNs: 'llm-pi-ai',
                        settingsPath: ['providers', 'fixture'],
                      },
                    ]
                  : { enabled: false, models: [], status: { state: 'ready' } },
              }),
            },
          },
          slots: {
            entries: (name: any) => slots.entries(name),
            subscribe: (name: any, fn: any) => slots.subscribe(name, fn),
            provideRoot: (contribution: any) => slots.provideRoot(contribution),
            register: (options: any, component: any) =>
              slots.register(options, component),
            inject: (name: any, callback: any) => {
              const release = slots.inject(name, callback)
              dispose.push(release)
              return release
            },
          },
        })
      })
      let unmount!: () => void
      await act(async () => {
        unmount = ctx.uiRenderer.mount(container)
      })
      try {
        expect(flags.at(-1)).toBe(true)
        const mounted = entry.component
        expect(mounted).not.toBe(original)
        const button = (text: string) =>
          [...container.querySelectorAll<HTMLButtonElement>('button')].find(
            (entry) => entry.textContent === text,
          )!
        await act(async () => button('edit').click())
        await act(async () =>
          container
            .querySelector<HTMLButtonElement>('[aria-label="modelAdvanced 1"]')!
            .click(),
        )
        expect(
          !!container.querySelector('select[aria-label="contextWindow 1"]'),
        ).toBe(verified)
        const input = container.querySelector<HTMLInputElement>(
          verified
            ? 'input[placeholder="输入上下文窗口"]'
            : 'input[aria-label="contextWindow 1"]',
        )!
        await act(async () => {
          Object.getOwnPropertyDescriptor(
            HTMLInputElement.prototype,
            'value',
          )!.set!.call(input, '760K')
          input.dispatchEvent(new Event('input', { bubbles: true }))
        })
        expect(input.value).toBe('760K')
        await act(async () => {
          for (const fn of dispose.splice(0).reverse()) fn()
        })
        expect(entry.component).toBe(mounted)
        expect(
          container.querySelector('select[aria-label="contextWindow 1"]'),
        ).toBeNull()
        expect(
          container.querySelector<HTMLInputElement>(
            'input[aria-label="contextWindow 1"]',
          )?.value,
        ).toBe('760K')
      } finally {
        await act(async () => {
          for (const fn of dispose.splice(0).reverse()) fn()
          unmount()
        })
        await ctx.fiber.dispose()
      }
      expect(entry.component).toBe(original)
    },
  )

  it('asks for a refresh instead of reporting a mismatch on hot update', async () => {
    const original = () => null
    const fixture = presetFixture(adapted, original, false, true)
    const container = await fixture.render()
    expect(fixture.entry.component).toBe(original)
    expect(container.textContent).toContain('刷新页面以启用上下文预设')
    expect(container.textContent).not.toContain('已核验版本不一致')
    await act(async () => fixture.locale.setLocale('en'))
    expect(container.textContent).toContain('refresh the page')
  })

  it('keeps provider actions and speed registration available with localized preset feedback', async () => {
    const original = () => null
    const fixture = presetFixture(adapted, original)
    const container = await fixture.render()
    expect(fixture.entry.component).toBe(original)
    expect(fixture.policies()).toBe(0)
    expect(fixture.components.has('conversation.input.left')).toBe(true)
    expect(container.textContent).toContain('无法安装上下文预设')
    const toggle =
      container.querySelector<HTMLButtonElement>('[role="switch"]')!
    expect(toggle.disabled).toBe(false)
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    cleanup.push(() => confirm.mockRestore())
    await act(async () => toggle.click())
    expect(confirm).toHaveBeenCalledWith(
      expect.stringContaining('自定义思考等级可能被覆盖'),
    )
    expect(fixture.calls).toContain('gptModels/configure')
    await act(async () => fixture.locale.setLocale('en'))
    expect(container.textContent).toContain(
      'context presets cannot be installed',
    )
  })

  it('does not overwrite a foreign replacement on disposal', () => {
    const original = originalNative(adapted).ModelsSection
    const fixture = presetFixture(adapted, original)
    expect(fixture.entry.component).not.toBe(original)
    expect(fixture.policies()).toBe(1)
    const foreign = () => null
    fixture.generation.runtime.entries.revisions.set(
      'dsh-gpt-adapter',
      'plugin-boot',
    )
    fixture.entry.component = foreign
    fixture.notify()
    fixture.dispose()
    expect(fixture.entry.component).toBe(foreign)
    expect(fixture.policies()).toBe(0)
    expect(fixture.listeners.size).toBe(0)
    fixture.notify()
    fixture.dispose()
    expect(fixture.entry.component).toBe(foreign)
  })

  it('restores the native component if the optional root policy cannot be installed', async () => {
    const original = originalNative(adapted).ModelsSection
    const fixture = presetFixture(adapted, original, true)
    const container = await fixture.render()
    expect(fixture.entry.component).toBe(original)
    expect(fixture.policies()).toBe(0)
    expect(container.textContent).toContain('无法安装上下文预设')
    expect(fixture.components.has('conversation.input.left')).toBe(true)
  })
})
