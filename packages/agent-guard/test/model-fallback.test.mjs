// Model quota fallback: retry only on quota or rate-limit answers, only against user-configured local or free-tier
// endpoints, never forwarding the primary's credentials. Runs against dist (npm run build first).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import * as G from '../dist/esm/index.js'

const PRIMARY_KEY = 'pk_' + 'p'.repeat(32)
const FREE_KEY = 'fk_' + 'f'.repeat(32)
const PRIMARY = { name: 'primary', baseUrl: 'https://api.primary.example/v1', apiKey: PRIMARY_KEY }
const LOCAL = { name: 'ollama', kind: 'local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3.2' }
const FREE = { name: 'free', kind: 'free-tier', baseUrl: 'https://free.provider.example/v1', model: 'small', apiKeyEnv: 'TEST_FREE_MODEL_KEY' }
const BODY = { model: 'big', messages: [{ role: 'user', content: 'hi' }] }

const json = (b, status = 200, headers = {}) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json', ...headers } })
const ok = (who) => json({ choices: [{ message: { content: `from ${who}` } }] })

// routes: host -> Response or function(url, init)
function rig(routes) {
  const calls = []
  const f = async (url, init = {}) => {
    const u = new URL(url)
    calls.push({ url: u, headers: new Headers(init.headers), body: init.body ? JSON.parse(init.body) : null })
    const r = routes[u.host]
    if (r === undefined) throw new Error('unexpected host ' + u.host)
    return typeof r === 'function' ? r(u, init) : r.clone()
  }
  return { f, calls }
}
const allHeaderValues = (h) => { const v = []; h.forEach((x) => v.push(x)); return v.join('\n') }

test('exports the helper from ESM and CommonJS', () => {
  assert.equal(typeof G.withModelQuotaFallback, 'function')
  assert.equal(G.MODEL_FALLBACK_HEADER, 'x-caelara-model-fallback')
  const C = createRequire(import.meta.url)('../dist/cjs/index.js')
  assert.equal(typeof C.withModelQuotaFallback, 'function')
  assert.equal(typeof C.parseModelFallbackConfig, 'function')
})

test('a 429 from the primary is answered by the local fallback, with its own model and no primary credential', async () => {
  const { f, calls } = rig({ 'api.primary.example': json({ error: { type: 'rate_limit_error' } }, 429, { 'retry-after': '20' }), '127.0.0.1:11434': ok('local') })
  const call = G.withModelQuotaFallback(PRIMARY, [LOCAL], { fetch: f })
  const res = await call({ body: BODY, headers: { 'x-trace': 't1' } })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('x-caelara-model-fallback'), 'ollama')
  assert.equal((await res.json()).choices[0].message.content, 'from local')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].headers.get('authorization'), `Bearer ${PRIMARY_KEY}`, 'the primary gets its own key')
  const fb = calls[1]
  assert.equal(fb.url.toString(), 'http://127.0.0.1:11434/v1/chat/completions')
  assert.equal(fb.body.model, 'llama3.2'); assert.deepEqual(fb.body.messages, BODY.messages)
  assert.equal(fb.headers.get('authorization'), null)
  assert.equal(fb.headers.get('x-trace'), null, 'caller headers are not forwarded to a fallback')
  assert.ok(!allHeaderValues(fb.headers).includes(PRIMARY_KEY), 'the primary key never reaches the fallback')
  assert.equal(fb.headers.get('x-caelara-model-fallback'), '1', 'the fallback request is marked')
})

