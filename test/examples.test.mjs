// node --test test/  (the examples need no build step)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { verifyReceipt, sampleReceipt, pinnedKeys, tamper } from '../examples/verify-receipt-offline.mjs'
import { run as sandbox, CODE } from '../examples/sandbox-and-receipt.mjs'
import { run as subkey, ACTION } from '../examples/scoped-subkey-guard.mjs'
import { resolveKey, mask } from '../examples/key.mjs'

const sha = (s) => createHash('sha256').update(s).digest('hex')
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const KEYS = [{ ...publicKey.export({ format: 'jwk' }), kid: 'test-1' }]
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jws = (claims) => {
  const h = b64u({ alg: 'EdDSA', typ: 'JWT', kid: 'test-1' }), p = b64u(claims)
  return `${h}.${p}.${sign(null, Buffer.from(`${h}.${p}`), privateKey).toString('base64url')}`
}
const reply = (status, body) => new Response(JSON.stringify(body), { status })
const PARENT = ['ck', 'edge', 'p'.repeat(20)].join('_')
const SUB = ['ck', 'edge', 'sub', 's'.repeat(24)].join('_')

test('the bundled sample receipt verifies offline and the command-line verifier needs no network', () => {
  assert.equal(verifyReceipt(sampleReceipt(), pinnedKeys()).valid, true)
  assert.equal(verifyReceipt(tamper(sampleReceipt()), pinnedKeys()).valid, false)
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('../examples/verify-receipt-offline.mjs', import.meta.url))], { encoding: 'utf8' })
  assert.match(out, /signature: VALID/)
})

test('sandbox-and-receipt: two identical runs, a receipt bound to the code, verified locally, tampering rejected', async () => {
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    return reply(200, { result: 'A-09,A-17', exit_code: 0, duration_ms: 0, receipt_hash: 'r'.repeat(64), execution_receipt: jws({ kind: 'execution_receipt', code_sha256: sha(CODE), result_sha256: sha('"A-09,A-17"'), iat: 1 }) })
  }
  const r = await sandbox({ key: PARENT, fetcher, keys: KEYS })
  assert.equal(r.ok, true)
  assert.ok(r.valid && r.deterministic && r.boundToCode && r.tamperRejected, JSON.stringify(r))
  assert.equal(calls.length, 2)
  assert.ok(calls.every((c) => c.url.endsWith('/v1/sandbox/eval') && c.body.runtime === 'js' && c.body.code === CODE))
  const bad = await sandbox({ key: PARENT, fetcher: async () => reply(401, { error: 'key_required' }), keys: KEYS })
  assert.equal(bad.ok, false)
})

test('scoped-subkey-guard: mint, guard with the sub-key, refused outside scope, always revoked, sub-key never exposed', async () => {
  const calls = []
  const fetcher = async (url, init) => {
    const u = String(url), key = init.headers['X-Caelara-Key'], body = init.body ? JSON.parse(init.body) : null
    calls.push({ u, method: init.method, key, body })
    if (u.endsWith('/v1/keys/delegate') && init.method === 'POST') return reply(200, { key: SUB, key_id: 'dk_test', max_egu: 5, allowed_suites: ['guard'], expires_at: Date.now() + 300_000 })
    if (u.endsWith('/v1/guard/eval')) return reply(200, { verdict: 'allow', signed_pass: jws({ kind: 'guard_pass', sub: body.payload_sha256, verdict: 'allow', exp: Math.floor(Date.now() / 1000) + 60 }) })
    if (u.endsWith('/v1/sandbox/eval')) return reply(403, { error: 'ERR_SUITE_NOT_ALLOWED' })
    if (init.method === 'DELETE') return reply(200, { revoked: true })
    return reply(404, {})
  }
  const r = await subkey({ key: PARENT, fetcher, keys: KEYS })
  assert.equal(r.passed, true, JSON.stringify(r))
  assert.deepEqual(calls.map((c) => [c.method, c.u.replace(/^https:\/\/[^/]+/, ''), c.key === SUB ? 'sub' : 'parent']), [
    ['POST', '/v1/keys/delegate', 'parent'], ['POST', '/v1/guard/eval', 'sub'], ['POST', '/v1/sandbox/eval', 'sub'], ['DELETE', '/v1/keys/delegate/dk_test', 'parent'],
  ])
  const guard = calls[1].body
  assert.equal(guard.payload_sha256, sha(ACTION.payload)); assert.ok(!JSON.stringify(guard).includes('Resolved by the agent'), 'the payload never leaves')
  assert.equal(r.steps.guard.bound, true)
  assert.ok(!JSON.stringify(r).includes(SUB), 'the sub-key is only reported masked')
  // a failure after minting still revokes
  const failing = []
  await subkey({ key: PARENT, keys: KEYS, fetcher: async (url, init) => { failing.push(init.method); if (init.method === 'POST' && String(url).endsWith('/delegate')) return reply(200, { key: SUB, key_id: 'dk_x', allowed_suites: ['guard'] }); if (init.method === 'DELETE') return reply(200, {}); throw new Error('network down') } }).catch(() => {})
  assert.equal(failing.at(-1), 'DELETE')
})

test('key resolution prefers CAELARA_API_KEY and masks keys', () => {
  assert.equal(resolveKey({ CAELARA_API_KEY: PARENT }, 'D:/nonexistent-home'), PARENT)
  assert.equal(resolveKey({}, 'D:/nonexistent-home'), null)
  assert.ok(!mask(PARENT).includes('p'.repeat(10)))
})

test('osint oracle example: the bundled real receipt verifies offline, its Merkle root recomputes, tampering is caught', async () => {
  const { checkIntel, merkleRoot, sampleIntel, run } = await import('../examples/osint-oracle-and-screen.mjs')
  const s = sampleIntel()
  const r = checkIntel(s, pinnedKeys())
  assert.deepEqual([r.signature, r.root_recomputed, r.receipt_names_root, r.receipt_names_observation, r.receipt_names_prev], [true, true, true, true, true])
  assert.equal(r.claims.kind, 'oen_intel')
  assert.equal(merkleRoot(s.chain.leaves), s.headers['X-OEN-Merkle-Root'])
  assert.equal(checkIntel({ ...s, receipt: tamper(s.receipt) }, pinnedKeys()).signature, false)
  assert.equal(checkIntel({ ...s, chain: { leaves: [...s.chain.leaves.slice(0, 4), 'ts=2026-12-03T14:16:07Z'] } }, pinnedKeys()).root_recomputed, false, 'one changed leaf changes the root')
  assert.ok(!/ck_[a-z]+_[A-Za-z0-9]/.test(JSON.stringify(s)), 'no key in the fixture')
  const offline = await run(undefined, { key: null })
  assert.equal(offline.mode, 'offline')
  assert.equal(offline.signature, true)
})
