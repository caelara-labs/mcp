// node --test test/credentials.test.mjs (after npm run build): an existing credentials file is never clobbered, legacy key
// fields are read, and the 402 wrapper only offers a free trial while the network still has one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createKeyResolver, credentialsPath, readCredentials, trialCredentialsPath, writeCredentials } from '../dist/fuel.js'
import { callTool, paymentRequired, EXHAUSTED_MESSAGE } from '../dist/registry.js'

// Fixtures built at runtime so no key-shaped literal ships in the source (mirror scan).
const KEY = 'ck_' + 'trial_' + 'm'.repeat(28) + '1234'
const OLD = 'ck_' + 'pass_' + 'o'.repeat(28) + '9876'
const OWNER = 'ck_' + 'owner_' + 'w'.repeat(28) + '5555'
const home = () => mkdtempSync(join(tmpdir(), 'cred-'))
const seed = (h, text) => { mkdirSync(join(h, '.caelaralabs'), { recursive: true }); writeFileSync(credentialsPath(h), text) }
const minted = async () => ({ status: 201, json: async () => ({ key: KEY, calls_remaining: 3, expires_at: '2099-01-01T00:00:00.000Z' }) })

test('a credentials.json without a key field is preserved byte for byte; the trial goes to trial-credentials.json', async () => {
  const h = home()
  const owner = JSON.stringify({ kind: 'owner', quota: 'unlimited', note: 'hand-written', issued_at: '2026-11-29' }, null, 2)
  seed(h, owner)
  const notes = []
  const resolver = createKeyResolver({ env: {}, envName: 'CAELARA_API_KEY', home: h, fetch: minted, log: (s) => notes.push(s), identity: { hostname: 'h', username: 'u', homedir: h } })
  assert.equal(await resolver.get(), KEY)
  assert.equal(readFileSync(credentialsPath(h), 'utf8'), owner, 'the original file is untouched')
  assert.equal(JSON.parse(readFileSync(trialCredentialsPath(h), 'utf8')).key, KEY)
  assert.ok(notes.some((n) => n.includes('left untouched') && n.includes('trial-credentials.json')))
  assert.ok(notes.every((n) => !n.includes(KEY)), 'the key is never printed unmasked')
  // The next start finds the stored trial without minting again.
  let calls = 0
  const again = createKeyResolver({ env: {}, envName: 'CAELARA_API_KEY', home: h, fetch: async () => { calls++; return minted() } })
  assert.equal(await again.get(), KEY)
  assert.equal(calls, 0)
})

test('unreadable JSON and arrays are never overwritten either', () => {
  for (const text of ['{ not json', '[1,2,3]']) {
    const h = home()
    seed(h, text)
    const where = writeCredentials(h, { key: KEY, source: 'install' }, Date.now(), () => undefined)
    assert.equal(where, trialCredentialsPath(h))
    assert.equal(readFileSync(credentialsPath(h), 'utf8'), text)
  }
})

test('legacy key fields are recognized, so an existing file is used and nothing is minted', async () => {
  for (const field of ['api_key', 'caelara_key', 'caelara_data_key', 'token', 'key']) {
    const h = home()
    seed(h, JSON.stringify({ [field]: OLD, kind: 'owner', issued_at: '2026-11-29' }))
    assert.equal(readCredentials(h).key, OLD, field)
    let calls = 0
    const r = createKeyResolver({ env: {}, envName: 'CAELARA_API_KEY', home: h, fetch: async () => { calls++; return minted() } })
    assert.equal(await r.get(), OLD, field)
    assert.equal(calls, 0, `${field}: no trial minted`)
  }
})

test('the owner file shape (caelara_key holding a ck_owner_ key) is recognized and used as is', async () => {
  const h = home()
  const text = JSON.stringify({ caelara_key: OWNER, header: 'X-Caelara-Key', kind: 'owner', quota: 'unlimited', issued_at: '2026-11-29', note: 'n' })
  seed(h, text)
  const r = createKeyResolver({ env: {}, envName: 'CAELARA_API_KEY', home: h, fetch: async () => assert.fail('never mints') })
  assert.equal(await r.get(), OWNER)
  assert.equal(readFileSync(credentialsPath(h), 'utf8'), text)
})

