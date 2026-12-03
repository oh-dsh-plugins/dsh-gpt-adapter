import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'

/** Execute the browser registration while resolving sidecars beside their owner. */
export function browserFactory(
  file: string,
  modules: (name: string) => any,
  transform?: (source: string) => string,
): any {
  const localRequire = createRequire(file)
  let source = readFileSync(file, 'utf8')
  if (!source.includes('__ModuleLoader__')) return localRequire(file)
  if (transform) source = transform(source)
  let entry: any
  new Function('window', source)({
    __ModuleLoader__: {
      load: (value: any) => {
        entry = value
      },
    },
  })
  if (!entry) throw new Error(`No browser factory in ${file}`)
  return entry.factory((name: string) =>
    name.startsWith('.') ? localRequire(name) : modules(name),
  )
}
