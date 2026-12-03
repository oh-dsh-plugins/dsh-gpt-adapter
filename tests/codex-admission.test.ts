import { expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import ToolsService from '@deepseek-ai/dsh-tools'
import { installToolRoot } from './tool-runtime-fixture.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { installCodexCompatibility } from '../src/codex.js'
import { installCodexInstructions } from '../src/codex-instructions.js'

it('refreshes Codex instructions on a real tool continuation without additional messages', async () => {
  const require = createRequire(import.meta.url)
  const native = createRequire(require.resolve('@deepseek-ai/dsh-agent-loop'))
  const [
    { default: Agents },
    { default: Sessions },
    { default: SystemPrompt },
    { default: Projections },
  ] = await Promise.all(
    [
      '@deepseek-ai/dsh-agent',
      '@deepseek-ai/dsh-session',
      '@deepseek-ai/dsh-system-prompt',
      '@deepseek-ai/dsh-session-projection',
    ].map((name) => import(pathToFileURL(native.resolve(name)).href)),
  )
  const ctx = new Context()
  const requests: any[] = []
  const cwd = '/__dsh_instruction_fixture__/project'
  let version = 'VERSION_ONE'
  vi.stubEnv('DSH_HOME', '/__dsh_instruction_fixture__/dsh')
  vi.stubEnv('DSH_AGENTS_HOME', '/__dsh_instruction_fixture__/agents')
  try {
    ctx.provide('llm', {
      prepareCall: async (config: any) => ({
        config,
        async *stream(request: any) {
          requests.push(request)
          if (requests.length === 1) {
            yield {
              type: 'block-end',
              index: 0,
              block: {
                type: 'tool-call',
                id: 'call_fixture',
                name: 'fixture',
                arguments: '{}',
              },
            }
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
          } else {
            yield { type: 'text-delta', index: 0, text: 'OK' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          }
        },
      }),
    } as any)
    await ctx.plugin(Sessions)
    await ctx.plugin(Agents)
    await ctx.plugin(Projections)
    await ctx.plugin(SystemPrompt, {
      includeHarnessIdentity: false,
      includeRuntimeContext: false,
    })
    await ctx.plugin(ToolsService)
    await installToolRoot(ctx, async () => {
      version = 'VERSION_TWO'
      return { concluded: false, additionalContexts: [] }
    })
    ctx.get('tools')!.register({
      name: 'fixture',
      description: 'Advance fixture instructions',
      parameters: { type: 'object', properties: {} },
      output: {
        schema: { type: 'string' },
        render: () => [{ type: 'text', text: 'OK' }],
      },
      execute: async () => {
        version = 'VERSION_TWO'
        return 'OK'
      },
    })
    ctx.provide('fs', {
      resolve: async (path: string) => path,
      stat: async (path: string) =>
        [join(cwd, '.git'), join(cwd, 'AGENTS.md')].includes(path)
          ? {}
          : undefined,
      readByteRange: async (
        path: string,
        { offset, length }: { offset: number; length: number },
      ) =>
        Buffer.from(path === join(cwd, 'AGENTS.md') ? version : '').subarray(
          offset,
          offset + length,
        ),
    } as any)
    ctx.provide('workingDirectory', { ensure: async () => cwd } as any)
    installCodexInstructions(
      ctx,
      '/__dsh_instruction_fixture__/codex',
      async () => ({}),
    )
    await ctx.plugin(AgentLoop, { agents: [] })
    const agent = await (ctx.get('agentLoop') as any).create(
      'instruction-fixture',
      { provider: 'fixture', model: 'fixture' },
    )
    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text: 'Fixture' }],
        source: { kind: 'fixture' },
      } as any),
    )
    await vi.waitFor(() => {
      expect(requests).toHaveLength(2)
      expect(agent.status).toBe('idle')
    })
    expect(JSON.stringify(requests[0].messages)).toContain('VERSION_ONE')
    expect(JSON.stringify(requests[1].messages)).toContain('VERSION_TWO')
  } finally {
    await ctx.fiber.dispose()
    vi.unstubAllEnvs()
  }
})

