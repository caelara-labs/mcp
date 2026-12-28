// Registry and stdio server tests (run after `npm run build`).  node --test test/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as R from '../dist/registry.js'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url))

test('--print-config prints ready-to-paste mcpServers JSON and exits 0', () => {
  const r = spawnSync(process.execPath, [CLI, '--print-config'], { encoding: 'utf8' })
  assert.equal(r.status, 0)
  const j = JSON.parse(r.stdout)
  assert.deepEqual(j.mcpServers.caelara.args, ['-y', '@caelaralabs/mcp'])
  assert.equal(j.mcpServers.caelara.env.CAELARA_API_KEY, '<your Caelara key>')
  const sub = JSON.parse(spawnSync(process.execPath, [CLI, '--print-config', '--suites=compliance,seo'], { encoding: 'utf8' }).stdout)
  assert.deepEqual(sub.mcpServers.caelara.args, ['-y', '@caelaralabs/mcp', '--suites=compliance,seo'])
  const bad = spawnSync(process.execPath, [CLI, '--print-config', '--suites=nope'], { encoding: 'utf8' })
  assert.equal(bad.status, 2); assert.match(bad.stderr, /Valid suites/)
})

test('suite selection: flag beats env, default is all ten, duplicates collapse', () => {
  assert.equal(R.selectSuites([], {}).length, 10)
  assert.deepEqual(R.selectSuites(['--suites=geo,seo'], { CAELARA_SUITES: 'api' }), ['geo', 'seo'])
  assert.deepEqual(R.selectSuites([], { CAELARA_SUITES: 'Compliance, compliance ,crypto' }), ['compliance', 'crypto'])
  assert.throws(() => R.selectSuites(['--suites=geo,moon'], {}), /Valid suites/)
})

test('snapshot: every tool is there, with namespaced names within 64 characters, schemas present, no swap wording', () => {
  const tools = R.buildTools([...R.ALL_SUITES], R.snapshotTools())
  assert.equal(tools.length, 102)
  for (const t of tools) {
    assert.match(t.name, /^caelara_(api|social|agent|compliance|ecom|seo|docs|crypto|geo|media)_[a-z0-9_]+$/)
    assert.ok(t.name.length <= 64)
    assert.equal(t.inputSchema.type, 'object')
    assert.ok(!/\bswaps?\b|\bdex\b/i.test(t.description), t.name)
  }
  assert.equal(new Set(tools.map((t) => t.name)).size, 102)
})

test('descriptions carry measured latency only when telemetry exists', () => {
  const t = { name: 'x', description: 'Does x.', inputSchema: { type: 'object' } }
  assert.doesNotMatch(R.describe('geo', t, undefined), /p50/)
  const d = R.describe('geo', t, { p50Ms: 12.4, p95Ms: 30.2, measuredAt: '2026-11-21T06:00:00Z' })
  assert.match(d, /Measured p50 12 ms, p95 30 ms \(2026-11-21, benchmarks\.caelaralabs\.com\)/)
  assert.match(d, /Calls https:\/\/geo\.caelaralabs\.com/)
})

