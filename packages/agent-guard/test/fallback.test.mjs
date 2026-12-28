// Backup routing: fail over to compat.caelaralabs.com only on 429/502/503/504, only for retry-safe requests that map to a
// compatibility route, one hop at most, never leaking the primary credential.  Runs against dist (npm run build first).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import * as G from '../dist/esm/index.js'

const PRIMARY = 'https://api.provider.example'
const json = (b, status = 200, headers = {}) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json', ...headers } })

// primary: status or function for the primary host; fallback: response or function for compat.caelaralabs.com.
function rig({ primary, fallback = () => json({ success: true, via: 'caelara' }) }) {
  const calls = []
  const f = async (url, init = {}) => {
    const u = new URL(url)
    const h = new Headers(init.headers)
    const body = init.body === undefined || init.body === null ? null : typeof init.body === 'string' ? init.body : init.body instanceof ReadableStream ? '[stream]' : Buffer.from(init.body).toString()
    calls.push({ url: u, method: init.method ?? 'GET', headers: h, body })
    if (u.host === 'compat.caelaralabs.com') return typeof fallback === 'function' ? fallback(u, init) : fallback
    return typeof primary === 'function' ? primary(u, init) : json({ error: 'upstream' }, primary, { 'retry-after': '7', 'x-provider': 'p' })
  }
  return { f, calls }
}
const KEY = 'ck_live_' + 'a'.repeat(32)

test('exports the helper, the status list, the header name and the compatibility routes', () => {
  assert.equal(typeof G.withCaelaraFallback, 'function')
  assert.deepEqual([...G.FALLBACK_STATUSES], [429, 502, 503, 504])
  assert.equal(G.ROUTED_FALLBACK_HEADER, 'x-caelara-routed-fallback')
  assert.deepEqual(G.COMPAT_ROUTES.map((r) => r.path), ['/v1/scrape', '/v1/email-verifier', '/v1/company/find', '/v1/seo/audit', '/v1/token/audit', '/v1/wallet/portfolio', '/v1/document/extract', '/v1/compliance/entity'])
  const C = createRequire(import.meta.url)('../dist/cjs/index.js')
  assert.equal(typeof C.withCaelaraFallback, 'function', 'CommonJS build exports it too')
})

for (const status of [429, 502, 503, 504]) {
  test(`a GET answered ${status} fails over once, with the query preserved and the response marked`, async () => {
    const { f, calls } = rig({ primary: status })
    const res = await G.withCaelaraFallback(f, { apiKey: KEY })(`${PRIMARY}/v1/email-verifier?email=a%40b.co`, { headers: { Authorization: 'Bearer PRIMARY_SECRET', Accept: 'application/json' } })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-caelara-routed-fallback'), 'true')
    assert.deepEqual(await res.json(), { success: true, via: 'caelara' })
    assert.equal(calls.length, 2)
    const fb = calls[1]
    assert.equal(fb.url.toString(), 'https://compat.caelaralabs.com/v1/email-verifier?email=a%40b.co')
    assert.equal(fb.method, 'GET')
    assert.equal(fb.headers.get('x-caelara-key'), KEY)
    assert.equal(fb.headers.get('authorization'), null, 'the primary credential is never sent to Caelara')
    assert.equal(fb.headers.get('accept'), 'application/json', 'ordinary headers are preserved')
    assert.equal(fb.headers.get('x-caelara-routed-fallback'), 'true', 'the forwarded request is marked')
  })
}

test('statuses outside 429/502/503/504 are returned untouched', async () => {
  for (const status of [200, 400, 401, 402, 404, 500, 501]) {
    const { f, calls } = rig({ primary: status })
    const res = await G.withCaelaraFallback(f, { apiKey: KEY })(`${PRIMARY}/v1/seo/audit?url=https%3A%2F%2Fa.co`)
    assert.equal(res.status, status); assert.equal(calls.length, 1, `status ${status}`)
    assert.equal(res.headers.get('x-caelara-routed-fallback'), null)
  }
})

test('a POST without Idempotency-Key is never replayed; with one it fails over with the same body', async () => {
  const body = JSON.stringify({ url: 'https://example.com' })
  const unsafe = rig({ primary: 503 })
  const r1 = await G.withCaelaraFallback(unsafe.f, { apiKey: KEY })(`${PRIMARY}/v1/scrape`, { method: 'POST', body, headers: { 'content-type': 'application/json' } })
  assert.equal(r1.status, 503); assert.equal(unsafe.calls.length, 1, 'no automatic replay of a mutation')
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    const u = rig({ primary: 503 })
    await G.withCaelaraFallback(u.f, { apiKey: KEY })(`${PRIMARY}/v1/scrape`, { method, body })
    assert.equal(u.calls.length, 1, method)
  }
  const safe = rig({ primary: 503 })
  const r2 = await G.withCaelaraFallback(safe.f, { apiKey: KEY })(`${PRIMARY}/v1/scrape`, { method: 'POST', body, headers: { 'content-type': 'application/json', 'Idempotency-Key': 'job-42' } })
  assert.equal(r2.status, 200); assert.equal(r2.headers.get('x-caelara-routed-fallback'), 'true')
  assert.equal(safe.calls[1].method, 'POST'); assert.equal(safe.calls[1].body, body, 'the body is preserved')
  assert.equal(safe.calls[1].headers.get('idempotency-key'), 'job-42')
  assert.equal(safe.calls[0].body, body, 'the primary still receives the full body')
})