it.runIf('setRoot' in ToolsService.prototype)(
  'executes a real stdio MCP through AgentLoop, reconnects after idle, and removes its tools on disable',
  async () => {
    const require = createRequire(import.meta.url)
    const native = createRequire(require.resolve('@deepseek-ai/dsh-agent-loop'))
    const load = (name: string) =>
      import(pathToFileURL(native.resolve(name)).href)
    const [
      { default: Agents },
      { default: Sessions },
      { default: SystemPrompt },
      { default: Projections },
    ] = await Promise.all(
      [
        '@deepseek-ai/dsh-agent',
        '@deepseek-ai/dsh-session',
        '@deepseek-ai/dsh-system-prompt',
        '@deepseek-ai/dsh-session-projection',
      ].map(load),
    )
    const home = await mkdtemp(join(tmpdir(), 'dsh-codex-admission-'))
    const ctx = new Context()
    let runtime: ReturnType<typeof installCodexCompatibility> | undefined
    const requests: any[] = []
    const server = join(home, 'mcp.mjs')
    const starts = join(home, 'starts')
    const calls = join(home, 'calls')
    const lines = async (path: string) =>
      (
        await readFile(path, 'utf8').catch((error) => {
          if (error.code !== 'ENOENT') throw error
          return ''
        })
      )
        .trim()
        .split('\n')
        .filter(Boolean)
    try {
      await writeFile(
        server,
        `
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const [starts, calls] = process.argv.slice(2);
appendFileSync(starts, process.pid + '\\n');
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  if (request.id === undefined) continue;
  let result = {};
  if (request.method === 'initialize') {
    result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
  } else if (request.method === 'tools/list') {
    result = { tools: [{ name: 'read', description: 'Read fixture', inputSchema: { type: 'object', properties: {} } }] };
  } else if (request.method === 'tools/call') {
    appendFileSync(calls, process.pid + '\\n');
    result = { content: [{ type: 'text', text: 'MCP fixture response' }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
}
`,
      )
      await writeFile(
        join(home, 'config.toml'),
        `[mcp_servers.fixture]\ncommand=${JSON.stringify(process.execPath)}\nargs=${JSON.stringify([server, starts, calls])}\n`,
      )
      ctx.provide('llm', {
        prepareCall: async (config: any) => ({
          config,
          async *stream(request: any) {
            requests.push(request)
            if (requests.length === 1 || requests.length === 3) {
              yield {
                type: 'block-end',
                index: 0,
                block: {
                  type: 'tool-call',
                  id: `call_${requests.length}`,
                  name: 'mcp__fixture__read',
                  arguments: '{}',
                },
              }
              yield { type: 'finish', reason: { kind: 'tool-calls' } }
            } else {
              yield { type: 'text-delta', index: 0, text: 'Done' }
              yield { type: 'finish', reason: { kind: 'stop' } }
            }
          },
        }),
      } as any)
      await ctx.plugin(Sessions)
      await ctx.plugin(Agents)
      await ctx.plugin(Projections)
      await ctx.plugin(SystemPrompt, {
        includeHarnessIdentity: false,
        includeRuntimeContext: false,
      })
      await ctx.plugin(ToolsService)
      await installToolRoot(ctx)
      ctx.provide('fs', {
        resolve: async (path: string) => path,
        stat: (path: string) =>
          stat(path).catch((error) => {
            if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error
            return undefined
          }),
        readText: (path: string) => readFile(path, 'utf8'),
      } as any)
      ctx.provide('workingDirectory', { ensure: async () => home } as any)
      runtime = installCodexCompatibility(ctx, {
        enabled: true,
        codexHome: home,
        importInstructions: false,
        importSkills: false,
        importMcpServers: true,
        importPluginResources: false,
        watch: false,
        pollIntervalMs: 250,
        mcpIdleTimeoutMs: 5,
        mcpAllowlist: [],
      })
      await ctx.plugin(AgentLoop, { agents: [] })
      await runtime.refresh()
      const agent = await (ctx.get('agentLoop') as any).create(
        'fixture-native-agent',
        { provider: 'fixture', model: 'fixture' },
      )
      expect(await lines(starts)).toEqual([])
      const prompt = () =>
        createUserMessage({
          content: [{ type: 'text', text: 'Fixture' }],
          source: { kind: 'fixture' },
        } as any)
      agent.followup(prompt())
      const names = (index: number) =>
        (requests[index].tools ?? []).map((tool: any) => tool.name)
      await vi.waitFor(() => {
        expect(requests).toHaveLength(2)
        expect(agent.status).toBe('idle')
      })
      expect(names(0)).toContain('mcp__fixture__read')
      expect(JSON.stringify(requests[1].messages)).toContain(
        'MCP fixture response',
      )
      const first = await lines(calls)
      expect(first).toHaveLength(1)
      await vi.waitFor(() => {
        expect(() => process.kill(Number(first[0]), 0)).toThrow(
          expect.objectContaining({ code: 'ESRCH' }),
        )
      })
      agent.followup(prompt())
      await vi.waitFor(() => {
        expect(requests).toHaveLength(4)
        expect(agent.status).toBe('idle')
      })
      expect(names(2)).toContain('mcp__fixture__read')
      expect(JSON.stringify(requests[3].messages)).toContain(
        'MCP fixture response',
      )
      const second = await lines(calls)
      expect(second).toHaveLength(2)
      expect(new Set(second).size).toBe(2)
      expect(await lines(starts)).toEqual(expect.arrayContaining(second))
      await runtime.dispose()
      agent.followup(prompt())
      await vi.waitFor(() => expect(requests).toHaveLength(5))
      expect(names(4)).not.toContain('mcp__fixture__read')
    } finally {
      await runtime?.dispose()
      await ctx.fiber.dispose()
      await rm(home, { recursive: true, force: true })
    }
  },
)
