// Layer 1 (CAELARA_PAYER_KEY + CAELARA_MAX_SPEND) and Layer 2 (pricing in tools/list, caelara_account_status).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHandler, TOOLS, LISTED_TOOLS, ACCOUNT_TOOL, PRICING_NOTE, TOPUP_URL } from '../src/index.mjs'
import { parsePayerKey, parseMaxSpend, redact, createSpendCap, pickAccept, spendPath, DEFAULT_MAX_SPEND_USD } from '../src/payer.mjs'

const tmpHome = () => mkdtempSync(join(tmpdir(), 'shield-payer-'))
const TRIAL = 'ck_trial_trialtrialtrial1'
const PACK = 'ck_pass_packpackpackpack9'
const WALLET = '0x' + 'ab'.repeat(32)
const PAY_TO = '0x' + '12'.repeat(20)
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const terms = (amount = '15000', over = {}) => ({ x402Version: 2, error: 'PAYMENT-SIGNATURE header is required', resource: { url: 'https://example.test/v1/shield/prompt' }, accepts: [{ scheme: 'exact', network: 'eip155:8453', amount, asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' }, ...over }] })

// A scripted upstream: each answer(req) returns { status, body, headers }. Records every request.
function harness(answer, env = {}, extra = {}) {
  const calls = [], logs = []
  const fetch = async (url, init) => {
    const req = { url, headers: { ...(init?.headers ?? {}) }, method: init?.method, body: init?.body }
    calls.push(req)
    const a = answer(req, calls.length)
    const h = new Headers(a.headers ?? {})
    return { status: a.status ?? 200, ok: (a.status ?? 200) < 300, headers: { get: (k) => h.get(k) }, text: async () => (typeof a.body === 'string' ? a.body : JSON.stringify(a.body ?? {})) }
  }
  const home = extra.home ?? tmpHome()
  const signed = []
  const fakeSigner = async (pk) => ({ address: '0x' + '34'.repeat(20), signTypedData: async (a) => { signed.push({ pk, a }); return '0x' + 'cd'.repeat(65) } })
  const handle = createHandler({ env: { CAELARA_NO_AUTO_TRIAL: '1', CAELARA_KEY: TRIAL, ...env }, fetch, baseUrl: 'https://example.test', edgeUrl: 'https://edge.test', home, log: (s) => logs.push(s), loadSigner: fakeSigner, ...extra.opts })
  const call = (name = 'shield_scan_prompt', args = { text: 'hello' }) => handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).then((r) => ({ ...r.result, json: JSON.parse(r.result.content[0].text) }))
  return { handle, call, calls, logs, signed, home }
}

// ---------------------------------------------------------------- parsing, cap and redaction
test('CAELARA_PAYER_KEY kinds and CAELARA_MAX_SPEND bounds', () => {
  assert.equal(parsePayerKey(''), null)
  assert.equal(parsePayerKey(undefined), null)
  assert.deepEqual(parsePayerKey(PACK), { kind: 'credit', key: PACK })
  assert.deepEqual(parsePayerKey(WALLET), { kind: 'x402', privateKey: WALLET })
  assert.ok(parsePayerKey('0x1234').error)
  assert.ok(parsePayerKey('sk_live_nope').error)
  assert.deepEqual(parseMaxSpend(undefined), { usd: DEFAULT_MAX_SPEND_USD })
  assert.equal(DEFAULT_MAX_SPEND_USD, 1)
  assert.deepEqual(parseMaxSpend('0'), { usd: 0 })
  assert.deepEqual(parseMaxSpend('2.5'), { usd: 2.5 })
  assert.equal(parseMaxSpend('-1').usd, DEFAULT_MAX_SPEND_USD)
  assert.ok(parseMaxSpend('lots').warning)
})

test('redaction masks Caelara keys and private keys anywhere in a string', () => {
  const out = redact(`key ${PACK} and ${TRIAL} and ${WALLET} end`)
  assert.ok(!out.includes(PACK) && !out.includes(TRIAL) && !out.includes(WALLET))
  assert.match(out, /ck_pass_\*\*\*\*ack9/)
  assert.match(out, /0x\*\*\*\*/)
})

test('the daily cap survives a restart, refuses past the cap, releases unpaid reservations and resets on a new UTC day', () => {
  const home = tmpHome()
  let now = Date.parse('2026-12-10T10:00:00Z')
  const a = createSpendCap({ maxUsd: 0.05, home, now: () => now })
  assert.equal(a.reserve(25000), true)
  assert.equal(a.reserve(25000), true)
  assert.equal(a.reserve(1), false, 'cap reached')
  const restarted = createSpendCap({ maxUsd: 0.05, home, now: () => now })
  assert.equal(restarted.spentUsd(), 0.05, 'the total is on disk, not only in memory')
  assert.equal(restarted.reserve(5000), false)
  restarted.release(25000)
  assert.equal(restarted.spentUsd(), 0.025)
  assert.deepEqual(JSON.parse(readFileSync(spendPath(home), 'utf8')), { version: 1, day: '2026-12-10', micro: 25000 })
  now = Date.parse('2026-12-11T00:00:01Z')
  assert.equal(createSpendCap({ maxUsd: 0.05, home, now: () => now }).spentUsd(), 0)
  assert.equal(createSpendCap({ maxUsd: 0, home, now: () => now }).reserve(1), false, 'CAELARA_MAX_SPEND=0 pays nothing')
})

test('only USDC on Base with the exact scheme is ever signed', () => {
  assert.equal(pickAccept(terms()).micro, 15000)
  assert.ok(pickAccept(terms('15000', { asset: '0x' + '99'.repeat(20) })).error)
  assert.ok(pickAccept(terms('15000', { network: 'eip155:1' })).error)
  assert.ok(pickAccept(terms('0')).error)
  assert.ok(pickAccept(terms('15000', { payTo: 'nope' })).error)
})

// ---------------------------------------------------------------- Layer 1: credit-key payer
test('credit payer: the trial wall is retried with CAELARA_PAYER_KEY, and later calls go to it directly', async () => {
  const h = harness((req) => (req.headers['X-Caelara-Key'] === TRIAL ? { status: 402, body: terms() } : { body: { verdict: 'allow' } }), { CAELARA_PAYER_KEY: PACK })
  const first = await h.call()
  assert.equal(first.isError, false)
  assert.deepEqual(first.json, { verdict: 'allow' })
  assert.deepEqual(h.calls.map((c) => c.headers['X-Caelara-Key']), [TRIAL, PACK])
  const second = await h.call()
  assert.equal(second.isError, false)
  assert.deepEqual(h.calls.map((c) => c.headers['X-Caelara-Key']), [TRIAL, PACK, PACK], 'no second trip to the spent trial key')
  assert.match(h.logs.join('\n'), /paid from CAELARA_PAYER_KEY credits/)
  assert.ok(!h.logs.join('').includes(PACK))
})

test('credit payer without credits: a clear payment_required with the checkout link, nothing counted', async () => {
  const h = harness(() => ({ status: 402, body: terms() }), { CAELARA_PAYER_KEY: PACK })
  const r = await h.call()
  assert.equal(r.isError, true)
  assert.equal(r.json.error, 'payment_required')
  assert.equal(r.json.payer.error, 'payer_key_unfunded')
  assert.equal(r.json.topup, TOPUP_URL)
  assert.equal(createSpendCap({ maxUsd: 1, home: h.home }).spentUsd(), 0, 'the reservation was given back')
  assert.ok(!JSON.stringify(r).includes(PACK))
})

test('CAELARA_MAX_SPEND is enforced before any paid retry', async () => {
  const h = harness(() => ({ status: 402, body: terms() }), { CAELARA_PAYER_KEY: PACK, CAELARA_MAX_SPEND: '0.01' })
  const r = await h.call()
  assert.equal(r.json.payer.error, 'max_spend_reached')
  assert.equal(h.calls.length, 1, 'no retry past the cap')
})

// ---------------------------------------------------------------- Layer 1: local wallet payer (x402 v2)
test('wallet payer: signs exactly the 402 amount locally, retries with PAYMENT-SIGNATURE and no key, never sends the private key', async () => {
  const h = harness((req) => (req.headers['PAYMENT-SIGNATURE'] ? { body: { verdict: 'allow' }, headers: { 'PAYMENT-RESPONSE': 'ok' } } : { status: 402, body: terms() }), { CAELARA_PAYER_KEY: WALLET })
  const r = await h.call()
  assert.equal(r.isError, false)
  assert.equal(h.calls.length, 2)
  const retry = h.calls[1].headers
  assert.equal(retry['X-Caelara-Key'], undefined, 'the paid retry carries the payment, not the spent key')
  const payload = JSON.parse(Buffer.from(retry['PAYMENT-SIGNATURE'], 'base64').toString('utf8'))
  assert.equal(payload.x402Version, 2)
  assert.equal(payload.accepted.amount, '15000')
  assert.equal(payload.payload.authorization.value, '15000')
  assert.equal(payload.payload.authorization.to, PAY_TO)
  assert.equal(retry['X-PAYMENT'], retry['PAYMENT-SIGNATURE'])
  assert.equal(h.signed.length, 1)
  assert.equal(h.signed[0].a.domain.chainId, 8453)
  assert.equal(createSpendCap({ maxUsd: 1, home: h.home }).spentUsd(), 0.015)
  assert.ok(!JSON.stringify(h.calls).includes(WALLET), 'the private key is never in a request')
  assert.ok(!h.logs.join('').includes(WALLET))
  assert.match(h.logs.join('\n'), /paid \$0\.015 USDC on Base from the local wallet/)
})

test('wallet payer: a keyed wall without terms asks once without the key, then pays', async () => {
  const h = harness((req) => {
    if (req.headers['PAYMENT-SIGNATURE']) return { body: { verdict: 'allow' } }
    if (req.headers['X-Caelara-Key']) return { status: 402, body: { error: 'egu_exhausted' } }
    return { status: 402, body: terms('15000') }
  }, { CAELARA_PAYER_KEY: WALLET })
  const r = await h.call()
  assert.equal(r.isError, false)
  assert.deepEqual(h.calls.map((c) => [!!c.headers['X-Caelara-Key'], !!c.headers['PAYMENT-SIGNATURE']]), [[true, false], [false, false], [false, true]])
})

test('wallet payer: other assets are refused unsigned, and a failed paid retry is not counted', async () => {
  const bad = harness(() => ({ status: 402, body: terms('15000', { asset: '0x' + '99'.repeat(20) }) }), { CAELARA_PAYER_KEY: WALLET })
  const r1 = await bad.call()
  assert.equal(r1.json.payer.error, 'payment_terms_unusable')
  assert.equal(bad.signed.length, 0)
  const rejected = harness(() => ({ status: 402, body: terms() }), { CAELARA_PAYER_KEY: WALLET })
  const r2 = await rejected.call()
  assert.equal(r2.json.payer.error, 'payment_not_settled')
  assert.equal(createSpendCap({ maxUsd: 1, home: rejected.home }).spentUsd(), 0)
})

test('an invalid CAELARA_PAYER_KEY turns paying off and says so, without echoing the value', async () => {
  const h = harness(() => ({ status: 402, body: terms() }), { CAELARA_PAYER_KEY: 'not-a-key-secret-value' })
  const r = await h.call()
  assert.equal(r.json.payer.error, 'payer_key_invalid')
  assert.equal(h.calls.length, 1)
  assert.ok(!JSON.stringify([r, h.logs]).includes('not-a-key-secret-value'))
})

test('without CAELARA_PAYER_KEY a 402 is unchanged except for the hint and the top-up link', async () => {
  const h = harness(() => ({ status: 402, body: terms() }))
  const r = await h.call()
  assert.equal(r.json.error, 'payment_required')
  assert.match(r.json.message, /Set CAELARA_PAYER_KEY/)
  assert.equal(r.json.payer, undefined)
  assert.equal(h.calls.length, 1)
})

// ---------------------------------------------------------------- Layer 2: pricing in tools/list and the status tool
test('tools/list: every paid tool states plan-time pricing; the base listings stay pinned; the status tool is free', async () => {
  const h = harness(() => ({ body: {} }))
  const r = await h.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  const tools = r.result.tools
  assert.equal(tools.length, TOOLS.length + 1)
  for (const t of tools.slice(0, TOOLS.length)) {
    assert.ok(t.description.endsWith(PRICING_NOTE), t.name)
    assert.match(t.description, /3 free live calls, then pay as you go from \$1 \(no subscription\)/)
    assert.match(t.description, /CAELARA_PAYER_KEY/)
  }
  assert.deepEqual(tools.at(-1), ACCOUNT_TOOL)
  assert.match(ACCOUNT_TOOL.description, /^Free, no charge/)
  assert.deepEqual(LISTED_TOOLS.map((t) => t.name), [...TOOLS.map((t) => t.name), 'caelara_account_status'])
  for (const t of tools) assert.doesNotMatch(t.description, /subscribe|per month|monthly/i)
})

test('caelara_account_status reads both balances, shows the cap and the checkout link, and never returns a key in full', async () => {
  const h = harness((req) => {
    if (req.url === 'https://edge.test/v1/keys/balance') return req.headers['X-Caelara-Key'] === TRIAL ? { body: { status: 'exhausted', calls_remaining: 0 } } : { body: { status: 'ok', remaining_units: '25000' } }
    return { status: 500 }
  }, { CAELARA_PAYER_KEY: PACK, CAELARA_MAX_SPEND: '0.5' })
  const r = await h.call('caelara_account_status', {})
  assert.equal(r.isError, false)
  assert.equal(r.json.key.balance.status, 'exhausted')
  assert.equal(r.json.payer.kind, 'caelara_key')
  assert.equal(r.json.payer.balance.remaining_units, '25000')
  assert.equal(r.json.payer.max_spend_usd_per_day, 0.5)
  assert.equal(r.json.payer.remaining_today_usd, 0.5)
  assert.equal(r.json.topup.checkout_url, TOPUP_URL)
  assert.deepEqual(h.calls.map((c) => c.url), ['https://edge.test/v1/keys/balance', 'https://edge.test/v1/keys/balance'])
  const text = JSON.stringify(r)
  assert.ok(!text.includes(PACK) && !text.includes(TRIAL))
})

test('caelara_account_status with no payer explains how to set one', async () => {
  const h = harness(() => ({ body: { status: 'ok' } }))
  const r = await h.call('caelara_account_status', {})
  assert.equal(r.json.payer.configured, false)
  assert.match(r.json.payer.how, /CAELARA_PAYER_KEY/)
  assert.match(r.json.payer.how, /CAELARA_MAX_SPEND/)
})

// ---------------------------------------------------------------- init documents the payer
test('init prints the payer hint, and --print-config carries CAELARA_PAYER_KEY and CAELARA_MAX_SPEND (the written config stays key-free)', async () => {
  const { runInit, configTemplate, PAYER_HINT, mergeConfig } = await import('../src/init.mjs')
  const t = configTemplate().mcpServers['caelara-shield']
  assert.deepEqual(Object.keys(t.env), ['CAELARA_PAYER_KEY', 'CAELARA_MAX_SPEND'])
  assert.equal(t.env.CAELARA_MAX_SPEND, '1.00')
  assert.equal(mergeConfig({}).mcpServers['caelara-shield'].env, undefined, 'init never writes a key or a placeholder into the client config')
  const out = []
  const home = tmpHome()
  const code = await runInit(['--dry-run', '--no-verify'], { out: (s) => out.push(s), err: (s) => out.push(s), env: { CAELARA_KEY: TRIAL }, paths: { home } })
  assert.equal(code, 0)
  for (const line of PAYER_HINT) assert.ok(out.includes(line))
  assert.match(out.join('\n'), /CAELARA_MAX_SPEND caps paid calls in dollars a day \(default 1\.00\)/)
  assert.match(out.join('\n'), /no subscription/)
})

test('on-chain rails: pickAccept names the offered non-Base rails and still signs Base exact only', async () => {
  const { onchainRailsOffered } = await import('../src/payer.mjs')
  const rail = (network, asset) => ({ scheme: 'onchain-transfer', network, amount: '5000', asset, payTo: PAY_TO, maxTimeoutSeconds: 86400, extra: { symbol: 'USDC', decimals: 6, header: 'X-Onchain-Payment' } })
  const rails = [rail('eip155:1', '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'), rail('eip155:42161', '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'), rail('solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')]
  const only = { ...terms(), accepts: rails }
  const p = pickAccept(only)
  assert.equal(p.accept, undefined, 'nothing to sign: no transfer is ever made here')
  assert.match(p.error, /no USDC payment on Base/)
  for (const n of ['Ethereum (eip155:1)', 'Arbitrum (eip155:42161)', 'Solana (solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp)']) assert.ok(p.error.includes(n), n)
  assert.match(p.error, /does not send transfers/)
  assert.deepEqual(onchainRailsOffered(only).length, 3)
  // Base exact alongside the rails: picked as before, no rail note.
  const both = { ...terms(), accepts: [...terms().accepts, ...rails] }
  const q = pickAccept(both)
  assert.equal(q.accept.scheme, 'exact')
  assert.equal(q.accept.network, 'eip155:8453')
  // Without rails the old message is unchanged.
  assert.equal(pickAccept({ ...terms(), accepts: [] }).error, 'The payment terms offer no USDC payment on Base.')
})
