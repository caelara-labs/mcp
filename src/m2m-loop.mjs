#!/usr/bin/env node
// M2M agent loop: a reference starter for machine-to-machine calls on the Open Edge Network. Powered by Caelara Labs.
//   node agent-loop.mjs [host] [--dry-run] [--save <file>] [--intent "<what the step should do>"]
// One pass: discover the network, get a key, negotiate a route, screen the planned action with Caelara Shield, act only if
// allowed, then verify the receipt with the network and offline (Ed25519 against /.well-known/jwks.json).
// Zero dependencies: Node 18.4 or newer (global fetch and WebCrypto). The key is kept in memory and never printed.
import { chmodSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const DEFAULT_DISCOVERY = 'https://edge.caelaralabs.com/.well-known/open-edge.json'
export const DEFAULT_GATEWAY = 'https://api.caelaralabs.com'
export const KEY_HEADER = 'X-Caelara-Key'
export const REFUEL_HEADERS = ['X-Caelara-Trial-Remaining', 'X-Caelara-Refuel-Url']
export const HEURISTIC = 'Heuristic screening — will miss attacks'
export const ATTRIBUTION = { spinoff: 'edge', placement: 'm2m-starter' }
const DEFAULT_INTENT = 'commit an audit record of this agent step'
const UA = 'CaelaraLabs-Engine/1.0'
const KEY_RE = /^ck_[A-Za-z0-9_]{8,200}$/
const NETWORK_NAMES = { 'eip155:8453': 'Base', 'eip155:84532': 'Base Sepolia', 'eip155:42161': 'Arbitrum', 'eip155:10': 'Optimism', 'eip155:137': 'Polygon', 'eip155:1': 'Ethereum' }

export const QUICKSTART = `Caelara Labs M2M quickstart (Open Edge Network). Powered by Caelara Labs.

  Try the loop with no network:  npx -y @caelaralabs/mcp m2m --dry-run
  Run it live:                   npx -y @caelaralabs/mcp m2m --live [host]

  Discovery   ${DEFAULT_DISCOVERY}
  Key header  ${KEY_HEADER}: <your key>  (CAELARA_KEY; without one, a free trial key (3 free live calls) is minted in one request)
  Refuel      ${REFUEL_HEADERS[0]} and ${REFUEL_HEADERS[1]} arrive on answers when a trial runs low;
              the URL opens one-time prepaid packs
  No key      payable routes answer with x402 terms: pay per call in USDC on Base
  Loop        discover -> key -> POST /v1/route/negotiate -> POST /v1/shield/inspect -> act
              -> POST /v1/execution/verify, plus offline Ed25519 against /.well-known/jwks.json

${HEURISTIC}. Pay as you go: nothing recurring.
`

const USAGE = `usage: node agent-loop.mjs [host] [--dry-run] [--save <file>] [--intent "<text>"]
  host         network host or discovery URL (default ${DEFAULT_DISCOVERY})
  --dry-run    no network: fixture answers (add --fixture=block or --fixture=402 to see a stop)
  --save FILE  write a newly minted trial key to FILE (mode 0600; refuses to overwrite)
  --intent T   what the step should do (default "${DEFAULT_INTENT}")
  CAELARA_KEY  use this key instead of minting a trial key

`

export function parseArgs(argv) {
  const o = { host: null, dryRun: false, fixture: 'ok', save: null, intent: DEFAULT_INTENT, help: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined]
    const value = () => (inline !== undefined ? inline : argv[++i])
    if (flag === '--help' || flag === '-h') o.help = true
    else if (flag === '--dry-run') o.dryRun = true
    else if (flag === '--fixture') o.fixture = value()
    else if (flag === '--save') o.save = value()
    else if (flag === '--intent') o.intent = value()
    else if (!a.startsWith('-') && !o.host) o.host = a
    else return { error: `unknown option ${a}` }
  }
  if (o.save !== null && !o.save) return { error: '--save needs a file name' }
  if (typeof o.intent !== 'string' || !o.intent.trim() || o.intent.length > 300) return { error: '--intent is 1 to 300 characters' }
  if (!['ok', 'block', '402'].includes(o.fixture)) return { error: '--fixture is ok, block or 402' }
  return o
}

