import { build } from 'esbuild'
import { mkdir, writeFile, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import {
  developmentBaseline,
  compatibilitySource,
  compatibilityTargets,
  menuSource,
} from './compat.mjs'
import { nativeContextSettingsSource } from './native-context-settings.mjs'
import { fileURLToPath } from 'node:url'

await rm('lib', { recursive: true, force: true })
await mkdir('lib', { recursive: true })
await build({
  entryPoints: ['src/host.ts'],
  outfile: 'lib/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
})
await build({
  entryPoints: ['src/index.ts'],
  outfile: 'lib/core.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
})
const runtimes = compatibilityTargets.map((target) => {
  const adapter = compatibilitySource(target.adapter)
  const menu = menuSource(target.menu)
  const settings = nativeContextSettingsSource(target.settings)
  if (
    [adapter.version, menu.version, settings.version].some(
      (version) => version !== target.version,
    )
  )
    throw new Error(
      'Mismatched native build dependencies for ' + target.version,
    )
  return { adapter, menu, settings }
})
const sha256 = (source) => createHash('sha256').update(source).digest('hex')
const settingsStyles = Object.fromEntries(
  runtimes.map(({ settings }) => [settings.version, settings.settingsStyles]),
)
const nativeContextSettings = []
for (const { settings } of runtimes) {
  const factorySha256 = sha256(settings.factorySource)
  const existing = nativeContextSettings.find(
    (candidate) => candidate.factorySha256 === factorySha256,
  )
  if (existing) {
    if (
      existing.body !== settings.body ||
      existing.factorySource !== settings.factorySource
    )
      throw new Error('Ambiguous native Models factory for ' + settings.version)
    existing.versions.push(settings.version)
  } else {
    nativeContextSettings.push({
      ...settings,
      factorySha256,
      versions: [settings.version],
    })
  }
}
await build({
  entryPoints: ['src/client/index.tsx'],
  outfile: 'lib/client.js',
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  external: [
    'react',
    'react/jsx-runtime',
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-store',
  ],
  plugins: [
    {
      name: 'native-context-settings',
      setup(build) {
        build.onResolve(
          { filter: new RegExp('^dsh-gpt-adapter/native-context-settings$') },
          () => ({
            path: 'native-context-settings',
            namespace: 'gpt-context',
          }),
        )
        build.onLoad({ filter: /.*/, namespace: 'gpt-context' }, () => ({
          contents: `
            import * as React from 'react';
            import * as JSX from 'react/jsx-runtime';
            import * as Primitives from '@deepseek-ai/dsh-client-ui-primitives';
            import * as Store from '@deepseek-ai/dsh-client-store';
            import { ContextWindowPreset, OwnedErrorMessage, ProviderPresetScope, useContextWindowPresets, useVerifiedProvider } from ${JSON.stringify(fileURLToPath(new URL('../src/client/context-window-preset.tsx', import.meta.url)))};
            import { isGptModel } from ${JSON.stringify(fileURLToPath(new URL('../src/capabilities.ts', import.meta.url)))};
            import { validContextWindow } from ${JSON.stringify(fileURLToPath(new URL('../src/context-window.ts', import.meta.url)))};
            function nativeRequire(name) {
              const modules = {'react': React, 'react/jsx-runtime': JSX, '@deepseek-ai/dsh-client-ui-primitives': Primitives, '@deepseek-ai/dsh-client-ui-primitives/client': Primitives, '@deepseek-ai/dsh-client-store': Store};
              if (!(name in modules)) throw new Error('Unsupported native Models dependency: ' + name);
              return modules[name];
            }
            export const nativeModelsRuntimes = [${nativeContextSettings
              .map(
                (settings) => `(() => {
              let component;
              return {
                versions: ${JSON.stringify(settings.versions)},
                factorySha256: ${JSON.stringify(settings.factorySha256)},
                expectedModelsSectionSource: ${JSON.stringify(settings.expectedModelsSectionSource)},
                getComponent() {
                  if (!component) component = ((require) => { ${settings.body} })(nativeRequire).ModelsSection;
                  return component;
                },
              };
            })()`,
              )
              .join(',')}];
          `,
          loader: 'js',
          resolveDir: fileURLToPath(new URL('../', import.meta.url)),
        }))
      },
    },
    {
      name: 'native-settings-styles',
      setup(build) {
        build.onResolve(
          { filter: /^dsh-gpt-adapter\/native-settings-styles$/ },
          () => ({
            path: 'native-settings-styles',
            namespace: 'gpt-native',
          }),
        )
        build.onLoad({ filter: /.*/, namespace: 'gpt-native' }, () => ({
          contents: `
            const styles = ${JSON.stringify(settingsStyles)};
            export const panelCss = '.gpt-adapter-customized {border: 1px solid var(--border-color); border-radius: 8px; margin-top: 12px;} .gpt-adapter-customized > summary {padding: 10px 12px; cursor: pointer;} .gpt-adapter-customizedBody {padding: 0 12px 12px;}';
            export default styles[window.__DSH_BOOT__?.release?.version] ?? styles[${JSON.stringify(developmentBaseline)}];
          `,
          loader: 'js',
        }))
      },
    },
  ],
  banner: {
    js: 'window.__ModuleLoader__.load({id: "dsh-gpt-adapter", factory: (require) => { var module = {exports: {}}; var exports = module.exports;',
  },
  footer: { js: 'return module.exports; }});' },
})
await writeFile(
  'lib/compatibility.json',
  JSON.stringify(
    {
      runtimes: runtimes.map(({ adapter, menu, settings }) => ({
        adapterVersion: adapter.version,
        sourceSha256: sha256(adapter.source),
        menuVersion: menu.version,
        settingsSha256: sha256(settings.source),
        menuSha256: sha256(menu.source),
      })),
    },
    null,
    2,
  ),
)