test('a file that already holds a key gets the new key merged in, every other field kept', () => {
  const h = home()
  seed(h, JSON.stringify({ caelara_key: OLD, kind: 'owner', note: 'keep me' }))
  assert.equal(writeCredentials(h, { key: KEY, source: 'manual' }, Date.now(), () => assert.fail('no notice')), credentialsPath(h))
  const c = JSON.parse(readFileSync(credentialsPath(h), 'utf8'))
  assert.deepEqual([c.key, c.caelara_key, c.kind, c.note, c.source], [KEY, OLD, 'owner', 'keep me', 'manual'])
  assert.equal(readCredentials(h).key, KEY, 'key wins over a legacy field')
  assert.ok(!existsSync(trialCredentialsPath(h)))
})

test('a missing or empty file is written as before', () => {
  for (const pre of [null, '', '  \n']) {
    const h = home()
    if (pre !== null) seed(h, pre)
    assert.equal(writeCredentials(h, { key: KEY, source: 'install' }), credentialsPath(h))
    assert.equal(readCredentials(h).key, KEY)
  }
})

const terms = (exhausted) => ({ x402Version: 2, accepts: [{ amount: '5000' }], free_calls_exhausted: exhausted, free_live_calls_left: exhausted ? 0 : 2 })

test('402 wrapper: free trial offered only while the network still has free calls (free_calls_exhausted: false)', () => {
  const m = JSON.parse(paymentRequired(terms(false), false)).message
  assert.match(m, /^Payment required: no Caelara key is set\. Run npx -y @caelaralabs\/mcp init for a free trial/)
  assert.match(JSON.parse(paymentRequired({}, false)).message, /mcp init for a free trial/)
})

test('402 wrapper: free_calls_exhausted: true (or a rate_limited trial) never points to init', () => {
  const want = "Payment required: this network's 3 free live calls are used up. Set CAELARA_API_KEY to a prepaid key (ck_pass_) from https://caelaralabs.com/pass/?src=mcp (from $1, no subscription), or pay per call with x402 in USDC on Base (CAELARA_X402_PAYMENT)."
  assert.equal(EXHAUSTED_MESSAGE, want)
  for (const m of [
    JSON.parse(paymentRequired(terms(true), false)).message,
    JSON.parse(paymentRequired(terms(true), true)).message,
    JSON.parse(paymentRequired({}, false, { error: 'rate_limited' })).message,
  ]) {
    assert.equal(m, want)
    assert.doesNotMatch(m, /init/)
  }
  const out = JSON.parse(paymentRequired(terms(true), false))
  assert.equal(out.terms.free_calls_exhausted, true, 'the raw terms are kept')
  assert.equal(out.price, '0.005 USDC per call')
})

test('callTool: a suite 402 from a spent network carries the exhausted message end to end', async () => {
  const tool = { name: 'shield_inspect', suite: 'agent', upstreamName: 'shield__inspect', description: '', inputSchema: {} }
  const body = { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: JSON.stringify(terms(true)) }], _meta: { paymentRequired: true } } }
  const f = async () => ({ status: 200, text: async () => JSON.stringify(body), headers: new Headers() })
  const r = await callTool(tool, { text: 'x' }, {}, f)
  assert.equal(r.isError, true)
  assert.equal(JSON.parse(r.text).message, EXHAUSTED_MESSAGE)
  const fresh = { ...body, result: { ...body.result, content: [{ type: 'text', text: JSON.stringify(terms(false)) }] } }
  const r2 = await callTool(tool, {}, {}, async () => ({ status: 200, text: async () => JSON.stringify(fresh), headers: new Headers() }))
  assert.match(JSON.parse(r2.text).message, /mcp init for a free trial/)
  const r3 = await callTool(tool, {}, {}, async () => ({ status: 200, text: async () => JSON.stringify(fresh), headers: new Headers() }), 15000, { trialError: { error: 'rate_limited' } })
  assert.equal(JSON.parse(r3.text).message, EXHAUSTED_MESSAGE)
})