test('callTool forwards to the suite /mcp with X-Caelara-Key and optional X-PAYMENT; errors never throw', async () => {
  const [tool] = R.buildTools(['crypto'], R.snapshotTools())
  const seen = []
  const f = async (url, init) => { seen.push({ url, init }); return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{"ok":true}' }], isError: false } })) }
  const r = await R.callTool(tool, { a: 1 }, { CAELARA_API_KEY: 'ck_live_x', CAELARA_X402_PAYMENT: 'pay' }, f)
  assert.equal(r.isError, false); assert.equal(r.text, '{"ok":true}')
  assert.equal(seen[0].url, 'https://crypto.caelaralabs.com/mcp')
  assert.equal(seen[0].init.headers['X-Caelara-Key'], 'ck_live_x'); assert.equal(seen[0].init.headers['X-PAYMENT'], 'pay')
  const body = JSON.parse(seen[0].init.body)
  assert.equal(body.method, 'tools/call'); assert.equal(body.params.name, tool.upstreamName); assert.deepEqual(body.params.arguments, { a: 1 })
  const noKey = []
  await R.callTool(tool, {}, {}, async (u, i) => { noKey.push(i); return new Response('{"jsonrpc":"2.0","id":1,"result":{"content":[],"isError":true}}') })
  assert.equal(noKey[0].headers['X-Caelara-Key'], undefined)
  const down = await R.callTool(tool, {}, {}, async () => { throw new Error('offline') })
  assert.equal(down.isError, true); assert.match(down.text, /network_error/)
})

function stdioSession(args, env, messages) {
  return new Promise((resolve, reject) => {
    // A throwaway home and no auto-trial unless the test asks: never reads or provisions real credentials.
    const home = mkdtempSync(join(tmpdir(), 'mcp-home-'))
    const p = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, HOME: home, USERPROFILE: home, CAELARA_NO_AUTO_TRIAL: '1', ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
    let buf = ''
    const replies = []
    p.stdout.on('data', (d) => {
      buf += d
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1)
        if (!line.trim()) continue
        const m = JSON.parse(line)
        if (m.id !== undefined) replies.push(m)
        if (replies.length === messages.filter((x) => x.id !== undefined).length) { p.kill(); resolve(replies) }
      }
    })
    p.on('error', reject)
    setTimeout(() => { p.kill(); reject(new Error('stdio session timed out')) }, 15000)
    for (const m of messages) p.stdin.write(JSON.stringify(m) + '\n')
  })
}

test('stdio: initialize + tools/list enumerate all ten suites (offline snapshot)', async () => {
  const replies = await stdioSession([], { CAELARA_OFFLINE: '1' }, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ])
  assert.equal(replies[0].result.serverInfo.name, 'caelara')
  const tools = replies[1].result.tools.filter((t) => t.name.startsWith('caelara_'))
  assert.equal(tools.length, 102)
  assert.ok(tools.some((t) => t.name === 'caelara_crypto_multi_regime') && tools.some((t) => t.name === 'caelara_crypto_sol_regime'), 'regime tools at startup over stdio')
  assert.deepEqual([...new Set(tools.map((t) => t.name.split('_')[1]))].sort(), [...R.ALL_SUITES].sort())
  assert.deepEqual(replies[1].result.tools.filter((t) => !t.name.startsWith('caelara_')).map((t) => t.name), ['shield_check_expenditure', 'shield_inspect', 'oen_wallet_status', 'oen_wallet_provision', 'oen_name_resolve'], 'plus the network pre-spend and pre-execution tools and the local wallet tools')
})

test('stdio: --suites limits the tool list', async () => {
  const replies = await stdioSession(['--suites=compliance,seo,geo'], { CAELARA_OFFLINE: '1' }, [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  ])
  assert.equal(replies[1].result.tools.length, 35, 'the suite tools plus shield_check_expenditure, shield_inspect and the three local wallet tools')
})

test('CAELARA_CLEARANCE is opt-in: forwarded as X-Caelara-Clearance only when set to a valid clearance id', async () => {
  const [tool] = R.buildTools(['crypto'], R.snapshotTools())
  const seen = []
  const f = async (url, init) => { seen.push(init); return new Response('{"jsonrpc":"2.0","id":1,"result":{"content":[],"isError":false}}') }
  await R.callTool(tool, {}, { CAELARA_API_KEY: 'k' }, f)
  await R.callTool(tool, {}, { CAELARA_API_KEY: 'k', CAELARA_CLEARANCE: 'B'.repeat(64) }, f)
  await R.callTool(tool, {}, { CAELARA_API_KEY: 'k', CAELARA_CLEARANCE: 'not-a-clearance' }, f)
  assert.equal(seen[0].headers['X-Caelara-Clearance'], undefined)
  assert.equal(seen[1].headers['X-Caelara-Clearance'], 'b'.repeat(64))
  assert.equal(seen[2].headers['X-Caelara-Clearance'], undefined)
})

test('the server reports the same version as package.json (the built file, not only the source)', async () => {
  const { readFileSync } = await import('node:fs')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const built = readFileSync(new URL('../dist/cli.js', import.meta.url), 'utf8')
  assert.match(built, new RegExp(`const VERSION = '${pkg.version.replace(/\./g, '\.')}'`))
})

