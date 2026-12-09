import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

// Build-time aliases keep the shipped bundle independent of dev dependencies.
export const compatibilityTargets = [
  {
    version: '0.2.3-alpha.4',
    adapter: '@deepseek-ai/dsh-llm-pi-ai',
    menu: '@deepseek-ai/dsh-client-ui-model-selection',
    settings: '@deepseek-ai/dsh-client-ui-settings-models',
    fixturePackages: ['@deepseek-ai/dsh-session-data-persisted'],
    peers: {
      '@deepseek-ai/cordis': '4.2.0-alpha.3',
      '@deepseek-ai/schemastery': '3.20.0-alpha.3',
      '@deepseek-ai/cordis-plugin-timer': '1.3.0-alpha.3',
      '@deepseek-ai/cordis-plugin-loader': '1.2.0-alpha.3',
      '@deepseek-ai/cordis-plugin-include': '1.2.0-alpha.3',
      '@deepseek-ai/cordis-plugin-group': '1.2.0-alpha.3',
    },
    react: {
      react: '19.3.1',
      'react-dom': '19.3.1',
      '@types/react': '19.3.3',
      '@types/react-dom': '19.3.0',
    },
  },
  {
    version: '0.2.3-alpha.3',
    adapter: 'dsh-alpha3-pi-ai',
    menu: 'dsh-alpha3-model-selection',
    settings: 'dsh-alpha3-model-settings',
    peers: {
      '@deepseek-ai/cordis': '4.2.0-alpha.2',
      '@deepseek-ai/schemastery': '3.20.0-alpha.2',
      '@deepseek-ai/cordis-plugin-timer': '1.3.0-alpha.2',
      '@deepseek-ai/cordis-plugin-loader': '1.2.0-alpha.2',
      '@deepseek-ai/cordis-plugin-include': '1.2.0-alpha.2',
      '@deepseek-ai/cordis-plugin-group': '1.2.0-alpha.2',
    },
    react: {
      react: '19.3.1',
      'react-dom': '19.3.1',
      '@types/react': '19.3.3',
      '@types/react-dom': '19.3.0',
    },
  },
  {
    version: '0.2.3-alpha.2',
    adapter: 'dsh-alpha2-pi-ai',
    menu: 'dsh-alpha2-model-selection',
    settings: 'dsh-alpha2-model-settings',
    peers: {
      '@deepseek-ai/cordis': '4.2.0-alpha.1',
      '@deepseek-ai/schemastery': '3.20.0-alpha.1',
      // Do not float to newer prereleases with a different Cordis peer graph.
      '@deepseek-ai/cordis-plugin-timer': '1.3.0-alpha.1',
      '@deepseek-ai/cordis-plugin-loader': '1.2.0-alpha.1',
      '@deepseek-ai/cordis-plugin-include': '1.2.0-alpha.1',
      '@deepseek-ai/cordis-plugin-group': '1.2.0-alpha.1',
    },
    react: {
      react: '18.3.1',
      'react-dom': '18.3.1',
      '@types/react': '18.3.28',
      '@types/react-dom': '18.3.7',
    },
  },
].map((target) => ({
  node: '24.22.3',
  nodeRange: '^24.22.3 || >=26.13.1',
  ...target,
}))

export const supportedDshVersions = compatibilityTargets.map(
  ({ version }) => version,
)

export const supportedDshRange = supportedDshVersions.join(' || ')

// These packages are available only in the corresponding test composition.
export const fixturePackageNames = new Set(
  compatibilityTargets.flatMap((target) => target.fixturePackages ?? []),
)

export const nativePackages = {
  adapter: '@deepseek-ai/dsh-llm-pi-ai',
  menu: '@deepseek-ai/dsh-client-ui-model-selection',
  settings: '@deepseek-ai/dsh-client-ui-settings-models',
}
export const sourceAliases = compatibilityTargets.flatMap((target) =>
  Object.keys(nativePackages)
    .map((key) => target[key])
    .filter((name) => name.startsWith('dsh-')),
)

/** npm needs literal ranges; derive those declarations from the verified targets. */
export function compatibilityManifest(
  manifest,
  targets = compatibilityTargets,
) {
  const versions = targets.map(({ version }) => version)
  const range = versions.join(' || ')
  const devDependencies = Object.fromEntries(
    Object.entries(manifest.devDependencies).filter(
      ([name]) => !name.startsWith('dsh-') && !fixturePackageNames.has(name),
    ),
  )
  for (const name of Object.keys(devDependencies))
    if (name.startsWith('@deepseek-ai/dsh-'))
      devDependencies[name] = versions[0]
  Object.assign(devDependencies, targets[0].peers, targets[0].react)
  for (const name of targets[0].fixturePackages ?? [])
    devDependencies[name] = versions[0]
  for (const target of targets)
    for (const [key, name] of Object.entries(nativePackages))
      if (target[key] !== name)
        devDependencies[target[key]] = 'npm:' + name + '@' + target.version
  return {
    ...manifest,
    engines: {
      ...manifest.engines,
      node: targets[0].nodeRange,
      dsh: range,
    },
    devDependencies,
    peerDependencies: Object.fromEntries(
      Object.entries(manifest.peerDependencies).map(([name, value]) => [
        name,
        name.startsWith('@deepseek-ai/dsh-')
          ? range
          : [
              ...new Set(
                targets.map((target) => target.peers?.[name] ?? value),
              ),
            ].join(' || '),
      ]),
    ),
  }
}

export function menuSource(
  packageName = '@deepseek-ai/dsh-client-ui-model-selection',
) {
  const require = createRequire(import.meta.url)
  const pkg = require(packageName + '/package.json')
  if (!supportedDshVersions.includes(pkg.version))
    throw new Error(`Unsupported model menu ${pkg.version}`)
  return {
    version: pkg.version,
    source: readFileSync(require.resolve(packageName + '/client'), 'utf8'),
  }
}

export function compatibilitySource(
  packageName = '@deepseek-ai/dsh-llm-pi-ai',
) {
  const require = createRequire(import.meta.url)
  const pkg = require(packageName + '/package.json')
  if (!supportedDshVersions.includes(pkg.version))
    throw new Error(
      `Unsupported DSH adapter ${pkg.version}; expected ${supportedDshVersions.join(', ')}`,
    )
  return {
    version: pkg.version,
    source: readFileSync(require.resolve(packageName), 'utf8'),
  }
}
