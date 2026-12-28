#!/usr/bin/env node
// Find a local model server and write a model fallback configuration for withModelQuotaFallback.
//
//   node scripts/setup-local-fallback.mjs --out ./model-fallbacks.json
//   node scripts/setup-local-fallback.mjs --check
//   node scripts/setup-local-fallback.mjs --out ./model-fallbacks.json --url http://127.0.0.1:11434/v1 --model llama3.2
//   node scripts/setup-local-fallback.mjs --out ./model-fallbacks.json \
//     --free-tier-url https://free.provider.example/v1 --free-tier-key-env FREE_MODEL_KEY --free-tier-model small-model
//
// - Probes only loopback addresses (chat-completions-compatible GET <base>/models). Nothing leaves this machine.
// - Writes only to the file you name with --out, never over an existing file unless you pass --force, and never to an
//   environment file (.env*, .dev.vars).
// - Never stores or reads a key. A free-tier entry records only the name of the environment variable that holds it.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

/** Well-known local chat-completions-compatible servers on their default ports. */
export const DEFAULT_CANDIDATES = [
  { name: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
  { name: 'lm-studio', baseUrl: 'http://127.0.0.1:1234/v1' },
  { name: 'llama-cpp', baseUrl: 'http://127.0.0.1:8080/v1' },
  { name: 'vllm', baseUrl: 'http://127.0.0.1:8000/v1' },
]

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const USAGE = `Usage: setup-local-fallback --out <file> [options]
       setup-local-fallback --check

  --out <file>              where to write the fallback configuration (required unless --check)
  --check                   only probe for local model servers; write nothing
  --url <base>              a local server base URL to use instead of probing (loopback only)
  --model <name>            model to use on the local server (default: the first model it lists)
  --name <label>            label for the local entry (default: the detected server name)
  --free-tier-url <base>    an official free tier you have signed up for (https only)
  --free-tier-key-env <VAR> environment variable that holds your free-tier key (the key itself is never written)
  --free-tier-model <name>  model name on the free tier
  --free-tier-name <label>  label for the free-tier entry (default: free-tier)
  --free-tier-key-header <h> header for the key (default Authorization, sent as Bearer)
  --timeout <ms>            probe timeout per server (default 1500)
  --force                   overwrite an existing --out file`

export function isLoopbackUrl(raw) {
  try {
    const u = new URL(raw)
    return (u.protocol === 'http:' || u.protocol === 'https:') && LOOPBACK.has(u.hostname) && !u.username && !u.password
  } catch {
    return false
  }
}

export function parseArgs(argv) {
  const out = { force: false, check: false }
  const takes = new Set(['--out', '--url', '--model', '--name', '--free-tier-url', '--free-tier-key-env', '--free-tier-model', '--free-tier-name', '--free-tier-key-header', '--timeout'])
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--force') out.force = true
    else if (a === '--check') out.check = true
    else if (a === '--help' || a === '-h') out.help = true
    else if (takes.has(a)) {
      const v = argv[++i]
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`)
      out[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = v
    } else throw new Error(`unknown option ${a}`)
  }
  return out
}

/** Probe one chat-completions-compatible base URL. Returns { ok, models } and never throws. Loopback only. */
export async function probeServer(baseUrl, { fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  if (!isLoopbackUrl(baseUrl)) return { ok: false, models: [], error: 'not a loopback address' }
  try {
    const res = await fetchImpl(baseUrl.replace(/\/+$/, '') + '/models', { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return { ok: false, models: [], error: `HTTP ${res.status}` }
    const body = await res.json().catch(() => null)
    const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : []
    const models = list.map((m) => (typeof m === 'string' ? m : m?.id ?? m?.name)).filter((m) => typeof m === 'string' && m)
    return { ok: true, models }
  } catch (e) {
    return { ok: false, models: [], error: e?.name === 'TimeoutError' ? 'timeout' : 'unreachable' }
  }
}

/** Probe every candidate; resolves to the candidates that answered, in order. */
export async function findLocalServers(candidates = DEFAULT_CANDIDATES, opts = {}) {
  const results = await Promise.all(candidates.map(async (c) => ({ ...c, ...(await probeServer(c.baseUrl, opts)) })))
  return results.filter((r) => r.ok)
}

/** Refuse environment and secrets files as a destination. */
export function checkOutPath(path) {
  const name = basename(path).toLowerCase()
  if (name.startsWith('.env') || name === '.dev.vars' || name.endsWith('.dev.vars')) throw new Error('refusing to write the fallback config into an environment file')
  return resolve(path)
}

export function buildConfig({ local = null, freeTier = null }) {
  const fallbacks = []
  if (local) fallbacks.push({ name: local.name, kind: 'local', baseUrl: local.baseUrl, ...(local.model ? { model: local.model } : {}) })
  if (freeTier) {
    fallbacks.push({
      name: freeTier.name ?? 'free-tier',
      kind: 'free-tier',
      baseUrl: freeTier.baseUrl,
      ...(freeTier.model ? { model: freeTier.model } : {}),
      apiKeyEnv: freeTier.apiKeyEnv,
      ...(freeTier.apiKeyHeader ? { apiKeyHeader: freeTier.apiKeyHeader } : {}),
    })
  }
  return { schema: 1, createdAt: new Date().toISOString(), fallbacks }
}

export function writeConfig(path, config, { force = false } = {}) {
  const target = checkOutPath(path)
  if (existsSync(target) && !force) throw new Error(`${target} already exists; pass --force to overwrite it`)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 })
  return target
}

/** CLI entry. Returns the exit code; log receives plain lines (never a key). */
export async function main(argv = process.argv.slice(2), { log = console.log, err = console.error, fetchImpl = fetch, candidates = DEFAULT_CANDIDATES } = {}) {
  let a
  try { a = parseArgs(argv) } catch (e) { err(`${e.message}\n${USAGE}`); return 2 }
  if (a.help) { log(USAGE); return 0 }
  if (!a.check && !a.out) { err(`--out is required: choose where the fallback configuration goes\n${USAGE}`); return 2 }
  const timeoutMs = a.timeout ? Number(a.timeout) : 1500
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) { err('--timeout must be a positive number of milliseconds'); return 2 }

  let freeTier = null
  if (a.freeTierUrl || a.freeTierKeyEnv || a.freeTierModel) {
    let u
    try { u = new URL(a.freeTierUrl ?? '') } catch { err('--free-tier-url must be a valid https URL'); return 2 }
    if (u.protocol !== 'https:' || u.username || u.password || u.search) { err('--free-tier-url must be https, without credentials or a query'); return 2 }
    if (!a.freeTierKeyEnv || !ENV_NAME.test(a.freeTierKeyEnv)) { err('--free-tier-key-env must name the environment variable that holds your key (the key itself is never written)'); return 2 }
    if (a.freeTierKeyHeader && !/^[A-Za-z0-9-]+$/.test(a.freeTierKeyHeader)) { err('--free-tier-key-header must be a header name'); return 2 }
    freeTier = { baseUrl: u.toString().replace(/\/+$/, ''), apiKeyEnv: a.freeTierKeyEnv, model: a.freeTierModel, name: a.freeTierName, apiKeyHeader: a.freeTierKeyHeader }
  }

  let servers
  if (a.url) {
    if (!isLoopbackUrl(a.url)) { err('--url must be a loopback address (127.0.0.1, localhost or [::1]); remote servers go in --free-tier-url'); return 2 }
    const p = await probeServer(a.url, { fetchImpl, timeoutMs })
    servers = p.ok ? [{ name: a.name ?? 'local', baseUrl: a.url.replace(/\/+$/, ''), models: p.models }] : []
    if (!p.ok) log(`No model server answered at ${a.url} (${p.error}).`)
  } else {
    servers = await findLocalServers(candidates, { fetchImpl, timeoutMs })
  }

  if (servers.length === 0) log(`No local model server found. Checked: ${(a.url ? [a.url] : candidates.map((c) => c.baseUrl)).join(', ')}`)
  for (const s of servers) log(`Found ${s.name} at ${s.baseUrl} (${s.models.length} model${s.models.length === 1 ? '' : 's'}${s.models.length ? ': ' + s.models.slice(0, 5).join(', ') : ''})`)
  if (a.check) return servers.length ? 0 : 1

  let local = null
  if (servers.length) {
    const s = servers[0]
    if (a.model && s.models.length && !s.models.includes(a.model)) log(`Note: ${s.name} does not list ${a.model}; it is written as given.`)
    local = { name: a.name ?? s.name, baseUrl: s.baseUrl, model: a.model ?? s.models[0] }
  }
  if (!local && !freeTier) { err('Nothing to write: start a local model server or pass --free-tier-url and --free-tier-key-env.'); return 1 }

  let target
  try { target = writeConfig(a.out, buildConfig({ local, freeTier }), { force: a.force }) } catch (e) { err(e.message); return 1 }
  log(`Wrote ${[local && `local (${local.name})`, freeTier && `free tier (key read from ${freeTier.apiKeyEnv} at call time)`].filter(Boolean).join(' and ')} to ${target}`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code })
}
