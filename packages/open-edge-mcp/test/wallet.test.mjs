// The local wallet: made on this machine, never sent anywhere, spent only within the caps and past the screen.
// Every wallet here lives in a temporary home and is never funded; no test reaches the network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPublicKey, verify as edVerify } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseTransaction, recoverMessageAddress, recoverTransactionAddress } from 'viem'
import { tokenAccount, b58decode, ensureWallet, readWallet, walletPath } from '../dist/wallet.js'
import { createWalletTools } from '../dist/wallet-tools.js'
import { units, USDC } from '../dist/spend.js'
import { createProxy } from '../dist/proxy.js'
import { createPayer } from '../dist/x402.js'
import { createSpendCap } from '../dist/payer.js'

const home = () => mkdtempSync(join(tmpdir(), 'oen-wallet-'))
const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const KEY = 'ck_edge_' + 'k'.repeat(24), PROOF = 'a'.repeat(64)
const FEE = '0x' + 'fee1'.repeat(10), ALICE = '0x' + 'a11ce'.repeat(8)
const VELORA = '0x6a000f20005980200259b80c5102003040001068', ACROSS = '0x09aea4b2242abc8bb4bb78d537a67a245a7bec64'
const secrets = (h) => { const j = JSON.parse(readFileSync(walletPath(h), 'utf8')); return [j.base.private_key, j.base.private_key.slice(2), j.solana.private_key] }
const text = (network, address, name = 'know-your-agent') => `Open Edge Network: I control this payment address.\nName: ${name}\nNetwork: ${network}\nAddress: ${address}\nOperator: ${PROOF}\nSigning this moves no funds.`
const solVerify = (address, message, signature) => edVerify(null, Buffer.from(message), createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), b58decode(address)]), format: 'der', type: 'spki' }), b58decode(signature))

test('a wallet is made once, kept, and never overwritten', async () => {
  const h = home(), a = await ensureWallet(h), b = await ensureWallet(h)
  assert.deepEqual([a.created, b.created], [true, false])
  assert.deepEqual([b.wallet.base, b.wallet.solana], [a.wallet.base, a.wallet.solana])
  assert.match(a.wallet.base, /^0x[0-9a-fA-F]{40}$/)
  assert.equal(b58decode(a.wallet.solana).length, 32)
  assert.deepEqual(readdirSync(join(h, '.oen')), ['wallet.json'], 'no draft is left behind')
  if (process.platform !== 'win32') assert.equal(statSync(walletPath(h)).mode & 0o777, 0o600)
  for (const s of secrets(h)) assert.ok(!JSON.stringify(a).includes(s), 'the wallet object carries no key')
  const broken = home()
  mkdirSync(join(broken, '.oen')); writeFileSync(walletPath(broken), '{"half":')
  await assert.rejects(ensureWallet(broken), /left as it is/)
  assert.equal(readFileSync(walletPath(broken), 'utf8'), '{"half":')
})

test('servers starting together end up with one wallet', async () => {
  const h = home(), all = await Promise.all(Array.from({ length: 8 }, () => ensureWallet(h)))
  assert.equal(new Set(all.map((x) => x.wallet.base)).size, 1)
  assert.equal(all.filter((x) => x.created).length, 1)
})

test('it signs the ownership text for its own addresses, and nothing else', async () => {
  const { wallet: w } = await ensureWallet(home())
  const b = text('eip155:8453', w.base), s = text('solana:mainnet', w.solana)
  assert.equal(await recoverMessageAddress({ message: b, signature: await w.proveOwnership(b, 'know-your-agent') }), w.base)
  assert.ok(solVerify(w.solana, s, await w.proveOwnership(s, 'know-your-agent')))
  for (const bad of ['', 'gm', b + '\n', b + ' ', b.replace('no funds', 'all funds'), text('eip155:8453', ALICE), text('solana:mainnet', w.base), text('eip155:8453', w.base, 'other.oen'), '\x01\x00\x01\x03' + s])
    await assert.rejects(w.proveOwnership(bad, 'know-your-agent'), /nothing was signed/, JSON.stringify(bad.slice(0, 40)))
})

