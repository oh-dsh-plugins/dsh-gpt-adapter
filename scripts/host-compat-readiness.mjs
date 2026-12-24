const wirePrefix = 'DSH_COMPAT_WIRE '

export async function stopHost(host, exited, grace = 15000) {
  const wait = async (ms) => {
    let timer
    try {
      return await Promise.race([
        exited,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), ms)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }
  host.kill('SIGTERM')
  const result = await wait(grace)
  if (!result) {
    host.kill('SIGKILL')
    if (!(await wait(5000)))
      throw new Error('DSH exit unconfirmed after SIGKILL')
    throw new Error(`DSH did not stop within ${grace}ms; forced SIGKILL`)
  }
  const [code, signal] = result
  if (code !== 0 && signal !== 'SIGTERM')
    throw new Error(`Unexpected DSH exit: ${signal ?? code}`)
}

export function waitForHostReady(host) {
  return new Promise((resolve, reject) => {
    let url
    let wire
    const streams = [host.stdout, host.stderr].map((stream) => {
      let pending = ''
      const capture = (chunk) => {
        pending += chunk
        for (let end; (end = pending.indexOf('\n')) !== -1;) {
          const line = pending.slice(0, end).trimEnd()
          pending = pending.slice(end + 1)
          try {
            const address = line.match(/dsh web:.*?(http:\/\/[^\s]+)/)?.[1]
            if (address) url = new URL(address)
            const marker = line.indexOf(wirePrefix)
            if (marker !== -1)
              wire = JSON.parse(line.slice(marker + wirePrefix.length))
          } catch (cause) {
            finish(new Error('Invalid DSH readiness output', { cause }))
            return
          }
          if (url && wire) {
            finish()
            return
          }
        }
      }
      return { stream, capture }
    })
    const onExit = (code) => finish(new Error(`DSH web exited with ${code}`))
    const onError = (error) => finish(error)
    const timer = setTimeout(
      () =>
        finish(new Error('DSH web or request fixture did not become ready')),
      45000,
    )
    function finish(error) {
      clearTimeout(timer)
      for (const { stream, capture } of streams) stream.off('data', capture)
      host.off('exit', onExit)
      host.off('error', onError)
      if (error) reject(error)
      else resolve({ url, wire })
    }
    host.once('exit', onExit)
    host.once('error', onError)
    for (const { stream, capture } of streams)
      stream.setEncoding('utf8').on('data', capture)
  })
}

export async function finishFixture(primary, ...cleanup) {
  const errors = primary ? [primary] : []
  for (const release of cleanup) {
    try {
      await release()
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length)
    throw new AggregateError(errors, 'Host verification and cleanup failures')
}

export function redactHostLog(value, keys) {
  let text = String(value)
  for (const key of keys) text = text.replaceAll(key, '<key>')
  return text.replace(/https?:\/\/[^\s]+/g, '<url>')
}

export function hasUpgradeHistory(input) {
  const expected = [
    ['user', 'upgrade-before'],
    ['assistant', 'Reply upgrade-before'],
    ['user', 'upgrade-after'],
  ]
  let next = 0
  for (const message of input) {
    const [role, text] = expected[next]
    if (message.role !== role) continue
    const content = message.content
    const matches =
      typeof content === 'string'
        ? content === text
        : Array.isArray(content) &&
          content.some(
            (part) =>
              part.text === text &&
              part.type ===
                (role === 'assistant' ? 'output_text' : 'input_text'),
          )
    if (matches && ++next === expected.length) return true
  }
  return false
}
