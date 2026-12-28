// Layer 1 (CAELARA_PAYER_KEY + CAELARA_MAX_SPEND, x402 v2) and Layer 2 (pricing in tools/list, caelara_account_status).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createProxy, PRICING_NOTE, ACCOUNT_TOOL } from '../dist/proxy.js'
import { createPayer, viemSigner, termsFrom } from '../dist/x402.js'
import { createSpendCap, parsePayerKey, parseMaxSpend, redact, TOPUP_URL } from '../dist/payer.js'

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const PAY_TO = '0x' + '2'.repeat(40)
const SPENT = 'ck_trial_spentspentspent'
const PACK = 'ck_pass_packpackpackpack9'
const EMPTY = 'ck_pass_emptyemptyempty1'
const WALLET = '0x' + '1'.repeat(64)
const V2 = { x402Version: 2, error: 'PAYMENT-SIGNATURE header is required', resource: { url: 'https://api.test/mcp/compute' }, accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '25000', asset: USDC, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }], extensions: { bazaar: { info: {} } } }
const home = () => mkdtempSync(join(tmpdir(), 'oem-payer-'))

// A v2 network: sandbox__eval needs a funded key or a payment. SPENT and EMPTY keys hit the wall (SPENT without terms).
function v2Network(log = []) {
  return async (url, init) => {
    const u = String(url)
    const headers = init.headers ?? {}
    if (u.endsWith('/v1/keys/balance')) {
      log.push({ balance: headers['X-Caelara-Key'] })
      return Response.json(headers['X-Caelara-Key'] === PACK ? { status: 'ok', remaining_units: '125000' } : { status: 'exhausted', calls_remaining: 0, echoed: headers['X-Caelara-Key'] })
    }
    const persona = u.split('/mcp/')[1]
    const body = JSON.parse(init.body)
    log.push({ persona, method: body.method, key: headers['X-Caelara-Key'], sig: headers['PAYMENT-SIGNATURE'], xp: headers['X-PAYMENT'] })
    if (body.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'sandbox__eval', description: 'Run code.', inputSchema: { type: 'object' } }] } })
    const key = headers['X-Caelara-Key']
    if (key === PACK || headers['PAYMENT-SIGNATURE']) return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{"ok":true}' }], isError: false } })
    const text = key === SPENT ? JSON.stringify({ error: 'egu_exhausted' }) : JSON.stringify(V2)
    return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }], isError: true, _meta: { paymentRequired: true, status: 402 } } })
  }
}
const parse = (r) => JSON.parse(r.content[0].text)

test('parsing and redaction match the Shield server', () => {
  assert.deepEqual(parsePayerKey(PACK), { kind: 'credit', key: PACK })
  assert.deepEqual(parsePayerKey(WALLET), { kind: 'x402', privateKey: WALLET })
  assert.ok(parsePayerKey('nope').error)
  assert.equal(parsePayerKey(''), null)
  assert.deepEqual(parseMaxSpend(undefined), { usd: 1 })
  assert.ok(!redact(`${PACK} ${WALLET}`).includes(PACK))
  assert.ok(!redact(`${PACK} ${WALLET}`).includes(WALLET))
})

test('v2 terms are chosen over v1 and signed as a v2 payload that recovers to the wallet', async () => {
  const { verifyTypedData } = await import('viem')
  const { privateKeyToAccount } = await import('viem/accounts')
  assert.equal(termsFrom(JSON.stringify({ accepts: [{ scheme: 'exact', network: 'base', maxAmountRequired: '1' }, V2.accepts[0]] })).network, 'eip155:8453')
  const log = []
  const cap = createSpendCap({ maxUsd: 0.1, home: home() })
  const payer = createPayer(await viemSigner(WALLET), { maxUsdPerCall: 0.05, maxUsdSession: 1, daily: cap })
  const p = createProxy({ fetch: v2Network(log), host: 'https://api.test', persona: 'compute', payer })
  const r = await p.callTool('sandbox__eval', {})
  assert.equal(r.isError, false)
  const paid = log.find((l) => l.sig)
  assert.equal(paid.key, undefined, 'the paid retry carries no key')
  assert.equal(paid.xp, paid.sig)
  const h = JSON.parse(Buffer.from(paid.sig, 'base64').toString())
  assert.equal(h.x402Version, 2)
  assert.deepEqual(h.resource, V2.resource)
  assert.deepEqual(h.extensions, V2.extensions)
  assert.equal(h.accepted.amount, '25000')
  const a = h.payload.authorization
  assert.deepEqual([a.from, a.to, a.value], [privateKeyToAccount(WALLET).address, PAY_TO, '25000'])
  const valid = await verifyTypedData({
    address: a.from,
    domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC },
    types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
    primaryType: 'TransferWithAuthorization',
    message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) },
    signature: h.payload.signature,
  })
  assert.equal(valid, true)
  assert.equal(cap.spentUsd(), 0.025)
  assert.ok(!JSON.stringify(log).includes(WALLET), 'the private key is never sent')
})

