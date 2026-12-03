/** The effective configuration location advertised by the native LLM directory. */
export type ProviderAddress = {
  provider: string
  settingsNs: string
  settingsPath: readonly string[]
}

export type ProviderEditorAddress = ProviderAddress & { discoveryNs?: string }

export function addressKey(address: ProviderAddress): string {
  return JSON.stringify([
    address.provider,
    address.settingsNs,
    address.settingsPath,
  ])
}

export function profileAt(
  value: any,
  path: readonly string[],
): Record<string, any> | undefined {
  for (const key of path) value = value?.[key]
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value
    : undefined
}

/** Replace one profile without mutating its namespace or unrelated configuration. */
export function withProfile(
  value: any,
  path: readonly string[],
  profile: Record<string, any>,
): Record<string, any> {
  if (!path.length) return profile
  const [key, ...rest] = path
  return { ...value, [key!]: withProfile(value?.[key!], rest, profile) }
}
