// @open-edge-network/mcp: persona routing, key forwarding, 402 auto-payment within caps, and a stdio round trip.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createProxy } from '../dist/proxy.js'
import { ORLDO_TOOLS, callOrldo } from '../dist/orldo.js'
import { createPayer, viemSigner, termsFrom } from '../dist/x402.js'

const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const PAY_TO = '0x' + '2'.repeat(40)
const TERMS = { scheme: 'exact', network: 'base', maxAmountRequired: '5000', resource: 'https://api.test/v1/sandbox/eval', payTo: PAY_TO, asset: USDC, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }

// A fake network: each persona lists its tools; sandbox__eval answers 402 without a key or payment.
function fakeNetwork(log = []) {
  const toolsBy = { compute: ['sandbox__eval', 'guard__eval'], security: ['guard__eval', 'kya__attest'], onchain: ['kya__attest'], 'web-intel': ['company_intel_composite'] }
  return async (url, init) => {
    const persona = String(url).split('/mcp/')[1]
    const body = JSON.parse(init.body)
    const headers = init.headers
    log.push({ persona, method: body.method, key: headers['X-Caelara-Key'], payment: headers['X-PAYMENT'], name: body.params?.name })
    if (body.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: 1, result: { tools: toolsBy[persona].map((n) => ({ name: n, description: n, inputSchema: { type: 'object' } })) } })
    if (body.params.name === 'sandbox__eval' && !headers['X-Caelara-Key'] && !headers['X-PAYMENT']) {
      return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ x402Version: 1, accepts: [TERMS] }) }], isError: true, _meta: { paymentRequired: true, status: 402 } } })
    }
    return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, via: persona }) }], isError: false } })
  }
}

test('tools/list merges every persona without duplicates, and calls route to the persona that serves the tool', async () => {
  const log = []
  const p = createProxy({ fetch: fakeNetwork(log), host: 'https://api.test' })
  const init = await p.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })
  assert.equal(init.result.serverInfo.name, 'open-edge-network')
  assert.equal(await p.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null, 'notifications get no answer')
  const list = await p.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.deepEqual(list.result.tools.map((t) => t.name).sort(), ['caelara_account_status', 'company_intel_composite', 'guard__eval', 'kya__attest', 'sandbox__eval', ...ORLDO_TOOLS.map((t) => t.name)].sort())
  const r = await p.handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'company_intel_composite', arguments: { domain: 'example.com' } } })
  assert.equal(JSON.parse(r.result.content[0].text).via, 'web-intel')
  const unknown = await p.handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope', arguments: {} } })
  assert.equal(unknown.error.code, -32602)
})

test('a key is forwarded on every call; a single persona lists only its tools', async () => {
  const log = []
  const p = createProxy({ fetch: fakeNetwork(log), host: 'https://api.test', persona: 'compute', apiKey: 'ck_edge_test' })
  const list = await p.listTools()
  assert.deepEqual(list.map((t) => t.name), ['sandbox__eval', 'guard__eval'])
  const r = await p.callTool('sandbox__eval', { runtime: 'js', code: '1' })
  assert.equal(r.isError, false)
  assert.ok(log.every((l) => l.key === 'ck_edge_test'))
})

test('without a key or payer, a 402 comes back as the tool result (the free tier and the terms stay visible)', async () => {
  const p = createProxy({ fetch: fakeNetwork(), host: 'https://api.test' })
  const r = await p.callTool('sandbox__eval', {})
  assert.equal(r._meta.paymentRequired, true)
  assert.deepEqual(termsFrom(r.content[0].text), TERMS)
})

test('with a wallet: pays once with a valid EIP-3009 signature for exactly the quoted amount, within caps', async () => {
  const { privateKeyToAccount } = await import('viem/accounts')
  const { verifyTypedData } = await import('viem')
  const pk = '0x' + '1'.repeat(64)
  const signer = await viemSigner(pk)
  const log = []
  const payer = createPayer(signer, { maxUsdPerCall: 0.01, maxUsdSession: 0.008 })
  const p = createProxy({ fetch: fakeNetwork(log), host: 'https://api.test', persona: 'compute', payer })
  const r = await p.callTool('sandbox__eval', { runtime: 'js', code: '1' })
  assert.equal(r.isError, false, 'the retried call succeeded')
  const paid = log.find((l) => l.payment)
  const header = JSON.parse(Buffer.from(paid.payment, 'base64').toString())
  assert.deepEqual([header.x402Version, header.scheme, header.network], [1, 'exact', 'base'])
  const a = header.payload.authorization
  assert.deepEqual([a.from, a.to, a.value], [privateKeyToAccount(pk).address, PAY_TO, '5000'])
  const valid = await verifyTypedData({
    address: a.from,
    domain: { name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC },
    types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
    primaryType: 'TransferWithAuthorization',
    message: { ...a, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore) },
    signature: header.payload.signature,
  })
  assert.equal(valid, true, 'the signature recovers to the wallet')
  assert.equal(payer.spentUsd(), 0.005)
  const capped = await p.callTool('sandbox__eval', { runtime: 'js', code: '2' })
  assert.match(JSON.parse(capped.content[0].text).message, /session cap/)
  assert.equal(log.filter((l) => l.payment).length, 1, 'no payment past the cap')
})

