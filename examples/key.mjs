// Shared by the examples: the Caelara key from CAELARA_API_KEY, or the one saved by `npx -y @caelaralabs/mcp init`
// (~/.caelaralabs/credentials.json). It is only ever shown masked.
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const API = process.env.CAELARA_EDGE_URL || 'https://api.caelaralabs.com'

export function resolveKey(env = process.env, home = homedir()) {
  if (env.CAELARA_API_KEY) return env.CAELARA_API_KEY
  const file = join(home, '.caelaralabs', 'credentials.json')
  if (!existsSync(file)) return null
  try {
    const c = JSON.parse(readFileSync(file, 'utf8'))
    return typeof c.key === 'string' && (!c.expires_at || Date.parse(c.expires_at) > Date.now()) ? c.key : null
  } catch {
    return null
  }
}

export const mask = (k) => (typeof k === 'string' && k.length > 12 ? `${k.slice(0, 9)}****${k.slice(-4)}` : '****')

export async function call(fetcher, method, path, key, body) {
  const r = await fetcher(`${API}${path}`, {
    method,
    headers: { Accept: 'application/json', 'User-Agent': 'CaelaraLabs-Engine/1.0', ...(key ? { 'X-Caelara-Key': key } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const json = await r.json().catch(() => ({}))
  return { status: r.status, ok: r.ok, body: json }
}

export const NO_KEY = 'No Caelara key found. Run `npx -y @caelaralabs/mcp init` to set up a trial key, or set CAELARA_API_KEY.'
