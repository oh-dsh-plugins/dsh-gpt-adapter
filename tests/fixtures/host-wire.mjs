import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  createAssistantMessage,
  createToolResultMessage,
} from '@deepseek-ai/dsh-llm'

export const inject = ['llm', 'gptModels']

const model = 'gpt-5.4'
const tool = {
  name: 'fixture',
  description: 'Return a fixed value',
  parameters: { type: 'object', properties: {} },
}
const text = (text) => ({ type: 'text', text })
const user = (input) => ({ role: 'user', content: [text(input)] })

export async function apply(ctx) {
  const adapter = import.meta.resolve('@deepseek-ai/dsh-llm-pi-ai')
  const plugin = import.meta.resolve('dsh-gpt-adapter')
  const sdk = (from) => {
    const url = import.meta.resolve('@earendil-works/pi-ai/providers/all', from)
    const { version } = JSON.parse(
      readFileSync(new URL('../../package.json', url), 'utf8'),
    )
    return { url, version }
  }

  const send = async (provider, messages, tools) => {
    const chunks = []
    for await (const chunk of ctx.llm.stream({
      provider,
      model,
      sessionId: 'compat-wire-fixture',
      system: 'Fixture system prompt',
      messages,
      tools,
      reasoningEffort: 'high',
      signal: AbortSignal.timeout(10000),
    }))
      chunks.push(chunk)
    return chunks
  }
  await ctx.gptModels.setSpeed(
    'compat-wire-fixture',
    'gateway-fixture',
    model,
    'fast',
  )
  const responses = await send(
    'gateway-fixture',
    [user('Responses fixture')],
    [tool],
  )
  assert.equal(
    responses.at(-1)?.reason?.kind,
    'stop',
    JSON.stringify(responses),
  )
  assert.ok(
    responses.some(
      (chunk) => chunk.type === 'text-delta' && chunk.text === 'OK',
    ),
  )

  const configurable = ctx.llm.listConfigurableProviders()
  const providers = ['completions-fixture']
  if (
    configurable.some(
      ({ provider }) => provider === 'completions-default-fixture',
    )
  )
    providers.push('completions-default-fixture')
  for (const provider of providers) {
    const first = user('Call the fixture tool')
    const chat = await send(provider, [first], [tool])
    assert.equal(chat.at(-1)?.reason?.kind, 'tool-calls', JSON.stringify(chat))
    const call = chat.find(
      (chunk) => chunk.type === 'block-end' && chunk.block.type === 'tool-call',
    )?.block
    assert.equal(call?.name, tool.name)
    const continued = await send(
      provider,
      [
        first,
        createAssistantMessage({
          content: [call],
          source: { provider, model },
        }),
        createToolResultMessage({
          callId: call.id,
          content: [text('fixture result')],
          isError: false,
        }),
        user('Continue without tools'),
      ],
      [],
    )
    assert.equal(
      continued.at(-1)?.reason?.kind,
      'stop',
      JSON.stringify(continued),
    )
    assert.ok(
      continued.some(
        (chunk) => chunk.type === 'text-delta' && chunk.text === 'OK',
      ),
    )
  }

  const diagnostic = configurable.find(
    ({ provider }) => provider === 'openai-codex',
  )?.error
  console.log(
    'DSH_COMPAT_WIRE ' +
      JSON.stringify({ plugin: sdk(plugin), native: sdk(adapter), diagnostic }),
  )
}