export function discoveryUrl(host) {
  if (!host) return DEFAULT_DISCOVERY
  const u = new URL(/^https?:\/\//.test(host) ? host : `https://${host}`)
  if (u.pathname === '/' || u.pathname === '') u.pathname = '/.well-known/open-edge.json'
  return u.toString()
}

// ---------------------------------------------------------------- crypto helpers (WebCrypto only)
// Node 18 has WebCrypto only as node:crypto.webcrypto; browsers, Workers and Node 20+ have the global.
const crypto = globalThis.crypto ?? (await import('node:crypto')).webcrypto
const enc = new TextEncoder()
export const canonicalJson = (v) => (v === null || typeof v !== 'object' ? JSON.stringify(v) : Array.isArray(v) ? `[${v.map(canonicalJson).join(',')}]` : `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`)
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
export const sha256Hex = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)))
const b64urlBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0))
const b64urlJson = (s) => JSON.parse(new TextDecoder().decode(b64urlBytes(s)))
const leadingZeroBits = (h) => { let n = 0; for (const ch of h) { const v = parseInt(ch, 16); if (v === 0) { n += 4; continue } return n + Math.clz32(v) - 28 } return n }

// Offline check of a compact JWS (header {alg: EdDSA, kid}) against a JWKS: no network call.
export async function verifyJws(token, jwks) {
  try {
    const [h, p, s] = String(token).split('.')
    const head = b64urlJson(h)
    const jwk = (jwks?.keys ?? []).find((k) => k.kid === head.kid && k.kty === 'OKP' && k.crv === 'Ed25519')
    if (head.alg !== 'EdDSA' || !jwk) return { valid: false, kid: head.kid ?? null, reason: 'no matching key' }
    const key = await crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, { name: 'Ed25519' }, false, ['verify'])
    const valid = await crypto.subtle.verify({ name: 'Ed25519' }, key, b64urlBytes(s), enc.encode(`${h}.${p}`))
    return { valid, kid: head.kid, claims: valid ? b64urlJson(p) : null }
  } catch {
    return { valid: false, kid: null, reason: 'not a compact JWS' }
  }
}

// x402 terms in a payment-required answer, summarised without any address: network, asset symbol and price.
export function x402Summary(body, headers) {
  let terms = body && Array.isArray(body.accepts) ? body : null
  const raw = headers?.get?.('payment-required')
  if (!terms && raw) { try { terms = JSON.parse(atob(raw)) } catch { terms = null } }
  const a = terms?.accepts?.[0] ?? {}
  const network = NETWORK_NAMES[a.network] ?? (typeof a.network === 'string' && /^[a-z0-9]+:[A-Za-z0-9]{1,12}$/.test(a.network) ? a.network : 'see terms')
  const name = typeof a.extra?.name === 'string' && /^[A-Za-z ]{2,16}$/.test(a.extra.name) ? a.extra.name : null
  const symbol = !name || /^usd ?coin$/i.test(name) ? 'USDC' : name
  const usd = headers?.get?.('x-edge-pay-per-call-usd')
  const price = /^\d+$/.test(String(a.amount ?? '')) ? String(Number(a.amount) / 1e6) : usd && /^[0-9.]+$/.test(usd) ? usd : '?'
  return { network, symbol, price }
}

// ---------------------------------------------------------------- the loop
class Stop extends Error { constructor(code, msg) { super(msg); this.code = code } }

