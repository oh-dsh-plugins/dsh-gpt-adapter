const wirePrefix = 'DSH_COMPAT_WIRE '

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
