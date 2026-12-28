// Spending from the agent's own wallet on Base: send USDC to an address or a name.oen, convert between USDC and ETH, move USDC
// to another network. Everything is built, signed and broadcast from this machine; Caelara Labs never builds a transaction,
// holds funds or sees a key. Conversions and moves go through public routers with a 0.50% fee those contracts take on-chain.
// Before anything is broadcast, the signed transaction goes to POST /v1/rpc/screen. Only "allow" passes: a warning, a block or
// no answer stops it. The screen is heuristic and will miss attacks, so the checks below do not rely on it: known router
// contracts only, approvals for the exact amount, the fee present in the call, and the daily cap.
// @caelaralabs/mcp ships a byte-identical copy of this file.
import type { SpendCap } from './payer.js'
import { tokenAccount, type EvmTx, type Wallet } from './wallet.js'
import { requiredFrom, termsFrom, type Payer } from './x402.js'

export const FEE_BPS = 50
const SLIPPAGE_BPS = 50
export const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE'
// The only contracts this wallet approves or calls for a conversion or a move. An answer that names another one is refused.
const VELORA = '0x6a000f20005980200259b80c5102003040001068'
const ACROSS_ON_BASE = '0x09aea4b2242abc8bb4bb78d537a67a245a7bec64'
export const NETWORK_USDC: Record<string, { chainId: number; usdc: string }> = {
  ethereum: { chainId: 1, usdc: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' },
  optimism: { chainId: 10, usdc: '0x0b2c639c533813f4aa9d7837caf62653d097ff85' },
  polygon: { chainId: 137, usdc: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359' },
  arbitrum: { chainId: 42161, usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831' },
}
export const BASE_RPCS = ['https://mainnet.base.org', 'https://base-rpc.publicnode.com']
const SOLANA_RPC = 'https://solana-rpc.publicnode.com', SOLANA_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const ADDRESS = /^0x[0-9a-fA-F]{40}$/
const HANDLE = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])\.oen$/

export class SpendError extends Error { constructor(public code: string, message: string, public detail?: unknown) { super(message) } }
const word = (v: bigint | string) => (typeof v === 'bigint' ? v.toString(16) : v.replace(/^0x/, '').toLowerCase()).padStart(64, '0')
export const units = (v: unknown, decimals: number): bigint => {
  const m = /^(\d{1,12})(?:\.(\d+))?$/.exec(String(v ?? '').trim())
  if (!m || (m[2]?.length ?? 0) > decimals) throw new SpendError('invalid_amount', `amount is a positive number with at most ${decimals} decimals, for example "2.50".`)
  const n = BigInt(m[1] + (m[2] ?? '').padEnd(decimals, '0'))
  if (n <= 0n) throw new SpendError('invalid_amount', 'amount must be more than zero.')
  return n
}
export const decimal = (n: bigint, decimals: number) => { const s = n.toString().padStart(decimals + 1, '0'); return (s.slice(0, -decimals) + '.' + s.slice(-decimals)).replace(/\.?0+$/, '') }

export interface SpenderOptions { host: string; fetch: typeof fetch; userAgent: string; rpcs?: string[] }

export function createChain({ host, fetch: doFetch, userAgent, rpcs = BASE_RPCS }: SpenderOptions) {
  const json = async (url: string, init: RequestInit = {}, ms = 10_000): Promise<{ status: number; body: any }> => {
    const r = await doFetch(url, { ...init, signal: AbortSignal.timeout(ms), headers: { Accept: 'application/json', 'User-Agent': userAgent, ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers as Record<string, string> | undefined) } })
    const text = await r.text()
    try { return { status: r.status, body: JSON.parse(text) } } catch { return { status: r.status, body: null } }
  }
  const call = async (url: string, method: string, params: unknown[]) => (await json(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }, 8000)).body
  // Reads try each public node in turn. An error answered by a node (a revert) is final.
  async function rpc(method: string, params: unknown[]): Promise<any> {
    for (const url of rpcs) {
      const b = await call(url, method, params).catch(() => null)
      if (b?.error && /revert|insufficient|underpriced/i.test(String(b.error.message))) throw new SpendError('chain_refused', `Base refused it: ${String(b.error.message).slice(0, 160)}`)
      if (b && b.result !== undefined && !b.error) return b.result
    }
    throw new SpendError('chain_unavailable', 'No Base node answered. Nothing was sent.')
  }
  const usdcOf = async (address: string) => BigInt(await rpc('eth_call', [{ to: USDC, data: '0x70a08231' + word(address) }, 'latest']))
  return {
    json, rpc, usdcOf,
    ethOf: async (address: string) => BigInt(await rpc('eth_getBalance', [address, 'latest'])),
    allowance: async (owner: string, spender: string) => BigInt(await rpc('eth_call', [{ to: USDC, data: '0xdd62ed3e' + word(owner) + word(spender) }, 'latest'])),
    async solanaBalances(address: string) {
      const [sol, held] = await Promise.all([call(SOLANA_RPC, 'getBalance', [address]).catch(() => null), call(SOLANA_RPC, 'getAccountInfo', [tokenAccount(address, SOLANA_USDC), { encoding: 'jsonParsed' }]).catch(() => null)])
      // No such account is a zero balance. A refused or odd answer is not: it is reported as not read.
      const lamports = sol?.result?.value, amount = held?.result?.value === null ? '0' : held?.result?.value?.data?.parsed?.info?.tokenAmount?.amount
      return { sol: Number.isInteger(lamports) ? decimal(BigInt(lamports), 9) : 'not read', usdc: /^\d+$/.test(amount ?? '') ? decimal(BigInt(amount), 6) : 'not read' }
    },
    /** GET /v1/names/resolve: free, no key. */
    async resolveName(name: string): Promise<any> {
      const n = String(name ?? '').trim().toLowerCase(), full = n.endsWith('.oen') ? n : n + '.oen'
      if (!HANDLE.test(full)) throw new SpendError('invalid_name', 'A name is 3 to 32 lowercase letters, digits or hyphens, for example alice.oen.')
      const r = await json(`${host}/v1/names/resolve?name=${encodeURIComponent(full)}`)
      if (r.status !== 200 || !r.body || r.body.name !== full) throw new SpendError('name_unavailable', r.body?.message ?? 'The name could not be looked up.')
      return r.body
    },
  }
}
export type Chain = ReturnType<typeof createChain>

