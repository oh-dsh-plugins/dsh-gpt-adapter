import { EventEmitter } from 'node:events'
import { resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'

const { waitForHostReady } = await import(
  pathToFileURL(resolve('scripts/host-compat-readiness.mjs')).href
)

const host = () =>
  Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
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
