import { symbols } from '@deepseek-ai/cordis'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'

/** Prepare scoped clients before DSH captures its immutable step tool admission. */
export function installMcpPreparation(
  service: any,
  prepare: (agent: any, signal?: AbortSignal) => Promise<void>,
  context?: any,
): () => void {
  service = service[symbols.original] ?? service
  const original = service.resolve
  if (typeof original !== 'function') {
    if (typeof service.setRoot !== 'function' || !context)
      throw new Error('Unsupported DSH tool admission service')
    return installAgentPreparation(context, prepare)
  }
  let active: typeof prepare | undefined = prepare
  async function resolve(this: any, context: any) {
    context.signal?.throwIfAborted()
    await active?.(context.agent, context.signal)
    context.signal?.throwIfAborted()
    return original.call(this, context)
  }
  service.resolve = resolve
  return () => {
    active = undefined
    if (service.resolve === resolve) service.resolve = original
  }
}

const rcLoop =
  '0fd3fdba8bc06c1b88e364495b93ee19809f6ea55eb9d00ab52268b2dc3c14d0'
const reviewedAgentLoops = new Map([
  ['0.3.0-rc.3', rcLoop],
  ['0.3.0-rc.4', rcLoop],
  ['0.3.0-rc.5', rcLoop],
  [
    '0.4.0-alpha.1',
    '4b558910f6f59a3549054dbcaf3575807cd256bb6d2884a8bd17be96442feb3e',
  ],
])

/** Prepare before the tool snapshot, which precedes the public pre-step event. */
function installAgentPreparation(
  context: any,
  prepare: (agent: any, signal?: AbortSignal) => Promise<void>,
): () => void {
  const require = createRequire(import.meta.url)
  const pkg = require('@deepseek-ai/dsh-agent-loop/package.json')
  const hash = createHash('sha256')
    .update(readFileSync(require.resolve('@deepseek-ai/dsh-agent-loop')))
    .digest('hex')
  if (hash !== reviewedAgentLoops.get(pkg.version))
    throw new Error(
      'The installed DSH agent loop differs from the verified build',
    )
  let active = true
  const restorers = new Map<object, () => void>()
  const install = (traced: any) => {
    const agent = traced[symbols.original] ?? traced
    if (restorers.has(agent) || agent.constructor?.name !== 'ReactLoopAgent')
      return
    const original = agent.preStep
    if (typeof original !== 'function' || !agent.phase)
      throw new Error('Unsupported DSH agent preparation boundary')
    const descriptor = Object.getOwnPropertyDescriptor(agent, 'preStep')
    async function preStep(this: any, target: any, position: any) {
      if (this.phase?.kind === 'running') {
        const signal: AbortSignal = this.phase.abort.signal
        signal.throwIfAborted()
        if (!active) throw new Error('Codex compatibility disposed')
        await prepare(this, signal)
        signal.throwIfAborted()
        if (!active) throw new Error('Codex compatibility disposed')
      }
      return original.call(this, target, position)
    }
    agent.preStep = preStep
    restorers.set(agent, () => {
      if (agent.preStep !== preStep) return
      if (descriptor) Object.defineProperty(agent, 'preStep', descriptor)
      else delete agent.preStep
    })
  }
  const remove = context.on('agent/created', ({ agent }: any) => install(agent))
  const removeDisposed = context.on(
    'agent/disposed',
    ({ agent: traced }: any) => {
      const agent = traced[symbols.original] ?? traced
      restorers.get(agent)?.()
      restorers.delete(agent)
    },
  )
  for (const agent of context.agents.list()) install(agent)
  return () => {
    active = false
    remove()
    removeDisposed()
    for (const restore of restorers.values()) restore()
    restorers.clear()
  }
}

export const reviewedAgentVersions = [...reviewedAgentLoops.keys()]