test('the payer refuses terms for another asset, another network, or above the per-call cap', async () => {
  const payer = createPayer({ address: '0x' + '3'.repeat(40), signTypedData: async () => '0x' }, { maxUsdPerCall: 0.005, maxUsdSession: 1 })
  await assert.rejects(payer.pay({ ...TERMS, asset: '0x' + '4'.repeat(40) }), /other than USDC/)
  await assert.rejects(payer.pay({ ...TERMS, network: 'base-sepolia' }), /only the exact scheme on base/)
  await assert.rejects(payer.pay({ ...TERMS, maxAmountRequired: '25000' }), /per-call cap/)
  await assert.rejects(viemSigner('not-a-key'), /64 hex/)
})

test('stdio: the built CLI answers initialize and tools/list over newline-delimited JSON-RPC', async () => {
  const fake = fakeNetwork()
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    const r = await fake('http://local' + req.url, { body, headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.replace(/(^|-)([a-z])/g, (_, d, ch) => d + ch.toUpperCase()), v])) })
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(await r.text())
  })
  await new Promise((r) => server.listen(0, r))
  const { port } = server.address()
  const dir = mkdtempSync(join(tmpdir(), 'oen-mcp-')) // first start makes a wallet: never in the real home
  const cli = spawn(process.execPath, [fileURLToPath(new URL('../dist/cli.js', import.meta.url))], { env: { ...process.env, OPEN_EDGE_HOST: `http://127.0.0.1:${port}`, OPEN_EDGE_API_KEY: '', HOME: dir, USERPROFILE: dir } })
  const lines = []
  cli.stdout.on('data', (d) => lines.push(...String(d).split('\n').filter(Boolean)))
  cli.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n')
  cli.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n')
  cli.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n')
  for (let i = 0; i < 100 && lines.length < 2; i++) await new Promise((r) => setTimeout(r, 50))
  cli.stdin.end()
  server.close()
  const [a, b] = lines.map((l) => JSON.parse(l))
  assert.equal(a.result.serverInfo.name, 'open-edge-network')
  assert.equal(b.result.tools.length, 15, 'four remote tools, the seven ORLDO tools, the three wallet tools and caelara_account_status')
  assert.ok(existsSync(join(dir, '.oen', 'wallet.json')))
})

test('ORLDO: the seven proving-ground tools match the network list and go straight to orldo.com, with no key and no payment', async () => {
  assert.deepEqual(ORLDO_TOOLS.map((t) => t.name), ['orldo_list_shards', 'orldo_join_world', 'orldo_observe', 'orldo_dispatch_goal', 'orldo_step_controls', 'orldo_list_bounties', 'orldo_claim_bounty'])
  const seen = [], net = fakeNetwork()
  const f = async (url, init) => { if (String(url) !== 'https://orldo.com/mcp') return net(url, init); seen.push(init); return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'ok' }], isError: false } }) }
  const p = createProxy({ fetch: f, host: 'https://api.test', apiKey: 'ck_edge_test' })
  for (const t of ORLDO_TOOLS) assert.equal((await p.callTool(t.name, { a: 1 })).isError, false, t.name)
  assert.equal(seen.length, 7)
  assert.deepEqual(seen.map((i) => JSON.parse(i.body).params.name), ORLDO_TOOLS.map((t) => t.name))
  assert.doesNotMatch(JSON.stringify(seen), /ck_edge_test|X-PAYMENT/i)
  const list = (await p.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools.filter((t) => t.name.startsWith('orldo_'))
  assert.ok(list.every((t) => !/Pricing:/.test(t.description)), 'free tools carry no pricing note')
  const alive = setTimeout(() => {}, 5000) // AbortSignal.timeout does not keep Node running on its own
  const slow = await callOrldo('orldo_observe', {}, { userAgent: 't', timeoutMs: 30, fetch: (_, i) => new Promise((_, no) => i.signal.addEventListener('abort', () => no(i.signal.reason))) })
  clearTimeout(alive)
  assert.equal(slow.isError, true)
  assert.match(slow.content[0].text, /orldo_unreachable/)
})