test('a spent key with a wallet payer: asks for terms without the key, pays, then goes straight to payment', async () => {
  const log = []
  const payer = createPayer(await viemSigner(WALLET), { maxUsdPerCall: 0.05, maxUsdSession: 1, daily: createSpendCap({ maxUsd: 1, home: home() }) })
  const p = createProxy({ fetch: v2Network(log), host: 'https://api.test', persona: 'compute', apiKey: SPENT, payer })
  assert.equal((await p.callTool('sandbox__eval', {})).isError, false)
  const calls = log.filter((l) => l.method === 'tools/call').map((l) => [l.key ?? null, !!l.sig])
  assert.deepEqual(calls, [[SPENT, false], [null, false], [null, true]])
  log.length = 0
  assert.equal((await p.callTool('sandbox__eval', {})).isError, false)
  assert.deepEqual(log.filter((l) => l.method === 'tools/call').map((l) => [l.key ?? null, !!l.sig]), [[null, false], [null, true]], 'the spent key is not sent again')
})

test('the daily cap stops the wallet before signing and is shared through the ledger file', async () => {
  const h = home()
  const first = createSpendCap({ maxUsd: 0.03, home: h })
  assert.equal(first.reserve(25000), true)
  const payer = createPayer(await viemSigner(WALLET), { maxUsdPerCall: 0.05, maxUsdSession: 1, daily: createSpendCap({ maxUsd: 0.03, home: h }) })
  const log = []
  const p = createProxy({ fetch: v2Network(log), host: 'https://api.test', persona: 'compute', payer })
  const r = await p.callTool('sandbox__eval', {})
  assert.equal(r.isError, true)
  assert.match(parse(r).message, /CAELARA_MAX_SPEND/)
  assert.equal(parse(r).topup, TOPUP_URL)
  assert.equal(log.filter((l) => l.sig).length, 0)
})

test('a paid retry that is refused is refunded to the caps', async () => {
  const cap = createSpendCap({ maxUsd: 1, home: home() })
  const payer = createPayer(await viemSigner(WALLET), { maxUsdPerCall: 0.05, maxUsdSession: 1, daily: cap })
  const refusing = async (url, init) => {
    const body = JSON.parse(init.body)
    if (body.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'sandbox__eval' }] } })
    return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(V2) }], isError: true, _meta: { paymentRequired: true } } })
  }
  const p = createProxy({ fetch: refusing, host: 'https://api.test', persona: 'compute', payer })
  await p.callTool('sandbox__eval', {})
  assert.equal(cap.spentUsd(), 0)
  assert.equal(payer.spentUsd(), 0)
})

test('credit payer: the wall is retried with CAELARA_PAYER_KEY, later calls use it directly, and the log masks it', async () => {
  const log = [], lines = []
  const cap = createSpendCap({ maxUsd: 0.1, home: home() })
  const p = createProxy({ fetch: v2Network(log), host: 'https://api.test', persona: 'compute', apiKey: SPENT, creditKey: PACK, cap, log: (s) => lines.push(s) })
  assert.equal((await p.callTool('sandbox__eval', {})).isError, false)
  assert.equal((await p.callTool('sandbox__eval', {})).isError, false)
  assert.deepEqual(log.filter((l) => l.method === 'tools/call').map((l) => l.key), [SPENT, PACK, PACK])
  assert.match(lines.join('\n'), /paid from CAELARA_PAYER_KEY credits/)
  assert.ok(!lines.join('').includes(PACK))
})

