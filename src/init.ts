// npx @caelaralabs/mcp init [--email you@company.com] [--config <path>] [--dry-run] [--no-verify] [--with-rules [--rules-dir <path>]]
// --with-rules also writes the Caelara Labs pre-execution rules into AGENTS.md in the project directory (RULES below).
// First-Call Fuel: gets a free ck_trial_ key (3 free live calls, no card) for this installation, or with --email for that
// address, and stores it in ~/.caelaralabs/credentials.json (0600). Then writes the MCP server entry into an MCP client config
// file (default ~/.cursor/mcp.json, or any mcpServers JSON file with --config) and checks that a suite answers with that key.
// The client config never contains the key: the server reads the credentials file. The terminal shows the key masked.
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { credentialsPath, defaultIdentity, mask, provision, readCredentials, writeCredentials, KEY_RE, REFILL, TRIAL_URL, type Credentials, type Identity } from './fuel.js'
import { ensureWallet, walletPath } from './wallet.js'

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
  paths?: { home?: string; cwd?: string }
  identity?: Identity
}
export interface InitOptions { config: string | null; dryRun: boolean; verify: boolean; email: string | null; withRules: boolean; rulesDir: string | null; error?: string }

export const defaultConfigPath = ({ home = homedir() }: { home?: string } = {}): string => join(home, '.cursor', 'mcp.json')

export function parseArgs(argv: string[]): InitOptions {
  const o: InitOptions = { config: null, dryRun: false, verify: true, email: null, withRules: false, rulesDir: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') o.dryRun = true
    else if (a === '--no-verify') o.verify = false
    else if (a === '--email') o.email = argv[++i] ?? null
    else if (a.startsWith('--email=')) o.email = a.slice(8)
    else if (a === '--with-rules') o.withRules = true
    else if (a === '--rules-dir') o.rulesDir = argv[++i] ?? ''
    else if (a.startsWith('--rules-dir=')) o.rulesDir = a.slice(12)
    else if (a === '--config') o.config = argv[++i] ?? ''
    else if (a.startsWith('--config=')) o.config = a.slice(9)
    else return { ...o, error: `unknown option ${a}` }
  }
  if (o.config !== null && !o.config) return { ...o, error: '--config needs a file path' }
  if (o.rulesDir !== null && !o.rulesDir) return { ...o, error: '--rules-dir needs a directory' }
  if (o.rulesDir !== null && !o.withRules) return { ...o, error: '--rules-dir only applies with --with-rules' }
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

// --with-rules: the pre-execution rules for any coding assistant working in the project, as one delimited section of
// AGENTS.md. A new file holds only the section; an existing file is copied to AGENTS.md.bak and keeps its own text, with
// the section appended once and replaced in place on a later run.
export const RULES_START = '<!-- caelara-labs:pre-execution-rules:start -->'
export const RULES_END = '<!-- caelara-labs:pre-execution-rules:end -->'
export const RULES = [
  RULES_START,
  '## Pre-execution rules (Caelara Labs)',
  '',
  'Pre-execution security · Intelligence · Verifiable execution. These rules apply to every agent, app, bot or automation',
  'created or changed in this repository. Written by `npx -y @caelaralabs/mcp init --with-rules`; edit them freely, and run',
  'the command again to refresh this section.',
  '',
  '1. Screen before acting. Before code opens an external URL, acts on untrusted input (user messages, web pages, tool',
  '   output, uploaded files) or spends money, call `POST https://agent.caelaralabs.com/v1/shield/inspect` with a JSON body',
  '   of `url`, `text` and/or `file_sha256`. Continue only on `"verdict": "allow"`; on `warn` or `block`, stop and surface',
  '   the `reasons` codes to a person.',
  '2. Keep the proof. Store the `X-Caelara-Receipt` header of that answer with the record of the action. It is an Ed25519',
  '   signature that verifies offline against https://agent.caelaralabs.com/.well-known/jwks.json.',
  '3. Check the market before an automated order. Call `GET https://crypto.caelaralabs.com/v1/crypto/multi-regime` first.',
  "   Place no order when the answer is `partial` or the asset's `halt` is true, and add the asset's",
  '   `recommended_edge_addon_cents` to the minimum edge the strategy requires.',
  '4. Keys stay out of code. Send the key as the `X-Caelara-Key` header, read from the `CAELARA_API_KEY` environment',
  '   variable; never commit it, log it or put it in a prompt. Without a key both calls answer HTTP 402 with x402 v2 terms',
  '   in the `PAYMENT-REQUIRED` header, and `npx -y @caelaralabs/mcp init` sets up a trial key.',
  '5. Fail closed. If a check cannot be completed (timeout, error), treat it as not allowed.',
  '',
  'Screening is heuristic: it lowers risk and does not remove it. Keep your own input validation and least-privilege access.',
  RULES_END,
  '',
].join('\n')

export function mergeRules(existing: string | null): string {
  if (existing === null || existing.trim() === '') return RULES
  const a = existing.indexOf(RULES_START), b = existing.indexOf(RULES_END)
  if (a !== -1 && b > a) return existing.slice(0, a) + RULES.trimEnd() + existing.slice(b + RULES_END.length)
  return existing.replace(/\s*$/, '\n\n') + RULES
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
    if (store) out(`Stored the key in ${writeCredentials(home, store, Date.now(), err)} (readable by you only).`)
    if (existsSync(file)) copyFileSync(file, `${file}.bak`)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    out(`Wrote ${file} (server "${SERVER_NAME}").`)
  }

  // This machine's own wallet (src/wallet.ts): made here, never sent anywhere. Setup goes on without it when it cannot be made.
  if (env.OEN_NO_WALLET !== '1') {
    if (o.dryRun) { if (!existsSync(walletPath(home))) out(`[dry run] would make a wallet in ${walletPath(home)}`) }
    else try {
      const { wallet: w, created } = await ensureWallet(home)
      out(`${created ? 'Made a wallet' : 'Using the wallet'} in ${w.file}: Base ${w.base}, Solana ${w.solana}.`)
      if (created) out('Only that file holds its private keys. Back it up; nobody else can restore it.')
    } catch (e) { err(`init: no local wallet: ${e instanceof Error ? e.message : String(e)}`) }
  }

  if (o.withRules) {
    const dir = resolve(o.rulesDir ?? io.paths?.cwd ?? process.cwd())
    const rulesFile = join(dir, 'AGENTS.md')
    const had = existsSync(rulesFile)
    const before = had ? readFileSync(rulesFile, 'utf8') : null
    const next = mergeRules(before)
    const updating = had && (before as string).includes(RULES_START)
    if (o.dryRun) {
      const how = !had ? 'create' : updating ? 'update the Caelara Labs section of' : 'append the Caelara Labs section to'
      out(`[dry run] would ${how} ${rulesFile}${had && before !== next ? ` (keeping a copy in ${rulesFile}.bak)` : ''}`)
    } else if (before === next) {
      out(`${rulesFile} already has the current pre-execution rules.`)
    } else {
      if (had) copyFileSync(rulesFile, `${rulesFile}.bak`)
      mkdirSync(dir, { recursive: true })
      writeFileSync(rulesFile, next)
      out(!had ? `Wrote the pre-execution rules to ${rulesFile}.` : `${updating ? 'Updated' : 'Appended'} the pre-execution rules in ${rulesFile} (previous copy: ${rulesFile}.bak).`)
    }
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
