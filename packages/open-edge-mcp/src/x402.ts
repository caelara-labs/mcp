import { randomBytes } from 'node:crypto' // not the crypto global: Node 18 has none
import type { SpendCap } from './payer.js'
// Optional automatic per-call payment over HTTP 402 (x402 "exact" scheme, USDC on Base) for agents that run without an EGU
// key, or whose key has run out. x402 v2 terms (network eip155:8453, `amount`) get a v2 payment payload sent as
// PAYMENT-SIGNATURE; v1 terms (network base, `maxAmountRequired`) keep the v1 X-PAYMENT payload. The wallet key never leaves this process: it signs an EIP-3009 transferWithAuthorization for exactly the amount in
// the 402 terms, and nothing else. Spending is capped per call and per session.
// Signing uses viem, an optional dependency loaded only when a wallet key is configured.

export interface PaymentTerms {
  scheme: string
  network: string
  maxAmountRequired?: string // v1: USDC base units (6 decimals): "5000" = $0.005
  amount?: string // v2: the same, in base units
  resource?: string
  payTo: string
  asset: string
  maxTimeoutSeconds?: number
  extra?: { name?: string; version?: string }
}

export interface TypedDataSigner {
  address: string
  signTypedData(args: { domain: Record<string, unknown>; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: Record<string, unknown> }): Promise<string>
}

// The whole v2 402 body: echoed in the payment payload (resource and the Bazaar extension).
export interface PaymentRequired { x402Version?: number; resource?: unknown; accepts?: PaymentTerms[]; extensions?: Record<string, unknown> }

export interface Payer {
  // Returns the payment header for these terms, or throws when the terms are not acceptable or a cap would be exceeded.
  pay(terms: PaymentTerms, required?: PaymentRequired | null): Promise<string>
  // Gives back the amount of a payment whose retry did not succeed (nothing was charged).
  refund(terms: PaymentTerms): void
  spentUsd(): number
}

const V2_NETWORK = 'eip155:8453'
const isBase = (n: string) => n === 'base' || n === V2_NETWORK
export const amountOf = (t: PaymentTerms) => String(t.amount ?? t.maxAmountRequired ?? '')

// USDC on Base. Payments are only ever signed for this asset on this network.
const BASE_CHAIN_ID = 8453
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const ADDRESS = /^0x[0-9a-fA-F]{40}$/

const b64 = (s: string) => (typeof Buffer !== 'undefined' ? Buffer.from(s).toString('base64') : btoa(s))
const randomNonce = () => '0x' + randomBytes(32).toString('hex')

export function createPayer(signer: TypedDataSigner, caps: { maxUsdPerCall?: number; maxUsdSession?: number; daily?: SpendCap } = {}): Payer {
  const perCall = caps.maxUsdPerCall ?? 0.025
  const session = caps.maxUsdSession ?? 1
  let spentMicro = 0
  return {
    spentUsd: () => spentMicro / 1e6,
    refund(t) {
      const micro = Number(amountOf(t))
      if (!(micro > 0)) return
      spentMicro = Math.max(0, spentMicro - micro)
      caps.daily?.release(micro)
    },
    async pay(t, required) {
      if (t.scheme !== 'exact' || !isBase(t.network)) throw new Error(`x402: only the exact scheme on base (eip155:8453) is supported (got ${t.scheme} on ${t.network}).${onchainRailsNote(required)}`)
      if (String(t.asset).toLowerCase() !== USDC_BASE) throw new Error('x402: the terms ask for an asset other than USDC on Base')
      if (!ADDRESS.test(t.payTo)) throw new Error('x402: invalid pay-to address in the terms')
      if (!/^[0-9]{1,12}$/.test(amountOf(t)) || Number(amountOf(t)) <= 0) throw new Error('x402: invalid amount in the terms')
      const micro = Number(amountOf(t))
      if (micro / 1e6 > perCall) throw new Error(`x402: this call costs $${micro / 1e6}, above the per-call cap of $${perCall}`)
      if ((spentMicro + micro) / 1e6 > session + 1e-9) throw new Error(`x402: paying $${micro / 1e6} would pass the session cap of $${session}`)
      if (caps.daily && !caps.daily.reserve(micro)) throw new Error(`x402: paying $${micro / 1e6} would pass CAELARA_MAX_SPEND ($${caps.daily.capUsd} a day, $${caps.daily.spentUsd()} spent today)`)
      const now = Math.floor(Date.now() / 1000)
      const authorization = { from: signer.address, to: t.payTo, value: String(micro), validAfter: String(now - 60), validBefore: String(now + (t.maxTimeoutSeconds ?? 60)), nonce: randomNonce() }
      let signature: string
      try {
      signature = await signer.signTypedData({
        domain: { name: t.extra?.name ?? 'USD Coin', version: t.extra?.version ?? '2', chainId: BASE_CHAIN_ID, verifyingContract: t.asset },
        types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
        primaryType: 'TransferWithAuthorization',
        message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
      })
      } catch (e) {
        caps.daily?.release(micro)
        throw e
      }
      spentMicro += micro
      if (t.network === V2_NETWORK) {
        const accepted = { ...t, amount: String(micro) }
        return b64(JSON.stringify({ x402Version: 2, resource: required?.resource, accepted, payload: { signature, authorization }, extensions: required?.extensions ?? {} }))
      }
      return b64(JSON.stringify({ x402Version: 1, scheme: 'exact', network: 'base', payload: { signature, authorization } }))
    },
  }
}

