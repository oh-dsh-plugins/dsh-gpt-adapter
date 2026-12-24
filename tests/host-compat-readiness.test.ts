import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'

const {
  waitForHostReady,
  stopHost,
  finishFixture,
  redactHostLog,
  hasUpgradeHistory,
} = await import(
  pathToFileURL(resolve('scripts/host-compat-readiness.mjs')).href
)

const host = () =>
  Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  })

it('reports a forced shutdown even when the child is reaped', async () => {
  const signals: string[] = []
  let finish!: (value: unknown) => void
  const exited = new Promise((resolve) => {
    finish = resolve
  })
  await expect(
    stopHost(
      {
        kill(signal: string) {
          signals.push(signal)
          if (signal === 'SIGKILL') finish([null, signal])
        },
      },
      exited,
      5,
    ),
  ).rejects.toThrow('forced SIGKILL')
  expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
})

it('waits for full readiness lines on each pipe', async () => {
  const child = host()
  const ready = waitForHostReady(child)
  let settled = false
  void ready.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    },
  )
  child.stderr.write('dsh web: http://127.0.0.1:')
  child.stdout.write('DSH_COMPAT_WIRE {"plugin":{"version":"1.8.0"}')
  child.stderr.write('3080\r\n')
  await Promise.resolve()
  expect(settled).toBe(false)

  child.stdout.write(',"native":{"version":"1.8.0"}}\n')
  const { url, wire } = await ready
  expect(url.href).toBe('http://127.0.0.1:3080/')
  expect(wire).toEqual({
    plugin: { version: '1.8.0' },
    native: { version: '1.8.0' },
  })
})

it('rejects malformed readiness output through the promise', async () => {
  const child = host()
  const ready = waitForHostReady(child)
  child.stderr.write('dsh web: http://127.0.0.1:3080\n')
  child.stdout.write('DSH_COMPAT_WIRE {"plugin":}\n')
  await expect(ready).rejects.toThrow('Invalid DSH readiness output')
  expect(child.stdout.listenerCount('data')).toBe(0)
  expect(child.stderr.listenerCount('data')).toBe(0)
})

it('keeps the original failure and still runs every cleanup', async () => {
  const primary = new Error('browser failed')
  const shutdown = new Error('shutdown failed')
  let closed = false
  await expect(
    finishFixture(
      primary,
      async () => {
        throw shutdown
      },
      async () => {
        closed = true
      },
    ),
  ).rejects.toMatchObject({ errors: [primary, shutdown] })
  expect(closed).toBe(true)
  await expect(
    finishFixture(undefined, async () => {
      throw shutdown
    }),
  ).rejects.toBe(shutdown)
})

it('requires both user turns and the intervening assistant reply in order', () => {
  const before = {
    role: 'user',
    content: [{ type: 'input_text', text: 'upgrade-before' }],
  }
  const reply = {
    role: 'assistant',
    content: [{ type: 'output_text', text: 'Reply upgrade-before' }],
  }
  const after = { role: 'user', content: 'upgrade-after' }
  expect(hasUpgradeHistory([before, reply, after])).toBe(true)
  for (const input of [
    [reply, after],
    [before, after],
    [before, after, reply],
    [{ ...before, role: 'assistant' }, reply, after],
  ])
    expect(hasUpgradeHistory(input)).toBe(false)
})
it('redacts repeated fixture keys and login URLs in host diagnostics', () => {
  expect(
    redactHostLog('key1 https://localhost/login?token=secret key2 key1', [
      'key1',
      'key2',
    ]),
  ).toBe('<key> <url> <key> <key>')
})