test('credit payer without credits, or past the cap: a clear error with the checkout link', async () => {
  const unfunded = createProxy({ fetch: v2Network(), host: 'https://api.test', persona: 'compute', creditKey: EMPTY, cap: createSpendCap({ maxUsd: 1, home: home() }) })
  const r1 = parse(await unfunded.callTool('sandbox__eval', {}))
  assert.equal(r1.error, 'payer_key_unfunded')
  assert.equal(r1.topup, TOPUP_URL)
  const log = []
  const capped = createProxy({ fetch: v2Network(log), host: 'https://api.test', persona: 'compute', creditKey: PACK, cap: createSpendCap({ maxUsd: 0.01, home: home() }) })
  const r2 = parse(await capped.callTool('sandbox__eval', {}))
  assert.equal(r2.error, 'max_spend_reached')
  assert.equal(log.filter((l) => l.key === PACK).length, 0, 'no retry past the cap')
})

test('tools/list states pricing on every remote tool and adds the free status tool; status masks both keys', async () => {
  const log = []
  const cap = createSpendCap({ maxUsd: 0.5, home: home() })
  const p = createProxy({ fetch: v2Network(log), host: 'https://api.test', persona: 'compute', apiKey: SPENT, creditKey: PACK, cap, payerInfo: { configured: true, kind: 'caelara_key', max_spend_usd_per_day: 0.5 } })
  const list = (await p.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools
  assert.equal(list[0].description, 'Run code.' + PRICING_NOTE)
  assert.match(PRICING_NOTE, /3 free live calls per network, then pay as you go from \$1 \(no subscription\)/)
  assert.deepEqual(list.at(-1), ACCOUNT_TOOL)
  const s = parse((await p.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'caelara_account_status', arguments: {} } })).result)
  assert.equal(s.key.balance.status, 'exhausted')
  assert.equal(s.payer.balance.remaining_units, '125000')
  assert.equal(s.payer.remaining_today_usd, 0.5)
  assert.equal(s.topup.checkout_url, TOPUP_URL)
  const text = JSON.stringify(s)
  assert.ok(!text.includes(PACK) && !text.includes(SPENT), 'no key in full, even when the server echoes one')
  assert.deepEqual(log.filter((l) => l.balance).map((l) => l.balance), [SPENT, PACK])
})

test('CLI: --print-config documents both variables; an invalid payer key is reported without its value', () => {
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
  const cfg = JSON.parse(spawnSync(process.execPath, [cli, '--print-config'], { encoding: 'utf8' }).stdout)
  assert.deepEqual(Object.keys(cfg.mcpServers['open-edge'].env), ['OPEN_EDGE_API_KEY', 'OPEN_EDGE_PERSONA', 'CAELARA_PAYER_KEY', 'CAELARA_MAX_SPEND'])
  const run = spawnSync(process.execPath, [cli], { input: '', encoding: 'utf8', env: { ...process.env, CAELARA_PAYER_KEY: 'secret-not-a-key-value', HOME: home(), USERPROFILE: home() } })
  assert.match(run.stderr, /CAELARA_PAYER_KEY must be/)
  assert.ok(!run.stderr.includes('secret-not-a-key-value'))
})

test('on-chain rails: the payer refuses non-Base terms naming the offered rails; signing stays Base exact only', async () => {
  const { onchainRailsOffered, onchainRailsNote } = await import('../dist/x402.js')
  const rail = (network, asset) => ({ scheme: 'onchain-transfer', network, amount: '5000', asset, payTo: PAY_TO, maxTimeoutSeconds: 86400, extra: { symbol: 'USDC', decimals: 6 } })
  const rails = [rail('eip155:1', '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'), rail('eip155:42161', '0xaf88d065e77c8cC2239327C5EDb3A432268e5831'), rail('solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v')]
  const required = { ...V2, accepts: rails }
  assert.equal(termsFrom(JSON.stringify(required)), null, 'no Base exact terms to pay')
  assert.deepEqual(onchainRailsOffered(required), ['Ethereum (eip155:1)', 'Arbitrum (eip155:42161)', 'Solana (solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp)'])
  let signed = 0
  const payer = createPayer({ address: '0x' + '3'.repeat(40), signTypedData: async () => { signed++; return '0x' + 'ab'.repeat(65) } })
  await assert.rejects(payer.pay(rails[1], required), (e) => /only the exact scheme on base/.test(e.message) && e.message.includes('Arbitrum (eip155:42161)') && e.message.includes('Solana (solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp)') && /does not send transfers/.test(e.message))
  assert.equal(signed, 0)
  assert.equal(onchainRailsNote(V2), '', 'Base-only terms carry no note')
  const header = await payer.pay(V2.accepts[0], V2)
  assert.ok(header && signed === 1, 'Base exact still signs')
})
