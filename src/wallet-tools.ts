// The local wallet tools: oen_wallet_status, oen_wallet_provision and oen_name_resolve, plus oen_wallet_send,
// oen_wallet_convert and oen_wallet_move when the operator turns spending on with OEN_WALLET_SPEND=1. They run in this
// process; no answer ever contains a private key.
// @caelaralabs/mcp ships a byte-identical copy of this file.
import { redact, type SpendCap } from './payer.js'
import { createChain, createSpender, decimal, SpendError } from './spend.js'
import { ensureWallet, readWallet, type Wallet } from './wallet.js'
import type { Payer } from './x402.js'

type Args = Record<string, unknown>
export interface ToolResult { [k: string]: unknown; content: { type: 'text'; text: string }[]; isError: boolean }
const tool = (name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []) => ({ name, description, inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}) } })
const EXECUTE = { type: 'boolean', description: 'false (default) only shows the plan; true signs, screens and sends it' }
export const WALLET_TOOLS = [
  tool('oen_wallet_status', "Free: this agent's own wallet on this machine. Shows its Base and Solana addresses, balances, the daily spend cap and what is left of it, and whether spending tools are on. Never shows a private key."),
  tool('oen_wallet_provision', "Makes this agent's Base and Solana wallet on this machine if there is none, signs an ownership text with each key, and binds both addresses to your Caelara key with a signed know-your-agent pass (5 EGU; needs a key). Private keys never leave the machine.", { bind: { type: 'boolean', description: 'false makes the wallet only, with no network call' } }),
  tool('oen_name_resolve', 'Free: resolves a name.oen handle to the Base and Solana addresses its holder proved, its endpoints and its signed credential.', { name: { type: 'string', description: 'For example alice.oen' } }, ['name']),
]
export const SPEND_TOOLS = [
  tool('oen_wallet_send', 'Sends USDC on Base from this wallet to an address or a name.oen handle, within the daily cap. The signed transaction is screened before it is sent. Heuristic screening — will miss attacks. Needs a little ETH for gas.', { to: { type: 'string', description: '0x address or name.oen' }, amount: { type: 'string', description: 'USDC, for example "2.50"' }, execute: EXECUTE }, ['to', 'amount']),
  tool('oen_wallet_convert', 'Converts between USDC and ETH on Base from this wallet, within the daily cap. A 0.50% fee is taken on-chain by the router contract; Caelara Labs never holds the funds. Screened before it is sent. Heuristic screening — will miss attacks.', { from: { type: 'string', enum: ['USDC', 'ETH'] }, to: { type: 'string', enum: ['USDC', 'ETH'] }, amount: { type: 'string', description: 'Amount of from' }, execute: EXECUTE }, ['from', 'to', 'amount']),
  tool('oen_wallet_move', "Moves this wallet's USDC from Base to the same address on another network, within the daily cap. A 0.50% fee is taken on-chain by the bridge contract; Caelara Labs never holds the funds. Screened before it is sent. Heuristic screening — will miss attacks.", { network: { type: 'string', enum: ['ethereum', 'optimism', 'polygon', 'arbitrum'] }, amount: { type: 'string', description: 'USDC, for example "10"' }, execute: EXECUTE }, ['network', 'amount']),
]

export interface WalletToolOptions {
  host?: string; fetch?: typeof fetch; userAgent: string; home?: string; cap: SpendCap
  /** The Caelara key calls are made with, when there is one. */
  key?: () => Promise<string | undefined>
  /** Pays the safety screen in USDC when there is no key. */
  payer?: Payer
  /** OEN_NO_WALLET=1: no wallet is made or used. */
  off?: boolean
  /** OEN_WALLET_SPEND=1: the send, convert and move tools are listed and may run. */
  spend?: boolean
  rpcs?: string[]
}

