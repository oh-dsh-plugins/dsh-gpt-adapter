import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

// Build-time aliases keep the shipped bundle independent of dev dependencies.
export const developmentBaseline = '0.3.0-rc.3'
const rc = {
  piAi: '1.9.0',
  peers: {
    '@deepseek-ai/cordis': '4.2.1',
    '@deepseek-ai/schemastery': '3.20.1',
    '@deepseek-ai/cordis-plugin-timer': '1.3.1',
    '@deepseek-ai/cordis-plugin-loader': '1.2.1',
    '@deepseek-ai/cordis-plugin-include': '1.2.1',
    '@deepseek-ai/cordis-plugin-group': '1.2.1',
  },
}
export const compatibilityTargets = [
  ...[developmentBaseline, '0.3.0-rc.4', '0.3.0-rc.5'].map((version) => ({
    version,
    ...rc,
  })),
  {
    version: '0.4.0-alpha.1',
    piAi: '1.11.0',
    peers: {
      '@deepseek-ai/cordis': '4.2.2-alpha.3',
      '@deepseek-ai/schemastery': '3.20.2-alpha.3',
      '@deepseek-ai/cordis-plugin-timer': '1.3.2-alpha.3',
      '@deepseek-ai/cordis-plugin-loader': '1.2.2-alpha.3',
      '@deepseek-ai/cordis-plugin-include': '1.2.2-alpha.3',
      '@deepseek-ai/cordis-plugin-group': '1.2.2-alpha.3',
    },
  },
].map((target) => {
  const prefix =
    target.version === developmentBaseline
      ? '@deepseek-ai/dsh-'
      : `dsh-${target.version}-`
  return {
    ...target,
    adapter: prefix + 'llm-pi-ai',
    menu: prefix + 'client-ui-model-selection',
    settings: prefix + 'client-ui-settings-models',
    node: '24.22.3',
    nodeRange: '^24.22.3 || >=26.13.1',
    fixturePackages: ['@deepseek-ai/dsh-session-data-persisted'],
    react: {
      react: '19.3.1',
      'react-dom': '19.3.1',
      '@types/react': '19.3.3',
      '@types/react-dom': '19.3.0',
    },
  }
})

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
  baselineVersion = developmentBaseline,
) {
  const baseline = targets.find((t) => t.version === baselineVersion)
  if (!baseline)
    throw new Error(`Missing development baseline ${baselineVersion}`)
  const versions = targets.map(({ version }) => version)
  const range = versions.join(' || ')
  const devDependencies = Object.fromEntries(
    Object.entries(manifest.devDependencies).filter(
      ([name]) => !name.startsWith('dsh-') && !fixturePackageNames.has(name),
    ),
  )
  for (const name of Object.keys(devDependencies))
    if (name.startsWith('@deepseek-ai/dsh-'))
      devDependencies[name] = baseline.version
  Object.assign(devDependencies, baseline.peers, baseline.react)
  for (const name of baseline.fixturePackages ?? [])
    devDependencies[name] = baseline.version
  for (const target of targets)
    for (const [key, name] of Object.entries(nativePackages))
      if (target[key] !== name)
        devDependencies[target[key]] = 'npm:' + name + '@' + target.version
  return {
    ...manifest,
    engines: {
      ...manifest.engines,
      node: baseline.nodeRange,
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