test('quota answers in a 400/402/403 body fall back; other errors are returned untouched', async () => {
  for (const [status, body] of [[403, { error: { code: 'insufficient_quota' } }], [400, { error: { status: 'RESOURCE_EXHAUSTED' } }], [402, { error: 'You exceeded your current quota' }]]) {
    const { f, calls } = rig({ 'api.primary.example': json(body, status), '127.0.0.1:11434': ok('local') })
    const res = await G.withModelQuotaFallback(PRIMARY, [LOCAL], { fetch: f })({ body: BODY })
    assert.equal(res.status, 200, `status ${status}`); assert.equal(calls.length, 2)
  }
  for (const [status, body] of [[200, { ok: 1 }], [400, { error: 'bad request: messages missing' }], [401, { error: 'invalid key' }], [403, { error: 'forbidden' }], [404, {}], [500, {}], [503, { error: 'overloaded' }]]) {
    const { f, calls } = rig({ 'api.primary.example': json(body, status), '127.0.0.1:11434': ok('local') })
    const res = await G.withModelQuotaFallback(PRIMARY, [LOCAL], { fetch: f })({ body: BODY })
    assert.equal(res.status, status); assert.equal(calls.length, 1, `status ${status} must not fall back`)
    assert.equal(res.headers.get('x-caelara-model-fallback'), null)
  }
})

test('a network error from the primary is thrown unchanged, never retried', async () => {
  const boom = new Error('ECONNRESET')
  const { f, calls } = rig({ 'api.primary.example': () => { throw boom }, '127.0.0.1:11434': ok('local') })
  await assert.rejects(G.withModelQuotaFallback(PRIMARY, [LOCAL], { fetch: f })({ body: BODY }), (e) => e === boom)
  assert.equal(calls.length, 1)
})

test('fallbacks are tried in order; the free tier uses only its own key from its own env var', async () => {
  const prev = process.env.TEST_FREE_MODEL_KEY
  process.env.TEST_FREE_MODEL_KEY = FREE_KEY
  try {
    const { f, calls } = rig({ 'api.primary.example': json({}, 429), '127.0.0.1:11434': () => { throw new Error('ECONNREFUSED') }, 'free.provider.example': ok('free') })
    const events = []
    const res = await G.withModelQuotaFallback(PRIMARY, [LOCAL, FREE], { fetch: f, onFallback: (e) => events.push(e) })({ body: { ...BODY, api_key: PRIMARY_KEY } })
    assert.equal(res.status, 200); assert.equal(res.headers.get('x-caelara-model-fallback'), 'free')
    assert.deepEqual(calls.map((c) => c.url.host), ['api.primary.example', '127.0.0.1:11434', 'free.provider.example'])
    const fb = calls[2]
    assert.equal(fb.headers.get('authorization'), `Bearer ${FREE_KEY}`)
    assert.equal(fb.body.model, 'small'); assert.equal(fb.body.api_key, undefined, 'credential-like body fields are dropped')
    assert.ok(!JSON.stringify(fb.body).includes(PRIMARY_KEY) && !allHeaderValues(fb.headers).includes(PRIMARY_KEY))
    assert.deepEqual(events.map((e) => e.outcome), ['failed', 'ok'])
    assert.ok(!JSON.stringify(events).includes(FREE_KEY) && !JSON.stringify(events).includes(PRIMARY_KEY), 'events never carry keys')
  } finally {
    if (prev === undefined) delete process.env.TEST_FREE_MODEL_KEY; else process.env.TEST_FREE_MODEL_KEY = prev
  }
})

test('a free tier whose env var is unset is skipped; if every fallback fails the original response comes back', async () => {
  delete process.env.TEST_FREE_MODEL_KEY
  const { f, calls } = rig({ 'api.primary.example': json({ error: 'slow down' }, 429, { 'retry-after': '9' }), '127.0.0.1:11434': json({ error: 'busy' }, 503) })
  const events = []
  const res = await G.withModelQuotaFallback(PRIMARY, [LOCAL, FREE], { fetch: f, onFallback: (e) => events.push(e) })({ body: BODY })
  assert.equal(res.status, 429); assert.equal(res.headers.get('retry-after'), '9')
  assert.deepEqual(await res.json(), { error: 'slow down' })
  assert.equal(calls.length, 2, 'the free tier is never called without its key')
  assert.deepEqual(events.map((e) => e.outcome), ['failed', 'skipped'])
})

