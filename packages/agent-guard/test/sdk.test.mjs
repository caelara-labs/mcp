// Tests run against the built dist (run `npm run build` first).  node --test test/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import * as G from '../dist/esm/index.js'

const require = createRequire(import.meta.url)
const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } })

function mock(reply) {
  const calls = []
  const f = async (url, init) => {
    calls.push({ url: new URL(url), init, body: init.body ? JSON.parse(init.body) : null })
    return typeof reply === 'function' ? reply(new URL(url), init) : reply
  }
  return { f, calls }
}

const X402 = { x402Version: 1, error: 'X-PAYMENT header is required', accepts: [{ scheme: 'exact', network: 'base', maxAmountRequired: '25000', resource: 'https://agent.caelaralabs.com/v1/agent-input-firewall', payTo: '0xabc', asset: '0xusdc' }] }

test('each function calls the right endpoint, method and body, with the documented headers', async () => {
  const opts = (f) => ({ apiKey: 'ck_test_1', payment: 'signed-payment', fetch: f })
  const cases = [
    [() => G.sanitizeInput, ['hello', {}], 'POST', 'agent.caelaralabs.com', '/v1/agent-input-firewall', { text: 'hello' }, { verdict: 'allow', risk_score: 0, injection_matches: [], pii_findings: [], sanitized_text: 'hello', tokens_estimate: 2 }],
    [() => G.sanitizeInput, ['hello', { redactPII: false }], 'POST', 'agent.caelaralabs.com', '/v1/agent-input-firewall', { text: 'hello', redact_pii: false }, { verdict: 'allow' }],
    [() => G.scanPromptInjection, ['hi', {}], 'POST', 'agent.caelaralabs.com', '/v1/prompt-injection-scanner', { text: 'hi' }, { risk_score: 0, verdict: 'allow', matches: [] }],
    [() => G.validateOutput, ['{"a":1}', { schema: { type: 'object' }, source: 'src' }], 'POST', 'agent.caelaralabs.com', '/v1/agent-output-validator', { output: '{"a":1}', schema: { type: 'object' }, source: 'src' }, { verdict: 'pass' }],
    [() => G.validateOutput, ['x', {}], 'POST', 'agent.caelaralabs.com', '/v1/agent-output-validator', { output: 'x' }, { verdict: 'fail' }],
    [() => G.redactPII, ['a@b.co', {}], 'POST', 'agent.caelaralabs.com', '/v1/pii-redactor', { text: 'a@b.co' }, { redacted: '[REDACTED_EMAIL]', findings: [{ type: 'email', count: 1 }], total: 1 }],
  ]
  for (const [fn, [arg, extra], method, host, path, body, reply] of cases) {
    const { f, calls } = mock(json(reply))
    const r = await fn()(arg, { ...opts(f), ...extra })
    assert.deepEqual(r, reply)
    const c = calls[0]
    assert.equal(c.init.method, method)
    assert.equal(c.url.host, host)
    assert.equal(c.url.pathname, path)
    assert.deepEqual(c.body, body)
    assert.equal(c.init.headers['X-Caelara-Key'], 'ck_test_1')
    assert.equal(c.init.headers['X-PAYMENT'], 'signed-payment')
    assert.equal(c.init.headers['User-Agent'], 'CaelaraLabs-Engine/1.0')
    assert.equal(c.init.headers['Content-Type'], 'application/json')
    assert.ok(c.init.signal instanceof AbortSignal)
  }
  const { f, calls } = mock(json({ domain: 'example.com', partial: false, trust_score: 80, verdict: 'trusted', email_auth: {}, certificates: {}, security_headers: {}, flags: [] }))
  const d = await G.checkDomainTrust('example.com', opts(f))
  assert.equal(d.verdict, 'trusted')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].url.toString(), 'https://compliance.caelaralabs.com/v1/domain-trust-composite?domain=example.com')
  assert.equal(calls[0].init.body, undefined)
})

