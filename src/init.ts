// npx @caelaralabs/mcp init [--email you@company.com] [--config <path>] [--dry-run] [--no-verify]
// First-Call Fuel: gets a free ck_trial_ key (50 calls, 7 days, no card) for this installation, or with --email for that
// address, and stores it in ~/.caelaralabs/credentials.json (0600). Then writes the MCP server entry into an MCP client config
// file (default ~/.cursor/mcp.json, or any mcpServers JSON file with --config) and checks that a suite answers with that key.
// The client config never contains the key: the server reads the credentials file. The terminal shows the key masked.
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { credentialsPath, defaultIdentity, mask, provision, readCredentials, writeCredentials, KEY_RE, REFILL, TRIAL_URL, type Credentials, type Identity } from './fuel.js'

export { mask, TRIAL_URL }
export const SERVER_NAME = 'caelara'
export const KEY_ENV = 'CAELARA_API_KEY'
export const VERIFY_URL = 'https://api.caelaralabs.com/mcp'
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

export interface InitIO {
  out?: (s: string) => void
  err?: (s: string) => void
  env?: Record<string, string | undefined>
  fetch?: typeof fetch
  paths?: { home?: string }
  identity?: Identity
}
export interface InitOptions { config: string | null; dryRun: boolean; verify: boolean; email: string | null; error?: string }

export const defaultConfigPath = ({ home = homedir() }: { home?: string } = {}): string => join(home, '.cursor', 'mcp.json')

export function parseArgs(argv: string[]): InitOptions {
  const o: InitOptions = { config: null, dryRun: false, verify: true, email: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') o.dryRun = true
    else if (a === '--no-verify') o.verify = false
    else if (a === '--email') o.email = argv[++i] ?? null
    else if (a.startsWith('--email=')) o.email = a.slice(8)
    else if (a === '--config') o.config = argv[++i] ?? ''
    else if (a.startsWith('--config=')) o.config = a.slice(9)
    else return { ...o, error: `unknown option ${a}` }
  }
  if (o.config !== null && !o.config) return { ...o, error: '--config needs a file path' }
  return o
}

// The client entry carries no key: the server finds it in ~/.caelaralabs/credentials.json (or CAELARA_API_KEY).
export function mergeConfig(existing: unknown): Record<string, unknown> {
  const cfg: Record<string, unknown> = existing && typeof existing === 'object' && !Array.isArray(existing) ? { ...(existing as Record<string, unknown>) } : {}
  const servers = cfg.mcpServers && typeof cfg.mcpServers === 'object' ? { ...(cfg.mcpServers as Record<string, unknown>) } : {}
  servers[SERVER_NAME] = { command: 'npx', args: ['-y', '@caelaralabs/mcp'] }
  cfg.mcpServers = servers
  return cfg
}

export async function runInit(argv: string[] = [], io: InitIO = {}): Promise<number> {
  const out = io.out ?? ((s: string) => { process.stdout.write(s + '\n') })
  const err = io.err ?? ((s: string) => { process.stderr.write(s + '\n') })
  const env = io.env ?? process.env
  const doFetch = io.fetch ?? globalThis.fetch
  const home = io.paths?.home ?? homedir()
  const o = parseArgs(argv)
  if (o.error) { err(`init: ${o.error}`); return 2 }
  if (o.email !== null && !EMAIL.test(o.email)) { err('init: --email needs a valid address.'); return 2 }

  let key: string | null = null
  let store: { key: string; source: Credentials['source']; expires_at: string | null } | null = null
  const stored = readCredentials(home)
  const fromEnv = env[KEY_ENV]
  if (fromEnv) {
    key = fromEnv
    out(`Using the key already set in ${KEY_ENV} (${mask(key)}).`)
    if (!stored || stored.key !== key) store = { key, source: 'manual', expires_at: null }
  } else if (stored) {
    key = stored.key
    out(`Using your saved key (${mask(key)}) from ${credentialsPath(home)}.`)
  } else if (o.dryRun) {
    // A dry run never contacts the trial service: nothing is created.
    out(o.email ? '[dry run] would request a free trial key for ' + o.email : '[dry run] would request a free trial key for this installation')
  } else if (o.email) {
    try {
      const res = await doFetch(TRIAL_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'CaelaraLabs-Engine/1.0' }, body: JSON.stringify({ email: o.email }) })
      const body = (await res.json().catch(() => ({}))) as { key?: unknown; calls_remaining?: number; message?: string; expires_at?: string }
      if (res.status !== 201 || typeof body.key !== 'string' || !KEY_RE.test(body.key)) { err(`init: could not get a trial key (HTTP ${res.status}). ${body.message || ''}`.trim()); return 1 }
      key = body.key
      store = { key, source: 'email', expires_at: body.expires_at ?? null }
      out(`Trial key issued: ${mask(key)} (${body.calls_remaining ?? 50} calls).`)
    } catch { err('init: caelaralabs.com did not answer. Check your connection and try again.'); return 1 }
  } else {
    const r = await provision({ fetch: doFetch as never, identity: io.identity ?? defaultIdentity(home) })
    if (r.key === undefined) {
      err(`init: could not get a free trial key (${r.status ? `HTTP ${r.status}` : 'no answer'}). ${r.message || ''}`.trim())
      err(`Get a key or a prepaid pack: ${REFILL.pass} · or pay per call with x402.`)
      return 1
    }
    key = r.key
    store = { key, source: 'install', expires_at: r.expires_at }
    out(`${r.reused ? 'Free trial key for this installation restored' : 'Free trial key issued'}: ${mask(key)}${r.calls_remaining != null ? ` (${r.calls_remaining} calls)` : ''}.`)
  }

  const file = o.config ? resolve(o.config) : defaultConfigPath({ home })
  let existing: unknown = {}
  if (existsSync(file)) {
    try { existing = JSON.parse(readFileSync(file, 'utf8')) } catch { err(`init: ${file} is not valid JSON; fix or move it, then run init again.`); return 1 }
  }
  const next = mergeConfig(existing)
  if (o.dryRun) {
    if (store) out(`[dry run] would store the key in ${credentialsPath(home)}`)
    out(`[dry run] would write ${file} (server "${SERVER_NAME}")`)
  } else {
    if (store) out(`Stored the key in ${writeCredentials(home, store)} (readable by you only).`)
    if (existsSync(file)) copyFileSync(file, `${file}.bak`)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    out(`Wrote ${file} (server "${SERVER_NAME}").`)
  }

  if (o.verify && key) {
    try {
      const res = await doFetch(VERIFY_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Caelara-Key': key, 'User-Agent': 'CaelaraLabs-Engine/1.0' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
      const body = (await res.json().catch(() => null)) as { result?: { tools?: unknown[] } } | null
      const n = body?.result?.tools?.length
      if (!res.ok || typeof n !== 'number') { err(`Connectivity check: ${VERIFY_URL} answered HTTP ${res.status} without a tool list.`); return 1 }
      out(`Connectivity check passed: ${VERIFY_URL} listed ${n} tools with your key.`)
    } catch { err(`Connectivity check failed: ${VERIFY_URL} did not answer.`); return 1 }
  }
  out('Done. Restart your MCP client to load the server.')
  return 0
}