export async function run({ argv = [], env = process.env, fetch: doFetch, out = (s) => process.stdout.write(s + '\n'), now = () => Date.now(), fixture: given } = {}) {
  const o = parseArgs(argv)
  if (o.error) { out(`${o.error}\n${USAGE}`); return 2 }
  if (o.help) { out(USAGE + QUICKSTART); return 0 }
  const fixture = o.dryRun ? given ?? (await createFixture({ scenario: o.fixture })) : null
  const net = fixture ? fixture.fetch : doFetch ?? globalThis.fetch
  const t0 = now()
  const log = (step, msg) => out(`${step.padEnd(10)}${msg}`)
  let key = typeof env.CAELARA_KEY === 'string' && env.CAELARA_KEY.trim() ? env.CAELARA_KEY.trim() : null
  // Anything printed passes through here, so a key value can never reach the log even inside an echoed message.
  const clean = (s) => { let t = String(s ?? ''); if (key) t = t.split(key).join('<key>'); return t.slice(0, 200) }

  async function call(method, url, body, extra = {}) {
    const headers = { 'User-Agent': UA, Accept: 'application/json', ...extra }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    if (key) headers[KEY_HEADER] = key
    let r
    try { r = await net(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20_000) }) } catch { throw new Stop(1, `${new URL(url).host} did not answer`) }
    const left = r.headers.get(REFUEL_HEADERS[0]), refuel = r.headers.get(REFUEL_HEADERS[1])
    if (refuel) log('refuel', `${left ?? '?'} trial calls left; top up: ${clean(refuel)}`)
    const data = await r.json().catch(() => null)
    if (r.status === 402) {
      const t = x402Summary(data, r.headers)
      throw new Stop(4, `payment required: ${t.price} ${t.symbol} per call on ${t.network} (x402), or retry with a key in ${KEY_HEADER}`)
    }
    return { status: r.status, headers: r.headers, data }
  }

  try {
    if (fixture) log('mode', 'dry run: fixture answers, no network')
    // 1. Discover
    const disc = discoveryUrl(o.host)
    const id = await call('GET', disc)
    if (id.status !== 200 || !id.data || typeof id.data !== 'object') throw new Stop(1, `no discovery document at ${disc} (HTTP ${id.status})`)
    const d = id.data, links = d.discovery ?? {}, onboard = d['x-onboarding'] ?? {}, pricing = d['x-pricing'] ?? {}
    const trial = onboard.trial_key ?? onboard.self_provision ?? null
    const gateway = (() => { try { return new URL(trial?.url).origin } catch { return DEFAULT_GATEWAY } })()
    const x402Link = links.x402 ?? (pricing.inline_payment?.protocol === 'x402' ? `${gateway}/.well-known/x402.json` : null)
    log('discover', `${d.name ?? 'network'} by ${d.operator?.name ?? 'unknown operator'}; gateway ${gateway}`)
    log('', `mcp ${links.mcp ?? '-'} | openapi ${links.openapi ?? '-'} | x402 ${x402Link ?? '-'}`)
    const pc = pricing.per_call ?? {}
    log('', `pricing: ${pc.atomic ?? '?'} / ${pc.composite ?? '?'} ${pricing.currency ?? 'USD'} per atomic / composite call, ${pc.charged ?? 'charged on success'}`)

    // 2. Key: CAELARA_KEY, otherwise one free trial key minted in one request (kept in memory only)
    if (key) log('key', `using CAELARA_KEY (sent as ${KEY_HEADER}, never printed)`)
    else if (!trial?.url) log('key', 'no trial endpoint advertised; continuing with no key (free allowance, then x402)')
    else {
      const u = new URL(trial.url)
      u.searchParams.set('spinoff', ATTRIBUTION.spinoff); u.searchParams.set('placement', ATTRIBUTION.placement)
      const body = { source: 'oedtp', ...ATTRIBUTION }
      let m = await call('POST', u.toString(), body)
      if (m.status === 428 && typeof m.data?.challenge === 'string' && Number.isInteger(m.data?.bits) && m.data.bits <= 24) {
        log('key', `proof of work requested (${m.data.bits} bits); solving locally`)
        const challenge = m.data.challenge
        let nonce = 0
        while (nonce < 2 ** 26 && leadingZeroBits(await sha256Hex(`${challenge}.${nonce}`)) < m.data.bits) nonce++
        m = await call('POST', u.toString(), body, { 'X-Caelara-Challenge': challenge, 'X-Caelara-Proof': String(nonce) })
      }
      if ((m.status === 201 || m.status === 200) && typeof m.data?.key === 'string' && KEY_RE.test(m.data.key)) {
        key = m.data.key
        log('key', `trial key minted (${m.data.calls_remaining ?? '?'} calls, until ${String(m.data.expires_at ?? '?').slice(0, 10)}); held in memory, sent as ${KEY_HEADER}`)
        if (o.save) {
          writeFileSync(o.save, key + '\n', { mode: 0o600, flag: 'wx' })
          try { chmodSync(o.save, 0o600) } catch { /* not enforced on this file system */ }
          log('key', `saved to ${resolve(o.save)} (mode 0600)`)
        }
      } else log('key', `no trial key (HTTP ${m.status}: ${clean(m.data?.message ?? m.data?.error ?? 'unavailable')}); continuing with no key`)
    }
    if (o.save && key && key === env.CAELARA_KEY?.trim()) log('key', '--save skipped: the key came from CAELARA_KEY')

    // 3. Negotiate a route for a small intent
    const neg = await call('POST', `${gateway}/v1/route/negotiate`, { intent: o.intent, max_egu: 5 })
    if (neg.status !== 200) throw new Stop(1, `negotiate answered HTTP ${neg.status}: ${clean(neg.data?.message ?? neg.data?.error)}`)
    const sel = neg.data?.selected
    const pick = (neg.data?.native ?? []).find((n) => n.route === sel?.route)
    if (!sel) throw new Stop(1, `no route matches "${o.intent}"; free options: ${neg.data?.free_first?.route ?? 'POST /v1/discover/stack'}`)
    log('negotiate', `"${o.intent}" -> ${sel.route ?? sel.connector} (${pick ? `${pick.egu} EGU, 7-day success ${pick.reputation?.score ?? '?'}` : sel.kind})`)

    // 4. Screen the planned action with Caelara Shield before acting
    const task = { intent: o.intent, route: sel.route ?? null, text: `Agent step: ${o.intent}.`, at: new Date(now()).toISOString().slice(0, 10) }
    const payload = await sha256Hex(canonicalJson(task))
    const sh = await call('POST', `${gateway}/v1/shield/inspect`, { text: task.text })
    if (sh.status !== 200 || !sh.data?.verdict) throw new Stop(1, `Shield did not answer a verdict (HTTP ${sh.status}); not acting`)
    const codes = (sh.data.reasons ?? []).map((r) => r.code).join(', ')
    log('shield', `verdict ${sh.data.verdict}${codes ? ` (${codes})` : ''}. ${HEURISTIC}.`)
    if (sh.data.verdict === 'block') throw new Stop(3, 'Shield verdict is block: the step was not run')

    // 5. Act: run the negotiated step, only for a route this starter knows how to call
    const runners = {
      'POST /v1/provenance/commit': () => ({ path: '/v1/provenance/commit', body: { payload_sha256: payload } }),
      'POST /v1/guard/eval': () => ({ path: '/v1/guard/eval', body: { action_type: 'agent.step', payload_sha256: payload } }),
    }
    const runner = runners[sel.route]
    if (!runner) throw new Stop(1, `no runner for ${sel.route ?? sel.connector} in this starter; add one to "runners"`)
    const step = runner()
    const act = await call('POST', gateway + step.path, step.body)
    if (act.status !== 200) throw new Stop(1, `${sel.route} answered HTTP ${act.status}: ${clean(act.data?.message ?? act.data?.error)}`)
    const receipt = act.headers.get('x-caelara-receipt') || act.data?.signed_receipt || act.data?.receipt || act.data?.signed_pass?.token || act.data?.token || null
    log('act', `${sel.route} served${act.data?.receipt_hash ? `, receipt ${String(act.data.receipt_hash).slice(0, 16)}...` : ''}`)
    if (!receipt) throw new Stop(1, 'the answer carried no signed receipt to verify')

    // 6. Verify: with the network, then offline against the published key set
    const v = await call('POST', `${gateway}/v1/execution/verify`, { receipt })
    log('verify', `network: ${v.data?.valid === true ? 'valid' : 'NOT valid'} (${v.data?.passport?.kind ?? '?'}, ${v.data?.passport?.receipt_kind ?? v.data?.claims?.kind ?? '?'})`)
    const jw = await call('GET', `${gateway}/.well-known/jwks.json`)
    const off = await verifyJws(receipt, jw.data)
    const bound = off.claims && (off.claims.payload_sha256 === payload || off.claims.sub === payload)
    log('verify', `offline Ed25519: ${off.valid ? 'valid' : 'NOT valid'} (kid ${off.kid ?? '?'})${off.valid ? `; ${bound ? 'commits to this exact step' : 'subject differs from this step'}` : ''}`)
    if (sh.data.receipt) { const s = await verifyJws(sh.data.receipt, jw.data); log('verify', `Shield receipt offline: ${s.valid ? 'valid' : 'NOT valid'}`) }
    if (v.data?.valid !== true || !off.valid) throw new Stop(1, 'receipt did not verify')
    log('done', `${((now() - t0) / 1000).toFixed(1)} s end to end. Powered by Caelara Labs.`)
    return 0
  } catch (e) {
    if (e instanceof Stop) { log('stop', clean(e.message)); return e.code }
    if (e?.code === 'EEXIST') { log('stop', `--save: ${o.save} already exists; choose a new file`); return 1 }
    log('stop', clean(e instanceof Error ? e.message : String(e)))
    return 1
  } finally {
    if (fixture) fixture.done()
  }
}