test('no key and no payment: no auth headers are sent', async () => {
  const { f, calls } = mock(json({ risk_score: 0, verdict: 'allow', matches: [] }))
  const saved = { k: process.env.CAELARA_API_KEY, p: process.env.CAELARA_X402_PAYMENT }
  delete process.env.CAELARA_API_KEY
  delete process.env.CAELARA_X402_PAYMENT
  try {
    await G.scanPromptInjection('x', { fetch: f })
  } finally {
    if (saved.k !== undefined) process.env.CAELARA_API_KEY = saved.k
    if (saved.p !== undefined) process.env.CAELARA_X402_PAYMENT = saved.p
  }
  assert.equal(calls[0].init.headers['X-Caelara-Key'], undefined)
  assert.equal(calls[0].init.headers['X-PAYMENT'], undefined)
})

test('402 becomes a CaelaraError with x402 terms and the three access options', async () => {
  const { f } = mock(json(X402, 402))
  const e = await G.sanitizeInput('x', { fetch: f }).then(() => null, (err) => err)
  assert.ok(e instanceof G.CaelaraError)
  assert.equal(e.status, 402)
  assert.equal(e.code, 'payment_required')
  assert.equal(e.isBilling, true)
  assert.equal(e.terms.priceUsdc, '0.025')
  assert.equal(e.terms.network, 'base')
  assert.match(e.guidance, /shield\/#trial/)
  assert.match(e.guidance, /caelaralabs\.com\/pass\//); assert.doesNotMatch(e.guidance, /rapidapi/i)
  assert.match(e.guidance, /CAELARA_X402_PAYMENT/)
  assert.match(e.guidance, /0\.025 USDC per call/)
})

test('429, 400, network failure, timeout and partial results', async () => {
  let e = await G.scanPromptInjection('x', { fetch: mock(json({ error: 'trial_key_busy', message: 'A trial key is limited to about one call per second. Retry in a moment.' }, 429)).f }).catch((x) => x)
  assert.equal(e.code, 'rate_limited'); assert.equal(e.isBilling, true); assert.match(e.guidance, /one call per second/)

  e = await G.redactPII('x', { fetch: mock(json({ error: 'text exceeds 200000 characters' }, 422)).f }).catch((x) => x)
  assert.equal(e.code, 'bad_request'); assert.equal(e.status, 422); assert.equal(e.isBilling, false); assert.equal(e.guidance, null)

  e = await G.redactPII('x', { fetch: async () => { throw new TypeError('fetch failed') } }).catch((x) => x)
  assert.equal(e.code, 'network_error'); assert.equal(e.status, 0)

  const alive = setTimeout(() => {}, 5000) // AbortSignal.timeout does not keep Node running on its own
  e = await G.redactPII('x', {
    timeoutMs: 20,
    fetch: (u, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason))),
  }).catch((x) => x)
  clearTimeout(alive)
  assert.equal(e.code, 'timeout')

  e = await G.scanPromptInjection('x', { fetch: mock(json({ partial: true, error: 'upstream_unavailable' })).f }).catch((x) => x)
  assert.equal(e.code, 'partial'); assert.match(e.message, /upstream_unavailable/)

  await assert.rejects(() => G.scanPromptInjection(42), TypeError)
})

test('CommonJS build exposes the same API', async () => {
  const C = require('../dist/cjs/index.js')
  assert.equal(C.VERSION, G.VERSION)
  for (const k of ['sanitizeInput', 'scanPromptInjection', 'validateOutput', 'redactPII', 'checkDomainTrust', 'CaelaraError', 'billingGuidance']) assert.equal(typeof C[k], 'function', k)
  const r = await C.redactPII('a@b.co', { apiKey: 'k', fetch: async () => json({ redacted: '[REDACTED_EMAIL]', findings: [], total: 1 }) })
  assert.equal(r.redacted, '[REDACTED_EMAIL]')
  const pkg = require('../package.json')
  assert.equal(pkg.exports['.'].require.default, './dist/cjs/index.js')
  assert.equal(pkg.exports['.'].import.default, './dist/esm/index.js')
  assert.equal(require('../dist/cjs/package.json').type, 'commonjs')
  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), [])
})
