import { reviewedAgentVersions } from '../src/codex-mcp-preparation.js'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import YAML from 'yaml'
import { describe, expect, it } from 'vitest'

const { compatibilityTargets, compatibilityManifest, supportedDshVersions } =
  await import(pathToFileURL(resolve('scripts/compat.mjs')).href)

describe('verified DSH version registry', () => {
  it('adds declarations and source aliases for a newly verified version', () => {
    const manifest = {
      engines: { node: '>=24.9.0', dsh: 'old' },
      devDependencies: {
        '@deepseek-ai/dsh-llm': 'old',
        '@deepseek-ai/cordis': '4.1.0',
        'dsh-old-pi-ai': 'obsolete',
      },
      peerDependencies: {
        '@deepseek-ai/dsh-llm': 'old',
        '@deepseek-ai/cordis': '4.1.0',
      },
    }
    const baseline = {
      version: '2.0.0',
      adapter: '@deepseek-ai/dsh-llm-pi-ai',
      menu: '@deepseek-ai/dsh-client-ui-model-selection',
      settings: '@deepseek-ai/dsh-client-ui-settings-models',
      nodeRange: '>=24',
      fixturePackages: ['@deepseek-ai/dsh-session-data-persisted'],
      peers: { '@deepseek-ai/cordis': '5.0.0' },
      react: { react: '20.0.0' },
    }
    const previous = {
      version: '1.0.0',
      adapter: 'dsh-previous-pi-ai',
      menu: 'dsh-previous-menu',
      settings: 'dsh-previous-settings',
      peers: { '@deepseek-ai/cordis': '4.0.0' },
    }
    const next = compatibilityManifest(
      manifest,
      [baseline, previous],
      baseline.version,
    )
    expect(() => compatibilityManifest(manifest, [previous])).toThrow(
      'Missing development baseline',
    )
    const range = '2.0.0 || 1.0.0'
    expect(next.engines).toEqual({ node: '>=24', dsh: range })
    expect(next.peerDependencies).toEqual({
      '@deepseek-ai/dsh-llm': range,
      '@deepseek-ai/cordis': '5.0.0 || 4.0.0',
    })
    expect(next.devDependencies).toMatchObject({
      '@deepseek-ai/dsh-llm': '2.0.0',
      '@deepseek-ai/cordis': '5.0.0',
      '@deepseek-ai/dsh-session-data-persisted': '2.0.0',
      react: '20.0.0',
      'dsh-previous-pi-ai': 'npm:@deepseek-ai/dsh-llm-pi-ai@1.0.0',
      'dsh-previous-menu':
        'npm:@deepseek-ai/dsh-client-ui-model-selection@1.0.0',
      'dsh-previous-settings':
        'npm:@deepseek-ai/dsh-client-ui-settings-models@1.0.0',
    })
    expect(next.devDependencies).not.toHaveProperty('dsh-old-pi-ai')
    expect(manifest.engines.dsh).toBe('old')
  })

  it('retains the published host targets and their minimum SDKs', () => {
    expect([...reviewedAgentVersions].sort()).toEqual(
      [...supportedDshVersions].sort(),
    )
    expect(supportedDshVersions).toEqual([
      '0.3.0-rc.3',
      '0.3.0-rc.4',
      '0.3.0-rc.5',
      '0.4.0-alpha.1',
    ])
    expect(
      compatibilityTargets.map(({ piAi }: { piAi: string }) => piAi),
    ).toEqual(['1.9.0', '1.9.0', '1.9.0', '1.11.0'])
    const manifest = JSON.parse(readFileSync('package.json', 'utf8'))
    expect(
      compatibilityManifest(manifest, [...compatibilityTargets].reverse())
        .devDependencies,
    ).toEqual(compatibilityManifest(manifest).devDependencies)
  })

  it('feeds every packed-artifact target to the CI matrix', () => {
    const output = execFileSync(
      process.execPath,
      ['scripts/compat-matrix.mjs'],
      {
        encoding: 'utf8',
      },
    ).trim()
    expect(JSON.parse(output.slice('dsh='.length))).toEqual(
      compatibilityTargets.map(
        ({ version, node }: { version: string; node: string }) => ({
          version,
          node,
        }),
      ),
    )
    const workflow = YAML.parse(
      readFileSync('.github/workflows/ci.yml', 'utf8'),
    )
    expect(workflow.jobs.compatibility.needs).toEqual(['versions', 'test'])
    expect(workflow.jobs.compatibility.strategy.matrix.dsh).toBe(
      '${{ fromJSON(needs.versions.outputs.dsh) }}',
    )
    expect(workflow.jobs.versions.outputs.dsh).toBe(
      '${{ steps.matrix.outputs.dsh }}',
    )
  })
})
