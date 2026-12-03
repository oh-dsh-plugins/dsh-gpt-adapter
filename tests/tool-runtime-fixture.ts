import type { Context } from '@deepseek-ai/cordis'

/** Use the host's actual registry generation; never add removed methods to it. */
export async function installToolRoot(
  ctx: Context,
  execute = async () => ({ concluded: true, additionalContexts: [] as any[] }),
) {
  const tools = ctx.get('tools') as any
  if (typeof tools.setRoot === 'function') {
    const pipeline: any = await import('@deepseek-ai/dsh-tools/pipeline')
    return tools.setRoot(new pipeline.NativeToolRegistry())
  }
  return tools.setExecutor({
    describe: (definitions: any[]) => ({
      schemas: definitions.map(({ name, description, parameters }) => ({
        name,
        description,
        parameters,
      })),
    }),
    execute,
  })
}

export function toolDefinitions(tools: any, agent?: any): any[] {
  return typeof tools.getAll === 'function'
    ? tools.getAll(agent)
    : tools.definitions(agent)
}

/** Minimal unit-test agent. Real capture ordering is covered by codex-admission. */
export class ReactLoopAgent {
  cwd: string
  ctx: any
  phase: any = { kind: 'idle' }
  constructor(cwd: string) {
    this.cwd = cwd
  }
  async preStep(_target?: any, _position?: any) {}
}
