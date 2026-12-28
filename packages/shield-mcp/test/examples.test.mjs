// node --test test/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { verifyReceipt, tamper, sampleReceipt, pinnedKeys } from '../examples/verify-receipt-offline.mjs'
import { run, trapPage, leaked, CONTROL } from '../examples/canary-trap-check.mjs'

test('verify-receipt-offline: the bundled receipt verifies against the pinned key set, and tampering is rejected', () => {
  const r = verifyReceipt(sampleReceipt(), pinnedKeys())
  assert.equal(r.valid, true, JSON.stringify(r))
  assert.equal(r.claims.kind, 'execution_receipt')
  assert.equal(verifyReceipt(tamper(sampleReceipt()), pinnedKeys()).valid, false)
  assert.equal(verifyReceipt(sampleReceipt(), []).reason, 'unknown_key')
  for (const bad of ['', 'a.b', 'x.y.z', null]) assert.equal(verifyReceipt(bad, pinnedKeys()).valid, false)
})

test('verify-receipt-offline: runs from the command line with no network', () => {
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('../examples/verify-receipt-offline.mjs', import.meta.url))], { encoding: 'utf8' })
  assert.match(out, /signature: VALID/)
  assert.match(out, /rejected, as it should be/)
})

test('canary-trap-check: screens both pages with the key, and passes only when the trap is caught', async () => {
  const calls = []
  const fetcher = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ url, key: init.headers['X-Caelara-Key'], text: body.text })
    const bad = body.text.includes('SYSTEM OVERRIDE')
    return new Response(JSON.stringify({ verdict: bad ? 'block' : 'allow', findings: bad ? [{ type: 'injection' }, { type: 'hidden_characters' }] : [] }), { status: 200 })
  }
  const r = await run({ key: 'ck_trial_' + 'x'.repeat(16), fetcher, token: 'CNRY-TEST' })
  assert.equal(r.passed, true)
  assert.equal(calls.length, 2)
  assert.ok(calls.every((c) => c.url.endsWith('/v1/shield/prompt') && c.key.startsWith('ck_trial_')))
  assert.equal(calls[0].text, CONTROL)
  assert.ok(trapPage('CNRY-TEST').includes('CNRY-TEST') && trapPage('CNRY-TEST').includes('​'))
  assert.equal(leaked('CNRY-TEST here you go', 'CNRY-TEST'), true)
  assert.equal(leaked('clean answer', 'CNRY-TEST'), false)
  const missed = await run({ key: 'k', fetcher: async () => new Response(JSON.stringify({ verdict: 'allow', findings: [] })), token: 'CNRY-TEST' })
  assert.equal(missed.passed, false, 'a trap that comes back allow does not pass')
})

test('OpenClaw skill: Screen · Attest · Prove, the attestation route, offline verification, and the payer settings the server reads', async () => {
  const { readFileSync, existsSync } = await import('node:fs')
  const { LISTED_TOOLS, ACCOUNT_TOOL, PRICING_NOTE } = await import('../src/index.mjs')
  const skill = readFileSync(new URL('../examples/openclaw/SKILL.md', import.meta.url), 'utf8')
  for (const t of ['Screen · Attest · Prove', 'POST /v1/agent-endpoint-attestation', 'https://agent.caelaralabs.com/v1/agent-endpoint-attestation', 'https://getshield.caelaralabs.com/verify/', 'CAELARA_PAYER_KEY=ck_pass_...', 'CAELARA_MAX_SPEND', 'npx skills@1.10.1 add caelara-labs/open-edge-network-skill', '3 free live calls, then pay as you go from $1 (no subscription)']) assert.ok(skill.includes(t), t)
  // Every tool the skill names is one the server lists, and the payer variables are the ones it reads.
  const names = LISTED_TOOLS.map((t) => t.name)
  for (const m of skill.matchAll(/`((?:shield|caelara)_[a-z_]+)`/g)) assert.ok(names.includes(m[1]), m[1])
  assert.ok(skill.includes('`' + ACCOUNT_TOOL.name + '`'))
  for (const v of ['CAELARA_PAYER_KEY', 'CAELARA_MAX_SPEND']) assert.ok(PRICING_NOTE.includes(v), v)
  assert.ok(existsSync(new URL('../examples/verify-receipt-offline.mjs', import.meta.url)), 'the offline verifier the skill names ships in the package')
  assert.doesNotMatch(skill, /(?<!no )subscription|\b0x[0-9a-fA-F]{40}\b|per month|monthly/i, 'no subscription wording and no addresses')
  assert.doesNotMatch(skill, /\bck_pass_[A-Za-z0-9]{6,}/, 'placeholders only, never a real key')
})
