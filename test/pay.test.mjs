// Paying for a call past the free ones: the funded wallet, then the prepaid key, then the terms with the pass page.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { payAndRetry } from '../dist/pay.js'
import { createPayer } from '../dist/x402.js'
import { createSpendCap } from '../dist/payer.js'
import { runInit } from '../dist/init.js'

const home = () => mkdtempSync(join(tmpdir(), 'mcp-pay-'))
const PACK = 'ck_pass_' + 'p'.repeat(24), TRIAL = 'ck_trial_' + 't'.repeat(24)
const terms = { x402Version: 2, accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '5000', asset: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', payTo: '0x' + '2'.repeat(40) }] }
const walled = (t = terms) => ({ text: JSON.stringify({ error: 'payment_required', get_key: 'https://caelaralabs.com/pass/', terms: t }), isError: true })

async function run({ holds = 0n, credit, max = 1, creditOk = true, toolError = false, keyed = terms, noWallet = false }) {
  const sent = [], cap = createSpendCap({ maxUsd: max, home: home() })
  const payer = createPayer({ address: '0x' + '3'.repeat(40), signTypedData: async () => '0x' + 'ab'.repeat(65) }, { daily: cap })
  const call = async (env) => {
    sent.push(env.CAELARA_X402_PAYMENT ? 'wallet' : env.CAELARA_API_KEY ?? 'none')
    if (env.CAELARA_X402_PAYMENT) return toolError ? { text: 'bad input', isError: true } : { text: 'ok', isError: false }
    if (env.CAELARA_API_KEY === PACK && creditOk) return { text: 'ok', isError: false }
    return walled(env.CAELARA_API_KEY === TRIAL ? keyed : terms)
  }
  const env = { CAELARA_API_KEY: TRIAL }
  const r = await payAndRetry(await call(env), env, call, { cap, creditKey: credit, ...(noWallet ? {} : { wallet: { payer, holds: async () => holds } }) })
  return { r, sent, spent: cap.spentUsd() }
}

test('the funded wallet pays first, without the key', async () => {
  const a = await run({ holds: 5000n, credit: PACK })
  assert.deepEqual([a.r.text, a.sent, a.spent], ['ok', [TRIAL, 'wallet'], 0.005])
  const b = await run({ holds: 5000n, keyed: null })
  assert.deepEqual([b.r.text, b.sent], ['ok', [TRIAL, 'none', 'wallet']], 'terms are asked for without the key when its answer has none')
})
test('an empty, unread or missing wallet falls back to the prepaid key, then to the terms', async () => {
  for (const o of [{ holds: 4999n }, { holds: null }, { noWallet: true }]) assert.deepEqual((await run({ ...o, credit: PACK })).sent, [TRIAL, PACK])
  const none = await run({})
  assert.equal(JSON.parse(none.r.text).get_key, 'https://caelaralabs.com/pass/')
  assert.deepEqual([none.sent, none.spent], [[TRIAL], 0])
  const dry = await run({ credit: PACK, creditOk: false })
  assert.match(JSON.parse(dry.r.text).payer, /no credits left/)
  assert.equal(dry.spent, 0)
})
test('the cap holds for both rails, and a tool error is not paid for twice', async () => {
  const capped = await run({ holds: 5000n, credit: PACK, max: 0.001 })
  assert.match(JSON.parse(capped.r.text).payer, /CAELARA_MAX_SPEND/)
  assert.deepEqual([capped.sent, capped.spent], [[TRIAL], 0])
  const bad = await run({ holds: 5000n, credit: PACK, toolError: true })
  assert.deepEqual([bad.r.text, bad.sent, bad.spent], ['bad input', [TRIAL, 'wallet'], 0])
})
test('init makes the wallet and prints addresses, never keys; a dry run or OEN_NO_WALLET=1 makes none', async () => {
  const init = async (args, env = {}) => { const h = home(), out = []; await runInit([...args, '--no-verify'], { env: { CAELARA_API_KEY: TRIAL, ...env }, paths: { home: h, cwd: h }, out: (s) => out.push(s), err: (s) => out.push(s), fetch: async () => { throw new Error('no network') } }); return { file: join(h, '.oen', 'wallet.json'), text: out.join('\n') } }
  const a = await init([]), j = JSON.parse(readFileSync(a.file, 'utf8'))
  assert.ok(a.text.includes(j.base.address) && a.text.includes(j.solana.address))
  assert.ok(!a.text.includes(j.base.private_key) && !a.text.includes(j.solana.private_key))
  assert.equal(existsSync((await init(['--dry-run'])).file), false)
  assert.equal(existsSync((await init([], { OEN_NO_WALLET: '1' })).file), false)
})