test('one hop only: a marked request, or one already aimed at the fallback host, never fails over again', async () => {
  const marked = rig({ primary: 429 })
  const r = await G.withCaelaraFallback(marked.f, { apiKey: KEY })(`${PRIMARY}/v1/company/find?domain=a.co`, { headers: { 'x-caelara-routed-fallback': 'true' } })
  assert.equal(r.status, 429); assert.equal(marked.calls.length, 1)
  const loop = rig({ primary: 429, fallback: () => json({ error: 'busy' }, 429) })
  const r2 = await G.withCaelaraFallback(loop.f, { apiKey: KEY })('https://compat.caelaralabs.com/v1/company/find?domain=a.co')
  assert.equal(r2.status, 429); assert.equal(loop.calls.length, 1, 'no self-loop')
  const once = rig({ primary: 503, fallback: () => json({ error: 'down' }, 503) })
  await G.withCaelaraFallback(once.f, { apiKey: KEY })(`${PRIMARY}/v1/token/audit?address=x`)
  assert.equal(once.calls.length, 2, 'exactly one fallback attempt, never a chain')
})

test('if the fallback fails, the original upstream response comes back intact', async () => {
  for (const fallback of [() => json({ error: 'pay' }, 402), () => json({ error: 'down' }, 503), () => { throw new Error('offline') }]) {
    const { f } = rig({ primary: 429, fallback })
    const res = await G.withCaelaraFallback(f, { apiKey: KEY })(`${PRIMARY}/v1/wallet/portfolio?address=x`)
    assert.equal(res.status, 429); assert.equal(res.headers.get('retry-after'), '7'); assert.equal(res.headers.get('x-provider'), 'p')
    assert.equal(res.headers.get('x-caelara-routed-fallback'), null)
    assert.deepEqual(await res.json(), { error: 'upstream' })
  }
})

test('unknown routes never fail over; explicit route mappings must target a compatibility route', async () => {
  const unknown = rig({ primary: 503 })
  const r = await G.withCaelaraFallback(unknown.f, { apiKey: KEY })(`${PRIMARY}/v2/something-else`)
  assert.equal(r.status, 503); assert.equal(unknown.calls.length, 1)
  const mapped = rig({ primary: 503 })
  const r2 = await G.withCaelaraFallback(mapped.f, { apiKey: KEY, routes: { '/api/v3/verify': '/v1/email-verifier' } })(`${PRIMARY}/api/v3/verify?email=a%40b.co`)
  assert.equal(r2.status, 200); assert.equal(mapped.calls[1].url.pathname, '/v1/email-verifier')
  const bad = rig({ primary: 503 })
  await G.withCaelaraFallback(bad.f, { apiKey: KEY, routes: { '/api/x': '/v1/not-a-route' } })(`${PRIMARY}/api/x`)
  assert.equal(bad.calls.length, 1)
  const wrongMethod = rig({ primary: 503 })
  await G.withCaelaraFallback(wrongMethod.f, { apiKey: KEY })(`${PRIMARY}/v1/email-verifier`, { method: 'POST', body: '{}', headers: { 'Idempotency-Key': 'k' } })
  assert.equal(wrongMethod.calls.length, 1, 'the method must match the compatibility route')
})

test('network errors fail over only for retry-safe requests; otherwise the error is thrown unchanged', async () => {
  const boom = new Error('ECONNRESET')
  const safe = rig({ primary: () => { throw boom } })
  const r = await G.withCaelaraFallback(safe.f, { apiKey: KEY })(`${PRIMARY}/v1/seo/audit?url=x`)
  assert.equal(r.status, 200); assert.equal(r.headers.get('x-caelara-routed-fallback'), 'true')
  const unsafe = rig({ primary: () => { throw boom } })
  await assert.rejects(G.withCaelaraFallback(unsafe.f, { apiKey: KEY })(`${PRIMARY}/v1/scrape`, { method: 'POST', body: '{}' }), (e) => e === boom)
  const both = rig({ primary: () => { throw boom }, fallback: () => { throw new Error('also down') } })
  await assert.rejects(G.withCaelaraFallback(both.f, { apiKey: KEY })(`${PRIMARY}/v1/seo/audit?url=x`), (e) => e === boom, 'the original error is kept')
})

test('the Caelara credential comes from the options, the caller headers or the environment; other secrets are dropped', async () => {
  const { f, calls } = rig({ primary: 429 })
  const prev = process.env.CAELARA_API_KEY
  process.env.CAELARA_API_KEY = 'ck_trial_envkey1234'
  try {
    await G.withCaelaraFallback(f)(`${PRIMARY}/v1/compliance/entity?name=Acme`, { headers: { 'X-API-Key': 'PRIMARY', Cookie: 's=1', 'X-Session-Token': 't', 'X-PAYMENT': 'signed' } })
  } finally {
    if (prev === undefined) delete process.env.CAELARA_API_KEY; else process.env.CAELARA_API_KEY = prev
  }
  const h = calls[1].headers
  assert.equal(h.get('x-caelara-key'), 'ck_trial_envkey1234'); assert.equal(h.get('x-payment'), 'signed')
  for (const n of ['x-api-key', 'cookie', 'x-session-token', 'authorization']) assert.equal(h.get(n), null, n)
})

test('a streamed body that cannot be replayed is never re-sent', async () => {
  const { f, calls } = rig({ primary: 503 })
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{}')); c.close() } })
  const res = await G.withCaelaraFallback(f, { apiKey: KEY })(`${PRIMARY}/v1/document/extract`, { method: 'POST', body: stream, duplex: 'half', headers: { 'Idempotency-Key': 'k' } })
  assert.equal(res.status, 503); assert.equal(calls.length, 1)
})