// ---------------------------------------------------------------- dry-run fixture: local answers in the live shapes
export const FIXTURE_KEY = 'ck_trial_' + 'fixture0dryrun0key0never0printed'
export async function createFixture({ scenario = 'ok' } = {}) {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])
  const pub = await crypto.subtle.exportKey('jwk', pair.publicKey)
  const kid = 'oen-fixture'
  const jwks = { keys: [{ kty: 'OKP', crv: 'Ed25519', x: pub.x, kid, use: 'sig', alg: 'EdDSA' }] }
  const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const jws = async (claims) => {
    const h = b64u(enc.encode(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid }))), p = b64u(enc.encode(JSON.stringify(claims)))
    return `${h}.${p}.${b64u(new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, enc.encode(`${h}.${p}`))))}`
  }
  const requests = []
  const iss = 'https://open-edge-network.pages.dev'
  const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
  const refuel = { 'X-Caelara-Trial-Remaining': '9', 'X-Caelara-Refuel-Url': `https://caelaralabs.com/pass/?src=edge&source=m2m-starter&key_hint=${FIXTURE_KEY.slice(0, 12)}` }
  async function fixtureFetch(url, init = {}) {
    const u = new URL(url), method = init.method ?? 'GET'
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]))
    const body = init.body ? JSON.parse(init.body) : null
    requests.push({ method, url: u.toString(), headers, body })
    const route = `${method} ${u.pathname}`
    if (route === 'GET /.well-known/open-edge.json') return json(200, {
      protocol_version: '0.1.0', name: 'Open Edge Network', operator: { name: 'Caelara Labs', url: 'https://caelaralabs.com' },
      discovery: { openapi: `${iss}/openapi.json`, mcp: `${iss}/mcp`, llms_txt: `${iss}/llms.txt` },
      'x-pricing': { currency: 'USD', per_call: { atomic: '0.005', composite: '0.025', charged: 'only on a settled HTTP 200' }, inline_payment: { protocol: 'x402', status: 402, asset: 'USDC', networks: ['eip155:8453'] } },
      'x-onboarding': { account_required: false, trial_key: { method: 'POST', url: `${DEFAULT_GATEWAY}/v1/keys/trial-key`, body: null, calls: 50, expires_days: 7, header: KEY_HEADER } },
    })
    if (route === 'POST /v1/keys/trial-key') return json(201, { key: FIXTURE_KEY, tier: 'trial', spinoff: u.searchParams.get('spinoff') ?? body?.spinoff, placement: u.searchParams.get('placement') ?? body?.placement, calls_total: 50, calls_remaining: 50, expires_at: '2099-01-07T00:00:00.000Z', header: KEY_HEADER }, { 'cache-control': 'no-store' })
    const keyed = headers['x-caelara-key'] === FIXTURE_KEY ? refuel : {}
    if (route === 'POST /v1/route/negotiate') return json(200, {
      intent: body?.intent, max_egu: body?.max_egu ?? 5, free_first: { route: 'POST /v1/discover/stack' },
      native: [{ route: 'POST /v1/provenance/commit', egu: 1, usdc_per_call_no_key: '0.005', reputation: { score: 0.99, calls: 412 } }],
      caller_byok: [], selected: { kind: 'native', route: 'POST /v1/provenance/commit' },
    }, keyed)
    if (route === 'POST /v1/shield/inspect') {
      const verdict = scenario === 'block' ? 'block' : 'allow'
      const reasons = scenario === 'block' ? [{ code: 'injection_override', weight: 10, detail: 'Instruction override pattern.' }] : []
      const sub = await sha256Hex(canonicalJson({ url: null, text: body?.text ?? null, file_sha256: null }))
      const receipt = await jws({ iss, sub, kind: 'shield_inspection', verdict, reasons: reasons.map((r) => r.code), iat: 1, jti: 'fixture-shield' })
      return json(200, { verdict, risk_score: verdict === 'block' ? 90 : 0, reasons, input_sha256: sub, receipt, receipt_hash: await sha256Hex(receipt), jwks_uri: `${iss}/.well-known/jwks.json` }, { ...keyed, 'X-Caelara-Receipt': receipt })
    }
    if (route === 'POST /v1/provenance/commit') {
      if (scenario === '402') {
        const placeholder = '0x' + 'ab'.repeat(20) // stands in for the live pay-to and asset fields, which are never printed
        const required = { x402Version: 2, error: 'Payment required', accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '5000', asset: placeholder, payTo: placeholder, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] }
        return json(402, required, { ...refuel, 'PAYMENT-REQUIRED': btoa(JSON.stringify(required)), 'X-Edge-Pay-Per-Call-Usd': '0.005' })
      }
      const record = { v: 1, kind: 'provenance', payload_sha256: body?.payload_sha256, prev_hash: null, committer: null, committed_at: '2099-01-01T00:00:00.000Z' }
      const hash = await sha256Hex(canonicalJson(record))
      const token = await jws({ iss, sub: hash, kind: 'provenance', payload_sha256: body?.payload_sha256, prev_hash: null, iat: 1, jti: 'fixture-provenance' })
      return json(200, { receipt_hash: hash, record, signed_receipt: token, jwks_uri: `${iss}/.well-known/jwks.json` }, { ...keyed, 'X-Caelara-Receipt': token, 'X-Edge-Pass': hash })
    }
    if (route === 'POST /v1/execution/verify') {
      const r = await verifyJws(body?.receipt, jwks)
      return json(200, { valid: r.valid, checks: { signature: r.valid }, passport: { schema: 'caelara-execution-passport/1', kind: 'single_call', receipt_kind: r.claims?.kind ?? null }, claims: r.claims })
    }
    if (route === 'GET /.well-known/jwks.json') return json(200, jwks)
    return json(404, { error: 'not_found' })
  }
  return { fetch: fixtureFetch, requests, done: () => undefined }
}

const self = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : ''
if (import.meta.url === self) run({ argv: process.argv.slice(2) }).then((code) => { process.exitCode = code })