test('stdio First-Call Fuel is lazy: initialize and tools/list never call the trial service, even with auto-trial on', async () => {
  const hits = []
  const srv = http.createServer((req, res) => { hits.push(req.url); res.writeHead(201, { 'content-type': 'application/json' }); res.end(JSON.stringify({ key: 'ck_' + 'trial_' + 'a'.repeat(32), calls_remaining: 50 })) })
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  try {
    const replies = await stdioSession([], { CAELARA_OFFLINE: '1', CAELARA_NO_AUTO_TRIAL: '', CAELARA_API_KEY: '', CAELARA_TRIAL_URL: `http://127.0.0.1:${srv.address().port}/api/trial-key` }, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ])
    assert.equal(replies[0].result.serverInfo.version, JSON.parse((await import('node:fs')).readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version)
    assert.equal(hits.length, 0)
  } finally { srv.close() }
})

// ---- live-gateway wiring: key header, readable 402 terms ----
test('tool calls go to the live suite hosts and any ck_ key type goes as X-Caelara-Key', async () => {
  const [apiTool] = R.buildTools(['api'], R.snapshotTools())
  const [agentTool] = R.buildTools(['agent'], R.snapshotTools())
  for (const key of ['ck_' + 'trial_aaaaaaaaaaaa', 'ck_edge_bbbbbbbbbbbb', 'ck_pass_cccccccccccc']) {
    const seen = []
    const f = async (url, init) => { seen.push({ url, init }); return new Response('{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"ok"}],"isError":false}}') }
    await R.callTool(apiTool, {}, { CAELARA_API_KEY: key }, f)
    await R.callTool(agentTool, {}, { CAELARA_API_KEY: key }, f)
    assert.equal(seen[0].url, 'https://api.caelaralabs.com/mcp')
    assert.equal(seen[1].url, 'https://agent.caelaralabs.com/mcp')
    assert.ok(seen.every((s) => s.init.headers['X-Caelara-Key'] === key))
  }
})

test('an unpaid call (HTTP 402, or x402 terms flagged in the MCP result) becomes a readable payment_required result', async () => {
  const [tool] = R.buildTools(['agent'], R.snapshotTools())
  const terms = { x402Version: 2, accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '5000' }] }
  const inResult = async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(terms) }], isError: true, _meta: { paymentRequired: true, status: 402 } } }))
  const a = await R.callTool(tool, {}, {}, inResult)
  assert.equal(a.isError, true)
  const p = JSON.parse(a.text)
  assert.equal(p.error, 'payment_required'); assert.equal(p.price, '0.005 USDC per call')
  assert.equal(p.get_key, 'https://caelaralabs.com/pass/?src=workbench')
  assert.equal(p.discovery, 'https://edge.caelaralabs.com/.well-known/open-edge.json')
  assert.match(p.message, /ck_trial_.*ck_edge_.*ck_pass_/)
  assert.deepEqual(p.terms, terms)
  const http402 = async () => new Response('not json', { status: 402, headers: { 'payment-required': Buffer.from(JSON.stringify({ accepts: [{ amount: '25000' }] })).toString('base64') } })
  const b = await R.callTool(tool, {}, { CAELARA_API_KEY: 'ck_pass_secretsecretsecret' }, http402)
  assert.equal(b.isError, true)
  const q = JSON.parse(b.text)
  assert.equal(q.price, '0.025 USDC per call'); assert.match(q.message, /not accepted/)
  assert.ok(!b.text.includes('ck_pass_secretsecretsecret'), 'the key is never echoed')
})

test('--help prints usage and exits 0 without starting the server', () => {
  const r = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', timeout: 5000 })
  assert.equal(r.status, 0)
  assert.match(r.stdout, /Usage:/); assert.match(r.stdout, /pass\/\?src=workbench/)
})

test('the suite tool listings are unchanged by the network pre-spend tool (snapshot)', async () => {
  const { createHash } = await import('node:crypto')
  const tools = R.buildTools([...R.ALL_SUITES], R.snapshotTools())
  // pinned to the 1.3.0 catalog (snapshot of 2026-11-28 with the two market regime tools); update with a deliberate refresh
  assert.equal(createHash('sha256').update(JSON.stringify(tools)).digest('hex'), '46652b7fc912e1f1a0b3a4327b196034aae3fac707a5fa8a68a568f40662ef5b')
  assert.deepEqual(R.withNetworkTools(tools).slice(0, 102), tools)
})