export function createWalletTools(o: WalletToolOptions) {
  const host = (o.host ?? 'https://api.caelaralabs.com').replace(/\/+$/, ''), doFetch = o.fetch ?? fetch
  const chain = createChain({ host, fetch: doFetch, userAgent: o.userAgent, rpcs: o.rpcs })
  const tools = [...WALLET_TOOLS, ...(o.spend && !o.off ? SPEND_TOOLS : [])]
  const mine = (): Wallet => {
    const w = o.off ? null : readWallet(o.home)
    if (!w) throw new SpendError('no_wallet', o.off ? 'The wallet is turned off (OEN_NO_WALLET=1).' : 'There is no wallet on this machine yet. Call oen_wallet_provision.')
    return w
  }

  async function status() {
    const w = o.off ? null : readWallet(o.home)
    if (!w) return { configured: false, ...(o.off ? { turned_off_by: 'OEN_NO_WALLET=1' } : { next: 'Call oen_wallet_provision.' }) }
    const [eth, usdc, sol] = await Promise.all([chain.ethOf(w.base).catch(() => null), chain.usdcOf(w.base).catch(() => null), chain.solanaBalances(w.solana).catch(() => null)])
    return {
      configured: true, custody: 'yours: the keys are only in the file below', file: w.file, created_at: w.created_at,
      base: { network: 'eip155:8453', address: w.base, usdc: usdc === null ? 'not read' : decimal(usdc, 6), eth: eth === null ? 'not read' : decimal(eth, 18) },
      solana: { network: 'solana:mainnet', address: w.solana, ...(sol ?? { sol: 'not read', usdc: 'not read' }) },
      spending: { daily_cap_usd: o.cap.capUsd, spent_today_usd: o.cap.spentUsd(), pays_calls: 'USDC on Base, when the balance covers the call and the caps allow it', send_convert_move: o.spend ? 'on' : 'off (set OEN_WALLET_SPEND=1 to turn on)' },
      backup: 'Copy the file somewhere safe. Nobody else can restore it.',
    }
  }

  async function provision(a: Args) {
    if (o.off) throw new SpendError('wallet_off', 'The wallet is turned off (OEN_NO_WALLET=1).')
    const { wallet: w, created } = await ensureWallet(o.home)
    const base = { created, base: w.base, solana: w.solana, file: w.file, backup: 'Copy the file somewhere safe. Nobody else can restore it.' }
    if (a.bind === false) return { ...base, bound: false }
    const key = await o.key?.()
    if (!key) return { ...base, bound: false, reason: 'Binding needs a Caelara key, because the addresses are bound to that key. The wallet itself works without one.' }
    const attest = (wallets: unknown) => chain.json(`${host}/v1/kya/attest`, { method: 'POST', headers: { 'X-Caelara-Key': key }, body: JSON.stringify({ wallets }) })
    const ask = await attest({ base: { address: w.base }, solana: { address: w.solana } })
    if (ask.status === 402) return { ...base, bound: false, reason: 'The key has too few credits for the pass (5 EGU).', topup: 'https://caelaralabs.com/pass/' }
    const text = (chainName: string) => ask.body?.to_sign?.find((x: any) => x?.wallet === chainName)?.message
    if (ask.status !== 422 || typeof text('base') !== 'string' || typeof text('solana') !== 'string') return { ...base, bound: false, reason: String(ask.body?.message ?? ask.body?.error ?? 'The network did not answer.') }
    const done = await attest({
      base: { address: w.base, signature: await w.proveOwnership(text('base'), 'know-your-agent') },
      solana: { address: w.solana, signature: await w.proveOwnership(text('solana'), 'know-your-agent') },
    })
    if (done.status !== 200 || done.body?.verified !== true) return { ...base, bound: false, reason: done.status === 402 ? 'The key has too few credits for the pass (5 EGU).' : String(done.body?.message ?? done.body?.error ?? 'The network did not answer.') }
    return { ...base, bound: true, kya_pass: done.body.kya_pass, receipt_hash: done.body.receipt_hash, expires_at: done.body.expires_at, jwks_uri: done.body.jwks_uri }
  }

  const spender = () => createSpender({ wallet: mine(), cap: o.cap, chain, host, fetch: doFetch, userAgent: o.userAgent, key: o.key, payer: o.payer })
  const run: Record<string, (a: Args) => Promise<unknown>> = {
    oen_wallet_status: status, oen_wallet_provision: provision, oen_name_resolve: (a) => chain.resolveName(String(a.name ?? '')),
    oen_wallet_send: (a) => spender().send(a), oen_wallet_convert: (a) => spender().convert(a), oen_wallet_move: (a) => spender().move(a),
  }
  return {
    tools,
    has: (name: string) => tools.some((t) => t.name === name),
    async call(name: string, args: Args): Promise<ToolResult> {
      const out = (v: unknown, isError: boolean): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(v) }], isError })
      try { return out(await run[name](args ?? {}), false) } catch (e) {
        if (e instanceof SpendError) return out({ error: e.code, message: e.message, ...(e.detail ? { detail: e.detail } : {}) }, true)
        return out({ error: 'wallet_error', message: redact(e instanceof Error ? e.message : String(e)) }, true)
      }
    },
    /** USDC base units this wallet holds on Base, or null when that could not be read. */
    funds: async (address: string) => chain.usdcOf(address).catch(() => null),
  }
}
export type WalletTools = ReturnType<typeof createWalletTools>