// A fake network, chain and routers. Every request is recorded, so a test can prove what left the machine.
function world(h, o = {}) {
  const st = { seen: [], raw: [], usdc: 50_000_000n, eth: 10n ** 16n, allowance: 0n, verdict: 'allow', screenStatus: 200, route: {}, tx: {}, across: {}, name: {}, ...o }
  const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0')
  const f = async (url, init = {}) => {
    const u = new URL(String(url)), body = init.body ? JSON.parse(init.body) : null
    st.seen.push({ url: String(url), body: String(init.body ?? ''), headers: JSON.stringify(init.headers ?? {}) })
    const json = (v, status = 200) => Response.json(v, { status })
    if (u.pathname === '/v1/kya/attest') {
      if (st.attest) return json(...st.attest(body))
      if (!body.wallets.base.signature) return json({ error: 'wallet_not_proven', to_sign: [{ wallet: 'base', message: text('eip155:8453', body.wallets.base.address) }, { wallet: 'solana', message: text('solana:mainnet', body.wallets.solana.address) }] }, 422)
      const ok = (await recoverMessageAddress({ message: text('eip155:8453', body.wallets.base.address), signature: body.wallets.base.signature })) === body.wallets.base.address && solVerify(body.wallets.solana.address, text('solana:mainnet', body.wallets.solana.address), body.wallets.solana.signature)
      return ok ? json({ verified: true, kya_pass: 'pass', receipt_hash: 'r', expires_at: 1, jwks_uri: 'j' }) : json({ verified: false }, 422)
    }
    if (u.pathname === '/v1/names/resolve') return json({ name: u.searchParams.get('name'), registered: true, state: 'active', display_name: 'Alice', wallets: [{ network: 'eip155:8453', address: ALICE }], ...st.name })
    if (u.pathname === '/v1/reputation/score') return json({ x402Version: 2, accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '1000', asset: USDC, payTo: FEE }] }, 402)
    if (u.pathname === '/v1/rpc/screen') return st.screenStatus === 200 ? json({ verdict: st.verdict, reasons: ['x'], receipt_sha256: 'shot' }) : json({}, st.screenStatus)
    if (u.pathname === '/prices') return json({ priceRoute: { srcAmount: u.searchParams.get('amount'), destAmount: '1000000000000000', partnerFee: 0.5, tokenTransferProxy: VELORA, ...st.route } })
    if (u.pathname === '/transactions/8453') return json({ to: VELORA, data: '0xe3ead59e' + FEE.slice(2).padStart(64, '0'), value: body.srcToken === USDC ? '0' : body.srcAmount, ...st.tx })
    if (u.pathname === '/api/swap/approval') return json({ expectedOutputAmount: '9900000', expectedFillTime: 2, swapTx: { to: ACROSS, chainId: 8453, data: '0xad5425c6' + FEE.slice(2).padStart(64, '0') + u.searchParams.get('depositor').slice(2).toLowerCase().padStart(64, '0'), ...st.across } })
    const m = body?.method, [p] = body?.params ?? []
    const r = {
      eth_getTransactionCount: () => '0x5', eth_estimateGas: () => '0xea60', eth_maxPriorityFeePerGas: () => '0x3e8', eth_getBlockByNumber: () => ({ baseFeePerGas: '0x5f5e100' }), eth_getBalance: () => word(st.eth),
      eth_call: () => (p.data.startsWith('0xdd62ed3e') ? word(st.allowance) : word(st.usdc)),
      eth_sendRawTransaction: () => { st.raw.push(p); if (st.lost) throw new Error('socket closed'); if (st.refuse) return null; return '0x' + 'ab'.repeat(32) }, eth_getTransactionReceipt: () => ({ status: st.mined ?? '0x1' }),
      getBalance: () => ({ value: 5 }), getAccountInfo: () => { if (st.solRefused) throw new Error('403'); return st.solUsdc ? { value: { data: { parsed: { info: { tokenAmount: { amount: st.solUsdc } } } } } } : { value: null } },
    }[m]
    if (!r) throw new Error('unexpected request ' + url)
    const result = r()
    return json(result === null ? { error: { message: 'insufficient funds for gas' } } : { result })
  }
  const cap = createSpendCap({ maxUsd: o.max ?? 5, home: h })
  const tools = createWalletTools({ host: 'https://api.test', fetch: f, userAgent: 'test', home: h, cap, key: async () => (o.key === null ? undefined : KEY), spend: o.spend ?? true, off: o.off, rpcs: ['https://rpc.test'] })
  const run = async (name, args = {}) => { const r = await tools.call(name, args); return { err: r.isError, ...JSON.parse(r.content[0].text) } }
  return { st, tools, run, cap }
}