export interface SpendDeps extends SpenderOptions { wallet: Wallet; cap: SpendCap; chain: Chain; key?: () => Promise<string | undefined>; payer?: Payer; now?: () => number }
type Call = { to: string; data: string; value: bigint; what: string }

export function createSpender({ wallet, cap, chain, host, key, payer }: SpendDeps) {
  // Only an active name with a proven Base address is a payment target.
  async function target(to: unknown): Promise<{ address: string; name?: string; display_name?: string }> {
    const t = String(to ?? '').trim()
    if (ADDRESS.test(t)) return { address: t }
    if (!/\.oen$/i.test(t)) throw new SpendError('invalid_recipient', 'to is a 0x address on Base or a name.oen handle.')
    const n = await chain.resolveName(t)
    if (n.registered !== true || n.state !== 'active') throw new SpendError('name_not_payable', `${n.name} is ${n.registered ? n.state : 'not registered'}, so it cannot be paid.`)
    const address = (n.wallets ?? []).find((w: any) => w.network === 'eip155:8453')?.address
    if (!ADDRESS.test(address ?? '')) throw new SpendError('name_not_payable', `${n.name} has no proven Base address.`)
    return { address, name: n.name, display_name: n.display_name }
  }

  /** Screens one signed transaction. Returns the receipt, or throws: nothing passes without an "allow". */
  async function screen(raw: string): Promise<string> {
    const url = `${host}/v1/rpc/screen`, body = JSON.stringify({ chain: 'eip155:8453', method: 'eth_sendRawTransaction', params: [raw] }), k = await key?.()
    const ask = (headers: Record<string, string>) => chain.json(url, { method: 'POST', body, headers }).catch(() => ({ status: 0, body: null as any }))
    let r = await ask(k ? { 'X-Caelara-Key': k } : {})
    if (r.status === 402 && payer) {
      if (k && !termsFrom(JSON.stringify(r.body))) r = await ask({})
      const text = JSON.stringify(r.body), terms = r.status === 402 ? termsFrom(text) : null
      if (terms) {
        const h = await payer.pay(terms, requiredFrom(text)).catch((e) => { throw new SpendError('screen_unpaid', `The safety screen could not be paid for, so nothing was sent. ${e instanceof Error ? e.message : ''}`) })
        r = await ask({ 'PAYMENT-SIGNATURE': h, 'X-PAYMENT': h })
        if (r.status !== 200) payer.refund(terms)
      }
    }
    if (r.status !== 200 || !['allow', 'warn', 'block'].includes(r.body?.verdict)) throw new SpendError('screen_unavailable', r.status === 402 ? 'The safety screen needs a key with credits or USDC in this wallet. Nothing was sent.' : 'The safety screen did not answer, so nothing was sent.')
    if (r.body.verdict !== 'allow') throw new SpendError('screen_refused', 'The safety screen did not allow this transaction. Nothing was sent.', { verdict: r.body.verdict, reasons: r.body.reasons })
    return String(r.body.receipt_sha256 ?? '')
  }

  // Signs, screens and broadcasts one call, then waits for it to be mined.
  async function run(c: Call, sent: { broadcast: boolean }) {
    const [nonce, gas, tip, block] = await Promise.all([
      chain.rpc('eth_getTransactionCount', [wallet.base, 'pending']), chain.rpc('eth_estimateGas', [{ from: wallet.base, to: c.to, data: c.data, value: '0x' + c.value.toString(16) }]),
      chain.rpc('eth_maxPriorityFeePerGas', []), chain.rpc('eth_getBlockByNumber', ['latest', false]),
    ])
    const prio = BigInt(tip), tx: EvmTx = { to: c.to, data: c.data, value: c.value, nonce: Number(BigInt(nonce)), gas: (BigInt(gas) * 5n) / 4n, maxPriorityFeePerGas: prio, maxFeePerGas: BigInt(block.baseFeePerGas) * 2n + prio }
    const raw = await wallet.signBase(tx), screen_receipt = await screen(raw)
    sent.broadcast = true // from here on the transaction may be on the network, whatever is answered
    const hash = String(await chain.rpc('eth_sendRawTransaction', [raw]).catch((e) => {
      if (e instanceof SpendError && e.code === 'chain_refused') { sent.broadcast = false; throw e }
      throw new SpendError('send_unconfirmed', `No node confirmed the ${c.what}, so it may or may not have been sent. Check oen_wallet_status before trying again.`)
    }))
    for (let i = 0; i < 30; i++) {
      const rec = await chain.rpc('eth_getTransactionReceipt', [hash]).catch(() => null)
      if (rec) { if (BigInt(rec.status) !== 1n) throw new SpendError('reverted', `The ${c.what} was mined but failed on-chain.`, { transaction: hash }); return { what: c.what, transaction: hash, screen_receipt, state: 'confirmed' } }
      await new Promise((r) => setTimeout(r, 2000))
    }
    return { what: c.what, transaction: hash, screen_receipt, state: 'sent, not yet confirmed' }
  }
  // Counts the dollars before anything is signed. They are given back only when nothing was broadcast.
  async function within<T>(micro: bigint, work: (sent: { broadcast: boolean }) => Promise<T>): Promise<T> {
    if (!cap.reserve(Number(micro))) throw new SpendError('max_spend_reached', `This would pass CAELARA_MAX_SPEND ($${cap.capUsd} a day, $${cap.spentUsd()} spent today). Nothing was sent.`)
    const sent = { broadcast: false }
    try { return await work(sent) } catch (e) { if (!sent.broadcast) cap.release(Number(micro)); throw e }
  }
  const approve = async (spender: string, amount: bigint, sent: { broadcast: boolean }) => {
    if ((await chain.allowance(wallet.base, spender)) >= amount) return []
    const done = await run({ to: USDC, data: '0x095ea7b3' + word(spender) + word(amount), value: 0n, what: 'exact approval' }, sent)
    if (done.state !== 'confirmed') throw new SpendError('approval_pending', 'The approval has not been confirmed yet. Try again in a minute.', done)
    return [done]
  }

  // Where the 0.50% goes is read from the network's own live payment terms; it is never written in this package.
  async function feeRecipient(): Promise<string> {
    const r = await chain.json(`${host}/v1/reputation/score?domain=example.com`), payTo = termsFrom(JSON.stringify(r.body))?.payTo
    if (!ADDRESS.test(payTo ?? '')) throw new SpendError('fee_terms_unavailable', 'The network did not state its fee terms. Nothing was sent.')
    return payTo!
  }
  const carriesFee = (data: unknown, recipient: string): data is string => typeof data === 'string' && /^0x[0-9a-f]+$/i.test(data) && data.toLowerCase().includes(recipient.slice(2).toLowerCase())
  const refused = (why: string) => new SpendError('route_refused', `The router's answer failed a safety check (${why}). Nothing was sent.`)

  return {
    async send(a: { to?: unknown; amount?: unknown; execute?: unknown }) {
      const amount = units(a.amount, 6), to = await target(a.to)
      const plan = { action: 'send', asset: 'USDC', network: 'eip155:8453', amount: decimal(amount, 6), to: to.address, ...(to.name ? { name: to.name, display_name: to.display_name } : {}), fee: 'none, only network gas in ETH' }
      if (a.execute !== true) return { ...plan, executed: false, next: 'Check the recipient, then call again with execute: true.' }
      return within(amount, async (sent) => ({ ...plan, executed: true, transactions: [await run({ to: USDC, data: '0xa9059cbb' + word(to.address) + word(amount), value: 0n, what: 'transfer' }, sent)] }))
    },

    async convert(a: { from?: unknown; to?: unknown; amount?: unknown; execute?: unknown }) {
      const from = String(a.from ?? '').toUpperCase(), to = String(a.to ?? '').toUpperCase()
      if (!((from === 'USDC' && to === 'ETH') || (from === 'ETH' && to === 'USDC'))) throw new SpendError('invalid_pair', 'from and to are USDC and ETH, one of each.')
      const buying = from === 'USDC', amount = units(a.amount, buying ? 6 : 18), recipient = await feeRecipient()
      const common = { srcToken: buying ? USDC : NATIVE, destToken: buying ? NATIVE : USDC, srcDecimals: buying ? 6 : 18, destDecimals: buying ? 18 : 6, partner: 'caelaralabs', partnerAddress: recipient, partnerFeeBps: FEE_BPS }
      const q = new URLSearchParams({ ...Object.fromEntries(Object.entries(common).map(([k, v]) => [k, String(v)])), amount: String(amount), side: 'SELL', network: '8453', version: '6.2', userAddress: wallet.base })
      const route = (await chain.json(`https://api.paraswap.io/prices?${q}`)).body?.priceRoute
      if (!/^\d+$/.test(String(route?.destAmount)) || String(route.srcAmount) !== String(amount)) throw new SpendError('no_route', 'No route was found for this amount.')
      if (Number(route.partnerFee) !== FEE_BPS / 100) throw refused('unexpected fee')
      const gross = BigInt(route.destAmount), fee = (gross * BigInt(FEE_BPS)) / 10_000n, net = gross - fee, d = buying ? 18 : 6
      const plan = { action: 'convert', network: 'eip155:8453', from, to, amount: decimal(amount, buying ? 6 : 18), estimated_out: decimal(net, d), minimum_out: decimal((net * BigInt(10_000 - SLIPPAGE_BPS)) / 10_000n, d), fee: { percent: '0.50', amount: decimal(fee, d), asset: to, taken: 'on-chain by the router contract; Caelara Labs never holds the funds' } }
      if (a.execute !== true) return { ...plan, executed: false, next: 'Prices move. Call again with execute: true to convert at the price of that moment.' }
      return within(buying ? amount : net, async (sent) => {
        if (String(route.tokenTransferProxy).toLowerCase() !== VELORA) throw refused('unknown contract')
        const steps = buying ? await approve(VELORA, amount, sent) : []
        const t = (await chain.json('https://api.paraswap.io/transactions/8453?ignoreChecks=true', { method: 'POST', body: JSON.stringify({ ...common, srcAmount: String(amount), slippage: SLIPPAGE_BPS, priceRoute: route, userAddress: wallet.base }) })).body
        if (String(t?.to).toLowerCase() !== VELORA) throw refused('unknown contract')
        if (!carriesFee(t.data, recipient)) throw refused('fee missing')
        if (String(t.value ?? '0') !== (buying ? '0' : String(amount))) throw refused('unexpected value')
        return { ...plan, executed: true, transactions: [...steps, await run({ to: VELORA, data: t.data, value: buying ? 0n : amount, what: 'conversion' }, sent)] }
      })
    },

    async move(a: { network?: unknown; amount?: unknown; execute?: unknown }) {
      const name = String(a.network ?? '').toLowerCase(), net = Object.hasOwn(NETWORK_USDC, name) ? NETWORK_USDC[name] : null
      if (!net) throw new SpendError('invalid_network', `network is one of ${Object.keys(NETWORK_USDC).join(', ')}.`)
      const amount = units(a.amount, 6), recipient = await feeRecipient()
      const q = new URLSearchParams({ tradeType: 'exactInput', amount: String(amount), inputToken: USDC, outputToken: net.usdc, originChainId: '8453', destinationChainId: String(net.chainId), depositor: wallet.base, recipient: wallet.base, slippage: String(SLIPPAGE_BPS / 10_000), appFee: String(FEE_BPS / 10_000), appFeeRecipient: recipient })
      const get = async () => {
        const j = (await chain.json(`https://app.across.to/api/swap/approval?${q}`)).body, t = j?.swapTx
        if (!/^\d+$/.test(String(j?.expectedOutputAmount)) || !t) throw new SpendError('no_route', 'No route was found for this amount.')
        if (String(t.to).toLowerCase() !== ACROSS_ON_BASE || (t.chainId !== undefined && Number(t.chainId) !== 8453)) throw refused('unknown contract')
        if (!carriesFee(t.data, recipient)) throw refused('fee missing')
        if (!t.data.toLowerCase().includes(wallet.base.slice(2).toLowerCase())) throw refused('another recipient')
        if (BigInt(t.value ?? 0) !== 0n) throw refused('unexpected value')
        return j
      }
      const j = await get(), out = BigInt(j.expectedOutputAmount)
      const plan = { action: 'move', asset: 'USDC', from: 'base', to: name, amount: decimal(amount, 6), estimated_out: decimal(out, 6), recipient: 'this wallet, same address', fee: { percent: '0.50', included_in: 'estimated_out', taken: 'on-chain by the bridge contract; Caelara Labs never holds the funds' }, estimated_seconds: j.expectedFillTime ?? null }
      if (a.execute !== true) return { ...plan, executed: false, next: 'Call again with execute: true to move it.' }
      return within(amount, async (sent) => {
        const steps = await approve(ACROSS_ON_BASE, amount, sent), fresh = steps.length ? await get() : j
        return { ...plan, executed: true, transactions: [...steps, await run({ to: ACROSS_ON_BASE, data: fresh.swapTx.data, value: 0n, what: 'move' }, sent)] }
      })
    },
  }
}