// A signer from a hex private key, through viem (optional dependency).
export async function viemSigner(privateKey: string): Promise<TypedDataSigner> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) throw new Error('X402_WALLET_PRIVATE_KEY must be 0x followed by 64 hex characters')
  let accounts: { privateKeyToAccount(k: string): { address: string; signTypedData(a: unknown): Promise<string> } }
  try {
    accounts = (await import('viem/accounts' as string)) as typeof accounts
  } catch {
    throw new Error('Automatic x402 payment needs the optional dependency viem: npm i viem')
  }
  const account = accounts.privateKeyToAccount(privateKey)
  return { address: account.address, signTypedData: (a) => account.signTypedData(a) }
}

// The gateway also offers direct on-chain transfers (scheme onchain-transfer: Ethereum, Arbitrum, Solana). This server never
// sends a transfer: its users installed a tool, they did not opt into wallet transfers, so it signs Base exact only. The
// AgentKit provider (@caelaralabs/agentkit) is the agent-facing place where an opt-in transfer belongs. A refusal names the
// on-chain rails the 402 offered so the operator can choose one there.
const RAIL_NAMES: Record<string, string> = { 'eip155:1': 'Ethereum', 'eip155:8453': 'Base', 'eip155:42161': 'Arbitrum', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': 'Solana', 'solana:mainnet': 'Solana' }
export function onchainRailsOffered(required: PaymentRequired | null | undefined): string[] {
  const accepts = Array.isArray(required?.accepts) ? required!.accepts! : []
  return [...new Set(accepts.filter((a) => a?.scheme === 'onchain-transfer').map((a) => `${RAIL_NAMES[a.network] ?? a.network} (${a.network})`))]
}
export function onchainRailsNote(required: PaymentRequired | null | undefined): string {
  const r = onchainRailsOffered(required)
  return r.length ? ` The endpoint also offers direct on-chain USDC transfers on ${r.join(', ')}; this server does not send transfers (it signs USDC on Base only), so pay those from a wallet you control, for example with @caelaralabs/agentkit and CAELARA_ONCHAIN_RAILS.` : ''
}

// The 402 terms from a tool result text (the suites answer 402 with { x402Version, accepts: [terms] }): the USDC-on-Base
// exact option, v2 (eip155:8453) first, else v1 (base).
export function termsFrom(text: string): PaymentTerms | null {
  const body = requiredFrom(text)
  const accepts = Array.isArray(body?.accepts) ? body!.accepts! : []
  return accepts.find((a) => a?.scheme === 'exact' && a.network === V2_NETWORK) ?? accepts.find((a) => a?.scheme === 'exact' && a.network === 'base') ?? null
}

export function requiredFrom(text: string): PaymentRequired | null {
  try {
    const body = JSON.parse(text)
    return body && typeof body === 'object' ? (body as PaymentRequired) : null
  } catch {
    return null
  }
}