test('1.3.0: the market regime tools are in the built-in catalog at startup (no live refresh), named once and called by their upstream name', async () => {
  const tools = R.buildTools(['crypto'], R.snapshotTools())
  const multi = tools.find((t) => t.name === 'caelara_crypto_multi_regime')
  const sol = tools.find((t) => t.name === 'caelara_crypto_sol_regime')
  assert.ok(multi && sol, 'both listed offline')
  assert.equal(tools.filter((t) => /crypto__/.test(t.name)).length, 0, 'the suite prefix is not doubled')
  assert.deepEqual([multi.upstreamName, sol.upstreamName], ['crypto__multi_regime', 'crypto__sol_regime'])
  for (const t of [multi, sol]) {
    assert.match(t.description, /^\[On-Chain Intelligence\] Pre-execution market regime/)
    assert.match(t.description, /Coinbase-only 60-minute Parkinson realized volatility/)
    assert.match(t.description, /halt flag/)
    assert.match(t.description, /Calls https:\/\/crypto\.caelaralabs\.com\./)
  }
  assert.match(multi.description, /BTC, ETH and SOL/)
  assert.deepEqual(sol.inputSchema.properties.asset, { type: 'string', description: 'BTC, ETH or SOL (default SOL)' })
  assert.deepEqual(sol.inputSchema.required ?? [], [])
  // a call goes to the crypto suite /mcp under the upstream name
  const seen = []
  const f = async (url, init) => { seen.push({ url, body: JSON.parse(init.body) }); return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{}' }], isError: false } })) }
  await R.callTool(sol, { asset: 'BTC' }, {}, f)
  assert.equal(seen[0].url, 'https://crypto.caelaralabs.com/mcp')
  assert.deepEqual([seen[0].body.params.name, seen[0].body.params.arguments], ['crypto__sol_regime', { asset: 'BTC' }])
  // only a tool namespaced with its own suite loses the prefix
  assert.equal(R.toolNameFor('media', 'guard__eval'), 'caelara_media_guard__eval')
  assert.equal(R.toolNameFor('crypto', 'token_safety_composite'), 'caelara_crypto_token_safety_composite')
})

test('shield_check_expenditure: listed once, never pays, and calls guard__spend_check through the api host /mcp (mocked)', async () => {
  const all = R.withNetworkTools(R.buildTools(['geo'], R.snapshotTools()))
  const t = all.find((x) => x.name === 'shield_check_expenditure')
  assert.equal(all.filter((x) => x.name === 'shield_check_expenditure').length, 1)
  assert.match(t.description, /Heuristic screening — will miss attacks./)
  assert.match(t.description, /before your payment service is called/)
  assert.match(t.description, /never pays/)
  assert.doesNotMatch(t.description, /swap/i)
  const seen = []
  const f = async (url, init) => { seen.push({ url, init }); return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{"verdict":"allow"}' }], isError: false } })) }
  const args = { amount: 20, currency: 'USD', merchant_domain: 'shop.example.com', initiator: 'human', rules: {} }
  const r = await R.callTool(t, args, { CAELARA_API_KEY: 'ck_edge_dddddddddddd' }, f)
  assert.deepEqual([r.isError, JSON.parse(r.text).verdict], [false, 'allow'])
  assert.equal(seen[0].url, 'https://api.caelaralabs.com/mcp')
  assert.deepEqual(JSON.parse(seen[0].init.body).params, { name: 'guard__spend_check', arguments: args })
  assert.equal(seen[0].init.headers['X-Caelara-Key'], 'ck_edge_dddddddddddd')
})

test('1.3.1: shield_inspect is listed at startup (offline) and calls shield__inspect on the agent suite /mcp', async () => {
  const all = R.withNetworkTools(R.buildTools([...R.ALL_SUITES], R.snapshotTools()))
  const t = all.find((x) => x.name === 'shield_inspect')
  assert.ok(t, 'listed with every suite loaded')
  assert.equal(all.filter((x) => x.name === 'shield_inspect').length, 1)
  assert.ok(R.withNetworkTools(R.buildTools(['geo'], R.snapshotTools())).some((x) => x.name === 'shield_inspect'), 'listed whatever suites are loaded')
  assert.deepEqual([t.suite, t.upstreamName], ['agent', 'shield__inspect'])
  assert.deepEqual(Object.keys(t.inputSchema.properties), ['url', 'text', 'file_sha256'])
  assert.match(t.description, /^Caelara Shield pre-execution check/)
  assert.match(t.description, /Heuristic screening — will miss attacks\./)
  assert.match(t.description, /Calls https:\/\/agent\.caelaralabs\.com\.$/)
  const seen = []
  const f = async (url, init) => { seen.push({ url, body: JSON.parse(init.body) }); return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{"verdict":"allow"}' }], isError: false } })) }
  const r = await R.callTool(t, { url: 'https://example.com/' }, {}, f)
  assert.equal(r.text, '{"verdict":"allow"}')
  assert.equal(seen[0].url, 'https://agent.caelaralabs.com/mcp')
  assert.deepEqual([seen[0].body.params.name, seen[0].body.params.arguments], ['shield__inspect', { url: 'https://example.com/' }])
})

test('1.3.4: a network tool listed by several suites is registered once (under api), old per-suite names still resolve', () => {
  const own = (s, n) => ({ name: n, description: `${s} ${n}`, inputSchema: { type: 'object', properties: {} } })
  const shared = ['guard__eval', 'hitl__escalate', 'shield__inspect', 'guard__spend_check'].map((n) => own('net', n))
  const live = {
    api: [own('api', 'company_intel_composite'), ...shared],
    geo: [own('geo', 'timezone_converter'), ...shared],
    crypto: [own('crypto', 'crypto__multi_regime'), ...shared],
  }
  const tools = R.withNetworkTools(R.buildTools(['api', 'geo', 'crypto'], live))
  const names = tools.map((t) => t.name)
  assert.equal(new Set(names).size, names.length, 'no duplicate names')
  assert.deepEqual(names.filter((n) => /guard__eval|hitl__escalate/.test(n)), ['caelara_api_guard__eval', 'caelara_api_hitl__escalate'], 'shared tools once, under api')
  for (const n of ['caelara_api_company_intel_composite', 'caelara_geo_timezone_converter', 'caelara_crypto_multi_regime', 'shield_inspect', 'shield_check_expenditure']) assert.ok(names.includes(n), n)
  assert.ok(!names.some((n) => /shield__inspect|guard__spend_check/.test(n)), 'the network tools cover those two under their own names')
  assert.equal(tools.length, 3 + 2 + 2, 'three suite tools, two shared once, two network tools')
  // without api loaded, the first loaded suite that lists it holds the one copy
  const noApi = R.buildTools(['geo', 'crypto'], live).map((t) => t.name)
  assert.deepEqual(noApi.filter((n) => /guard__eval/.test(n)), ['caelara_geo_guard__eval'])
  // one suite alone: nothing to deduplicate, its tools stay as they are
  assert.ok(R.buildTools(['geo'], live).some((t) => t.name === 'caelara_geo_guard__eval'))
  // tools/call keeps accepting the older per-suite names
  assert.equal(R.findTool(tools, 'caelara_geo_guard__eval').name, 'caelara_api_guard__eval')
  assert.equal(R.findTool(tools, 'caelara_crypto_hitl__escalate').upstreamName, 'hitl__escalate')
  assert.equal(R.findTool(tools, 'caelara_agent_shield__inspect').name, 'shield_inspect')
  assert.equal(R.findTool(tools, 'caelara_seo_guard__spend_check').name, 'shield_check_expenditure')
  assert.equal(R.findTool(tools, 'caelara_geo_timezone_converter').name, 'caelara_geo_timezone_converter', 'exact names first')
  assert.equal(R.findTool(tools, 'caelara_geo_no_such_tool'), undefined)
  assert.equal(R.findTool(tools, 'caelara_nosuite_guard__eval'), undefined)
})
