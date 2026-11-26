#!/usr/bin/env node
// Least-privilege scoped sub-key delegation, with a policy guard and offline receipt verification.
//
//   1. Mint a sub-key from your key (POST /v1/keys/delegate): only the policy guard is allowed, a hard cap of 5 units,
//      and it expires in 5 minutes. The sub-key is shown once and only its hash is stored.
//   2. With the sub-key, ask the guard about an action (POST /v1/guard/eval). Only the payload's SHA-256 is sent; the
//      answer is an Ed25519-signed pass that is checked locally against the published key set.
//   3. With the sub-key, try a route outside its scope (the sandbox): it is refused.
//   4. Revoke the sub-key (DELETE /v1/keys/delegate/:key_id): unspent units return to your key.
//
//   node examples/scoped-subkey-guard.mjs
//
// Key: CAELARA_API_KEY, or the key saved by `npx -y @caelaralabs/mcp init`. Sub-keys are minted from a ck_edge_
// or ck_pass_ key. Zero dependencies, Node 18 or newer.
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { call, mask, NO_KEY, resolveKey } from './key.mjs'
import { fetchKeys, tamper, verifyReceipt } from './verify-receipt-offline.mjs'

export const ACTION = { action_type: 'ticket.close', payload: JSON.stringify({ ticket: 4211, status: 'closed', note: 'Resolved by the agent' }) }
export const POLICY = {
  rules: [
    { id: 'tickets-only', path: 'action_type', op: 'starts_with', value: 'ticket.' },
    { id: 'small-cap', path: 'spend_cap_egu', op: 'lte', value: 5 },
  ],
  on_fail: 'block',
}

const sha256 = (s) => createHash('sha256').update(s).digest('hex')

export async function run({ key, fetcher = fetch, keys } = {}) {
  const steps = {}
  const mint = await call(fetcher, 'POST', '/v1/keys/delegate', key, { max_egu: 5, ttl_seconds: 300, allowed_suites: ['guard'] })
  if (!mint.ok) return { ok: false, step: 'mint', status: mint.status, error: mint.body.error, message: mint.body.message }
  const sub = mint.body.key
  steps.mint = { key_id: mint.body.key_id, masked: mask(sub), max_egu: mint.body.max_egu, allowed_suites: mint.body.allowed_suites, expires_at: mint.body.expires_at }
  try {
    const guard = await call(fetcher, 'POST', '/v1/guard/eval', sub, { action_type: ACTION.action_type, payload_sha256: sha256(ACTION.payload), spend_cap_egu: 5, policy: POLICY })
    if (!guard.ok) return { ok: false, step: 'guard', status: guard.status, error: guard.body.error, message: guard.body.message, steps }
    const set = keys ?? (await fetchKeys(fetcher))
    const v = verifyReceipt(guard.body.signed_pass, set)
    steps.guard = { verdict: guard.body.verdict, valid: v.valid, kid: v.kid, bound: v.claims?.sub === sha256(ACTION.payload), tamperRejected: !verifyReceipt(tamper(guard.body.signed_pass), set).valid }
    const outside = await call(fetcher, 'POST', '/v1/sandbox/eval', sub, { runtime: 'js', code: '1 + 1' })
    steps.outside = { status: outside.status, refused: outside.status === 403, error: outside.body.error }
  } finally {
    const revoke = await call(fetcher, 'DELETE', `/v1/keys/delegate/${encodeURIComponent(mint.body.key_id)}`, key)
    steps.revoke = { status: revoke.status, ok: revoke.ok }
  }
  const passed = steps.guard?.valid && steps.guard?.tamperRejected && steps.outside?.refused && steps.revoke.ok
  return { ok: true, passed: !!passed, steps }
}

async function main() {
  const key = resolveKey()
  if (!key) { console.log(NO_KEY); process.exitCode = 2; return }
  const r = await run({ key })
  if (!r.ok) {
    const hint = r.error === 'ERR_PARENT_NOT_METERED' ? ' Sub-keys are minted from a ck_edge_ or ck_pass_ key: set CAELARA_API_KEY to one.' : ''
    console.log(`${r.step} failed (HTTP ${r.status}): ${String(r.message || r.error || 'no detail').replace(/\.$/, '')}.${hint}`)
    process.exitCode = 1
    return
  }
  const s = r.steps
  console.log(`sub-key     ${s.mint.masked} (${s.mint.key_id}) · scope ${s.mint.allowed_suites.join(', ')} · cap ${s.mint.max_egu} · expires ${new Date(s.mint.expires_at).toISOString()}`)
  console.log(`guard       ${String(s.guard.verdict).toUpperCase()} · signed pass ${s.guard.valid ? `VALID, checked locally against ${s.guard.kid}` : 'NOT VALID'}${s.guard.bound ? ' · bound to this payload hash' : ''}`)
  console.log(`tamper      ${s.guard.tamperRejected ? 'one changed character is rejected' : 'NOT rejected'}`)
  console.log(`out of scope ${s.outside.refused ? `refused (${s.outside.error})` : `not refused (HTTP ${s.outside.status})`}`)
  console.log(`revoke      ${s.revoke.ok ? 'done: unspent units returned' : `HTTP ${s.revoke.status}`}`)
  process.exitCode = r.passed ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exitCode = 1 })
}