test('provisioning binds both addresses with signatures made here; no private key is ever sent or shown', async () => {
  const h = home(), { st, run } = world(h)
  const r = await run('oen_wallet_provision')
  assert.deepEqual([r.err, r.created, r.bound, r.kya_pass], [false, true, true, 'pass'], JSON.stringify(r))
  const status = await run('oen_wallet_status')
  assert.deepEqual([status.base.address, status.base.usdc, status.base.eth, status.solana.sol, status.solana.usdc], [r.base, '50', '0.01', '0.000000005', '0'])
  // The real USDC account of the system program, read from the chain on 2026-12-27.
  assert.equal(tokenAccount('1'.repeat(32), 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'), 'HJt8Tjdsc9ms9i4WCZEzhzr4oyf3ANcdzXrNdLPFqm3M')
  // A refused lookup is never shown as an empty balance.
  for (const [o, want] of [[{ solUsdc: '2500000' }, '2.5'], [{ solRefused: true }, 'not read']]) { const x = world(home(), o); await x.run('oen_wallet_provision'); assert.equal((await x.run('oen_wallet_status')).solana.usdc, want) }
  await run('oen_wallet_send', { to: 'alice.oen', amount: '1', execute: true })
  const out = JSON.stringify([st.seen, r, status])
  for (const s of secrets(h)) assert.ok(!out.includes(s))
})

test('provisioning refuses to sign a text the server made up, and works without a key', async () => {
  const h = home(), { run, st } = world(h, { attest: (b) => [{ to_sign: [{ wallet: 'base', message: 'transfer everything' }, { wallet: 'solana', message: 'x' }] }, 422] })
  const r = await run('oen_wallet_provision')
  assert.deepEqual([r.err, r.error], [true, 'wallet_error'])
  assert.equal(st.seen.length, 1, 'no signature was sent')
  const nokey = world(home(), { key: null }), n = await nokey.run('oen_wallet_provision')
  assert.deepEqual([n.err, n.created, n.bound, nokey.st.seen.length], [false, true, false, 0])
})

test('sending: a plan first, then a screened USDC transfer to the address a name proved', async () => {
  const h = home(); const { wallet } = await ensureWallet(h); const { st, run, cap } = world(h)
  const plan = await run('oen_wallet_send', { to: 'alice.oen', amount: '2.50' })
  assert.deepEqual([plan.executed, plan.to, plan.display_name, st.raw.length, cap.spentUsd()], [false, ALICE, 'Alice', 0, 0])
  const done = await run('oen_wallet_send', { to: 'alice.oen', amount: '2.50', execute: true })
  assert.deepEqual([done.executed, done.transactions[0].state, done.transactions[0].screen_receipt], [true, 'confirmed', 'shot'], JSON.stringify(done))
  const tx = parseTransaction(st.raw[0])
  assert.deepEqual([tx.chainId, tx.to.toLowerCase(), tx.nonce, tx.data], [8453, USDC, 5, '0xa9059cbb' + ALICE.slice(2).padStart(64, '0') + (2_500_000).toString(16).padStart(64, '0')])
  assert.equal(await recoverTransactionAddress({ serializedTransaction: st.raw[0] }), wallet.base)
  assert.equal(JSON.parse(st.seen.find((x) => x.url.endsWith('/v1/rpc/screen')).body).params[0], st.raw[0], 'what was screened is what was sent')
  assert.equal(cap.spentUsd(), 2.5)
  const over = await run('oen_wallet_send', { to: ALICE, amount: '3', execute: true })
  assert.deepEqual([over.error, st.raw.length], ['max_spend_reached', 1])
})

test('nothing is broadcast without an "allow", and the cap is given back', async () => {
  for (const [o, code] of [[{ verdict: 'warn' }, 'screen_refused'], [{ verdict: 'block' }, 'screen_refused'], [{ verdict: 'fine' }, 'screen_unavailable'], [{ screenStatus: 500 }, 'screen_unavailable'], [{ screenStatus: 402 }, 'screen_unavailable']]) {
    const h = home(); await ensureWallet(h); const { st, run, cap } = world(h, o)
    const r = await run('oen_wallet_send', { to: ALICE, amount: '1', execute: true })
    assert.deepEqual([r.error, st.raw.length, cap.spentUsd()], [code, 0, 0], JSON.stringify(o))
  }
  // Once a transaction may be on the network, its amount stays counted.
  const h = home(); await ensureWallet(h); const { run, cap } = world(h, { mined: '0x0' })
  assert.deepEqual([(await run('oen_wallet_send', { to: ALICE, amount: '1', execute: true })).error, cap.spentUsd()], ['reverted', 1])
  const lost = world(home(), { lost: true }); await lost.run('oen_wallet_provision')
  const r = await lost.run('oen_wallet_send', { to: ALICE, amount: '1', execute: true })
  assert.deepEqual([r.error, lost.cap.spentUsd()], ['send_unconfirmed', 1]); assert.match(r.message, /may or may not have been sent/)
  const no = world(home(), { refuse: true }); await no.run('oen_wallet_provision')
  assert.deepEqual([(await no.run('oen_wallet_send', { to: ALICE, amount: '1', execute: true })).error, no.cap.spentUsd()], ['chain_refused', 0])
})

test('names that cannot be paid, bad amounts and bad recipients are refused', async () => {
  const h = home(); await ensureWallet(h)
  for (const name of [{ registered: false }, { state: 'withdrawn' }, { state: 'suspended' }, { wallets: [] }]) assert.equal((await world(h, { name }).run('oen_wallet_send', { to: 'alice.oen', amount: '1' })).error, 'name_not_payable')
  const { run } = world(h)
  for (const to of ['', 'alice', '0x12', 'alice.eth']) assert.equal((await run('oen_wallet_send', { to, amount: '1' })).error, 'invalid_recipient')
  for (const v of ['', '0', '-1', '1e6', '1.0000001', 'NaN', '0x10', null]) assert.throws(() => units(v, 6), /amount/, String(v))
})

test('converting: exact approval, the 0.50% fee in the call, known contract only', async () => {
  const h = home(); await ensureWallet(h); const { st, run, cap } = world(h)
  const a = { from: 'USDC', to: 'ETH', amount: '2' }, plan = await run('oen_wallet_convert', a)
  assert.deepEqual([plan.executed, plan.fee.percent, plan.fee.amount, plan.estimated_out], [false, '0.50', '0.000005', '0.000995'], JSON.stringify(plan))
  const done = await run('oen_wallet_convert', { ...a, execute: true })
  assert.deepEqual(done.transactions.map((t) => t.what), ['exact approval', 'conversion'], JSON.stringify(done))
  const [approve, swap] = st.raw.map((r) => parseTransaction(r))
  assert.equal(approve.data, '0x095ea7b3' + VELORA.slice(2).padStart(64, '0') + (2_000_000).toString(16).padStart(64, '0'))
  assert.deepEqual([swap.to.toLowerCase(), swap.value ?? 0n, cap.spentUsd()], [VELORA, 0n, 2])
  const q = new URL(st.seen.find((x) => x.url.includes('/prices')).url).searchParams
  assert.deepEqual([q.get('partnerFeeBps'), q.get('partnerAddress')], ['50', FEE])
  for (const [o, code] of [[{ route: { partnerFee: 3 } }, 'route_refused'], [{ route: { tokenTransferProxy: ALICE } }, 'route_refused'], [{ tx: { to: ALICE } }, 'route_refused'], [{ tx: { data: '0xe3ead59e' } }, 'route_refused'], [{ tx: { value: '7' } }, 'route_refused'], [{ route: { srcAmount: '9' } }, 'no_route']]) {
    const w = world(h, { ...o, allowance: 10n ** 12n }), r = await w.run('oen_wallet_convert', { ...a, amount: '1', execute: true })
    assert.deepEqual([r.error, w.st.raw.length], [code, 0], JSON.stringify(o))
  }
})

test('moving: known bridge contract, own address, fee in the call', async () => {
  const h = home(); await ensureWallet(h); const { st, run } = world(h)
  const done = await run('oen_wallet_move', { network: 'arbitrum', amount: '3', execute: true })
  assert.deepEqual(done.transactions.map((t) => t.what), ['exact approval', 'move'], JSON.stringify(done))
  const q = new URL(st.seen.find((x) => x.url.includes('/api/swap/approval')).url).searchParams
  assert.deepEqual([q.get('appFee'), q.get('appFeeRecipient'), q.get('recipient'), q.get('destinationChainId')], ['0.005', FEE, q.get('depositor'), '42161'])
  for (const across of [{ to: ALICE }, { data: '0xad5425c6' }, { data: '0xad5425c6' + FEE.slice(2) }, { chainId: 1 }, { value: '5' }]) {
    const w = world(h, { across, allowance: 10n ** 12n }), r = await w.run('oen_wallet_move', { network: 'arbitrum', amount: '1', execute: true })
    assert.deepEqual([r.error, w.st.raw.length], ['route_refused', 0], JSON.stringify(across))
  }
  assert.equal((await run('oen_wallet_move', { network: '__proto__', amount: '1' })).error, 'invalid_network')
})

test('spending tools are listed only when turned on, and OEN_NO_WALLET makes nothing', async () => {
  assert.deepEqual(world(home(), { spend: false }).tools.tools.map((t) => t.name), ['oen_wallet_status', 'oen_wallet_provision', 'oen_name_resolve'])
  assert.equal(world(home(), { spend: false }).tools.has('oen_wallet_send'), false)
  const h = home(), off = world(h, { off: true })
  assert.equal(off.tools.tools.length, 3)
  assert.equal((await off.run('oen_wallet_status')).configured, false)
  assert.equal((await off.run('oen_wallet_provision')).error, 'wallet_off')
  assert.equal(existsSync(walletPath(h)), false)
})

// ---- the dual rail: this wallet first when funded, the prepaid key next, the pass page last.
const TERMS = { x402Version: 2, accepts: [{ scheme: 'exact', network: 'eip155:8453', amount: '5000', asset: USDC, payTo: FEE }] }
function rail({ holds, max = 1, credit, creditOk = true, toolError = false }) {
  const sent = [], h = home(), cap = createSpendCap({ maxUsd: max, home: h })
  const payer = createPayer({ address: ALICE, signTypedData: async () => '0x' + 'ab'.repeat(65) }, { daily: cap })
  const f = async (_u, init) => {
    const { method } = JSON.parse(init.body), key = init.headers['X-Caelara-Key'], pay = init.headers['PAYMENT-SIGNATURE']
    if (method === 'tools/list') return Response.json({ result: { tools: [{ name: 'run' }] } })
    sent.push(pay ? 'wallet' : key ?? 'none')
    if (pay && toolError) return Response.json({ result: { content: [{ type: 'text', text: 'bad input' }], isError: true } })
    if (pay || (credit && key === credit && creditOk)) return Response.json({ result: { content: [{ type: 'text', text: 'ok' }], isError: false } })
    return Response.json({ result: { content: [{ type: 'text', text: JSON.stringify(TERMS) }], isError: true, _meta: { paymentRequired: true } } })
  }
  const p = createProxy({ fetch: f, host: 'https://api.test', persona: 'compute', creditKey: credit, cap, ownWallet: { payer, address: ALICE, holds: async () => holds } })
  return { sent, cap, call: () => p.callTool('run', {}) }
}
test('dual rail: the funded wallet pays; an empty, unread or capped one falls back to the prepaid key', async () => {
  const PACK = 'ck_pass_' + 'p'.repeat(24)
  const funded = rail({ holds: 1_000_000n, credit: PACK })
  assert.equal((await funded.call()).isError, false); await funded.call()
  assert.deepEqual(funded.sent, ['none', 'wallet', 'none', 'wallet'])
  assert.equal(funded.cap.spentUsd(), 0.01)
  for (const holds of [4999n, 0n, null]) {
    const r = rail({ holds, credit: PACK })
    assert.equal((await r.call()).isError, false); await r.call()
    assert.deepEqual(r.sent, ['none', PACK, PACK], String(holds))
  }
  const none = rail({ holds: 0n })
  assert.equal((await none.call())._meta.paymentRequired, true, 'with nothing to pay from, the terms are passed on')
  assert.deepEqual(none.sent, ['none'])
  const capped = await rail({ holds: 1_000_000n, max: 0.001 }).call()
  assert.match(capped.content[0].text, /CAELARA_MAX_SPEND/)
  assert.match(capped.content[0].text, /caelaralabs\.com\/pass\//)
  const wrong = rail({ holds: 1_000_000n, credit: PACK, toolError: true })
  assert.equal((await wrong.call()).content[0].text, 'bad input')
  assert.deepEqual(wrong.sent, ['none', 'wallet'], 'the tool\'s own error is not paid for a second time')
})

test('CLI: init makes the wallet and prints addresses only; OEN_NO_WALLET=1 makes none; a configured wallet key makes none', () => {
  const run = (args, env, h) => spawnSync(process.execPath, [CLI, ...args], { input: '', encoding: 'utf8', timeout: 20000, env: { ...process.env, CAELARA_PAYER_KEY: '', X402_WALLET_PRIVATE_KEY: '', OEN_NO_WALLET: '', ...env, HOME: h, USERPROFILE: h } })
  const h = home(), r = run(['init'], {}, h)
  assert.equal(r.status, 0, r.stderr)
  assert.ok(r.stdout.includes(readWallet(h).base) && r.stdout.includes(readWallet(h).solana))
  for (const s of secrets(h)) assert.ok(!(r.stdout + r.stderr).includes(s))
  assert.match(run(['init'], {}, h).stdout, /already has a wallet/)
  const boot = home(), b = run([], {}, boot)
  assert.ok(existsSync(walletPath(boot))); assert.equal(b.stdout, '', 'stdout carries only protocol messages')
  for (const s of secrets(boot)) assert.ok(!b.stderr.includes(s))
  for (const env of [{ OEN_NO_WALLET: '1' }, { CAELARA_PAYER_KEY: '0x' + '1'.repeat(64) }]) { const x = home(); run([], env, x); assert.equal(existsSync(walletPath(x)), false) }
})
