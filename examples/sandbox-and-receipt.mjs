#!/usr/bin/env node
// Deterministic JavaScript sandbox with an offline-verifiable execution receipt.
//
//   1. Run the same code on the same input twice in the edge sandbox (POST /v1/sandbox/eval): no network, filesystem or
//      environment, 50 ms, 32 MB. Both runs return the same result and the same result hash.
//   2. Check the Ed25519 execution receipt locally against the published key set, and check that it is bound to this
//      exact code (code_sha256) and this exact result (result_sha256).
//   3. Change one character of the receipt: it no longer verifies.
//
//   node examples/sandbox-and-receipt.mjs
//
// Key: CAELARA_API_KEY, or the key saved by `npx -y @caelaralabs/mcp init`. Without a key it verifies the bundled sample
// receipt instead. Zero dependencies, Node 18 or newer.
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { call, NO_KEY, resolveKey } from './key.mjs'
import { fetchKeys, pinnedKeys, sampleReceipt, tamper, verifyReceipt } from './verify-receipt-offline.mjs'

export const CODE = 'input.orders.filter((o) => o.status === "shipped").map((o) => o.id).sort().join(",")'
export const INPUT = { orders: [{ id: 'A-17', status: 'shipped' }, { id: 'A-03', status: 'open' }, { id: 'A-09', status: 'shipped' }] }

const sha256 = (s) => createHash('sha256').update(s).digest('hex')

export async function run({ key, fetcher = fetch, keys } = {}) {
  const runs = []
  for (let i = 0; i < 2; i++) {
    const r = await call(fetcher, 'POST', '/v1/sandbox/eval', key, { runtime: 'js', code: CODE, input_json: INPUT })
    if (!r.ok) return { ok: false, status: r.status, error: r.body.message || r.body.error || `HTTP ${r.status}` }
    runs.push(r.body)
  }
  const set = keys ?? (await fetchKeys(fetcher))
  const checks = runs.map((b) => verifyReceipt(b.execution_receipt, set))
  const [a, b] = checks
  const deterministic = JSON.stringify(runs[0].result) === JSON.stringify(runs[1].result) && a.claims?.result_sha256 === b.claims?.result_sha256
  const boundToCode = checks.every((c) => c.claims?.code_sha256 === sha256(CODE))
  const tamperRejected = !verifyReceipt(tamper(runs[0].execution_receipt), set).valid
  return { ok: true, result: runs[0].result, exit_code: runs[0].exit_code, duration_ms: runs.map((r) => r.duration_ms), valid: checks.every((c) => c.valid), kid: a.kid, deterministic, boundToCode, tamperRejected, receipt_hash: runs[0].receipt_hash }
}

async function main() {
  const key = resolveKey()
  if (!key) {
    console.log(NO_KEY)
    console.log('Verifying the bundled sample receipt instead (a sandbox run of 1 + 1):')
    const r = verifyReceipt(sampleReceipt(), pinnedKeys())
    console.log(`signature   ${r.valid ? 'VALID' : 'NOT VALID'} · ${r.claims?.kind} · result_sha256 ${r.claims?.result_sha256?.slice(0, 16)}...`)
    console.log(`tamper      ${verifyReceipt(tamper(sampleReceipt()), pinnedKeys()).valid ? 'still valid (unexpected)' : 'rejected'}`)
    process.exitCode = r.valid ? 0 : 1
    return
  }
  const r = await run({ key })
  if (!r.ok) { console.log(`sandbox call failed: ${r.error}`); process.exitCode = 1; return }
  console.log(`code        ${CODE}`)
  console.log(`result      ${JSON.stringify(r.result)} (exit ${r.exit_code}, ${r.duration_ms.join(' and ')} ms)`)
  console.log(`same twice  ${r.deterministic ? 'yes: same result and result hash on both runs' : 'NO'}`)
  console.log(`signature   ${r.valid ? `VALID, checked locally against ${r.kid}` : 'NOT VALID'}`)
  console.log(`bound       ${r.boundToCode ? 'the receipt names the SHA-256 of this exact code' : 'NO'}`)
  console.log(`tamper      ${r.tamperRejected ? 'one changed character is rejected' : 'NOT rejected'}`)
  process.exitCode = r.valid && r.deterministic && r.boundToCode && r.tamperRejected ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exitCode = 1 })
}