test('a fallback configured with the primary key, or a key the caller sent the primary, is skipped', async () => {
  const sameKey = { ...FREE, apiKeyEnv: undefined, apiKey: PRIMARY_KEY }
  const a = rig({ 'api.primary.example': json({}, 429), 'free.provider.example': ok('free') })
  const r1 = await G.withModelQuotaFallback(PRIMARY, [sameKey], { fetch: a.f })({ body: BODY })
  assert.equal(r1.status, 429); assert.equal(a.calls.length, 1)
  // A caller-supplied primary function: the credential it sends in headers is also protected.
  const callerKey = 'ck_' + 'c'.repeat(30)
  const b = rig({ 'api.primary.example': json({}, 429), 'free.provider.example': ok('free') })
  const primaryFn = (req) => b.f('https://api.primary.example/v1/chat/completions', { method: 'POST', headers: req.headers, body: JSON.stringify(req.body) })
  const r2 = await G.withModelQuotaFallback(primaryFn, [{ ...FREE, apiKeyEnv: undefined, apiKey: callerKey }], { fetch: b.f })({ body: BODY, headers: { Authorization: `Bearer ${callerKey}` } })
  assert.equal(r2.status, 429); assert.equal(b.calls.length, 1)
})

test('one hop: a request already marked as a fallback never falls back again; no fallbacks means pass-through', async () => {
  const a = rig({ 'api.primary.example': json({}, 429), '127.0.0.1:11434': ok('local') })
  const r = await G.withModelQuotaFallback(PRIMARY, [LOCAL], { fetch: a.f })({ body: BODY, headers: { 'x-caelara-model-fallback': '1' } })
  assert.equal(r.status, 429); assert.equal(a.calls.length, 1)
  const b = rig({ 'api.primary.example': json({}, 429) })
  const r2 = await G.withModelQuotaFallback(PRIMARY, [], { fetch: b.f })({ body: BODY })
  assert.equal(r2.status, 429); assert.equal(b.calls.length, 1)
})

test('only user-configured local or free-tier endpoints are accepted', () => {
  const bad = [
    [{ kind: 'local', baseUrl: 'http://10.0.0.5:11434/v1' }, /loopback/],
    [{ kind: 'local', baseUrl: 'http://models.example.com/v1' }, /loopback/],
    [{ kind: 'free-tier', baseUrl: 'http://free.provider.example/v1' }, /https/],
    [{ baseUrl: 'https://free.provider.example/v1' }, /kind/],
    [{ kind: 'proxy', baseUrl: 'https://free.provider.example/v1' }, /kind/],
    [{ kind: 'free-tier', baseUrl: 'https://user:pw@free.provider.example/v1' }, /credentials/],
    [{ kind: 'free-tier', baseUrl: 'https://free.provider.example/v1?key=abc' }, /query/],
    [{ kind: 'free-tier', baseUrl: 'https://free.provider.example/v1', headers: { 'x-api-key': 'abc' } }, /credential/],
    [{ kind: 'free-tier', baseUrl: 'https://free.provider.example/v1', apiKeyEnv: 'not a name' }, /apiKeyEnv/],
  ]
  for (const [e, re] of bad) assert.throws(() => G.withModelQuotaFallback(PRIMARY, [e]), re, JSON.stringify(e))
  assert.throws(() => G.withModelQuotaFallback(PRIMARY, [{ ...FREE, baseUrl: 'https://api.primary.example/v2' }]), /own origin/, 'no key rotation against the primary provider')
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) assert.doesNotThrow(() => G.validateFallbackEndpoint({ kind: 'local', baseUrl: `http://${host}:1234/v1` }))
})

test('parseModelFallbackConfig validates a config file and refuses inline keys', () => {
  const cfg = G.parseModelFallbackConfig({ schema: 1, fallbacks: [LOCAL, FREE] })
  assert.equal(cfg.fallbacks.length, 2)
  assert.throws(() => G.parseModelFallbackConfig({ fallbacks: [{ ...FREE, apiKey: 'x' }] }), /inline apiKey/)
  assert.throws(() => G.parseModelFallbackConfig({}), /array/)
})
