// Developer-funded payer key (CAELARA_PAYER_KEY) with a daily spend cap (CAELARA_MAX_SPEND).
// When a call hits the payment wall (HTTP 402: the trial is used up, or a key has no credits left), the server retries it
// once with the developer's own funding, so the agent gets an answer instead of a failure:
//   - a Caelara key (ck_pass_..., ck_live_..., ck_edge_...): the retry carries that key; its prepaid credits pay for the call.
//   - a wallet private key (0x + 64 hex): the payment is signed here, in this process, for exactly the amount in the
//     x402 v2 terms (USDC on Base only), and sent with the retry. The private key never leaves this process and is never
//     sent to Caelara Labs or anyone else; only the signed authorization for that one amount is. Signing needs viem.
// Every paid retry counts against CAELARA_MAX_SPEND in US dollars per UTC day (default 1.00; 0 turns paying off). The
// running total is kept in ~/.caelaralabs/spend.json, so restarting the server does not reset it. Credit-key calls are
// counted at their per-call price, an upper bound on the credits they burn.
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const DEFAULT_MAX_SPEND_USD = 1
export const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
export const BASE_NETWORK = 'eip155:8453'
const CREDIT_KEY = /^ck_(pass|live|edge|trial)_[A-Za-z0-9_-]{8,}$/
const PRIVATE_KEY = /^0x[0-9a-fA-F]{64}$/
const ADDRESS = /^0x[0-9a-fA-F]{40}$/

/** Masks anything that looks like a Caelara key or a private key, so no log line or error can carry one. */
export function redact(s) {
  return String(s)
    .replace(/0x[0-9a-fA-F]{64}/g, '0x****')
    .replace(/ck_(pass|live|edge|trial|owner)_[A-Za-z0-9_-]{4,}/g, (k) => `${k.slice(0, k.indexOf('_', 3) + 1)}****${k.slice(-4)}`)
}

/** CAELARA_PAYER_KEY: { kind: 'credit', key } | { kind: 'x402', privateKey } | null when unset, or { error }. */
export function parsePayerKey(value) {
  const v = String(value ?? '').trim()
  if (!v) return null
  if (CREDIT_KEY.test(v)) return { kind: 'credit', key: v }
  if (PRIVATE_KEY.test(v)) return { kind: 'x402', privateKey: v }
  return { error: 'CAELARA_PAYER_KEY must be a Caelara key (ck_pass_..., ck_live_..., ck_edge_...) or a wallet private key (0x + 64 hex).' }
}

/** CAELARA_MAX_SPEND in US dollars per UTC day: the default when unset or not a number, 0 turns paying off. */
export function parseMaxSpend(value) {
  if (value === undefined || value === null || String(value).trim() === '') return { usd: DEFAULT_MAX_SPEND_USD }
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return { usd: DEFAULT_MAX_SPEND_USD, warning: `CAELARA_MAX_SPEND "${value}" is not a dollar amount; using ${DEFAULT_MAX_SPEND_USD}.` }
  return { usd: n }
}

export const spendPath = (home = homedir()) => join(home, '.caelaralabs', 'spend.json')
const today = (now) => new Date(now).toISOString().slice(0, 10)

/** Daily spend ledger in micro-dollars, shared by every Caelara Labs MCP server on this machine. */
export function createSpendCap({ maxUsd, home = homedir(), now = () => Date.now() } = {}) {
  const capMicro = Math.round(maxUsd * 1e6)
  const file = spendPath(home)
  const read = () => {
    try {
      const j = JSON.parse(readFileSync(file, 'utf8'))
      return j && j.day === today(now()) && Number.isSafeInteger(j.micro) && j.micro >= 0 ? j.micro : 0
    } catch { return 0 }
  }
  const write = (micro) => {
    try {
      if (!existsSync(dirname(file))) mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, JSON.stringify({ version: 1, day: today(now()), micro }) + '\n', { mode: 0o600 })
      try { chmodSync(file, 0o600) } catch { /* not supported on this file system */ }
    } catch { /* an unwritable home keeps the in-memory check below */ }
  }
  let sessionMicro = 0
  return {
    capUsd: maxUsd,
    spentUsd: () => Math.max(read(), sessionMicro) / 1e6,
    /** Reserves `micro` against today's cap; returns false (and reserves nothing) when it would pass the cap. */
    reserve(micro) {
      const spent = Math.max(read(), sessionMicro)
      if (!(micro > 0) || spent + micro > capMicro) return false
      sessionMicro = spent + micro
      write(sessionMicro)
      return true
    },
    /** Gives a reservation back when the paid retry did not succeed (nothing was charged). */
    release(micro) {
      sessionMicro = Math.max(0, Math.max(read(), sessionMicro) - micro)
      write(sessionMicro)
    },
  }
}

/** The x402 v2 terms of a 402 answer: from the body, else the base64 PAYMENT-REQUIRED header. */
export function termsOf(body, header) {
  if (body && typeof body === 'object' && Array.isArray(body.accepts)) return body
  try { return header ? JSON.parse(Buffer.from(String(header), 'base64').toString('utf8')) : null } catch { return null }
}

/** The one payment option this payer signs: exact scheme, USDC on Base, a sane amount and address. */
// The gateway also offers direct on-chain transfers (scheme onchain-transfer: Ethereum, Arbitrum, Solana). This server never
// sends a transfer: its users installed a tool, they did not opt into wallet transfers, so it signs Base exact only. The
// AgentKit provider (@caelaralabs/agentkit) is the agent-facing place where an opt-in transfer belongs. A refusal names the
// on-chain rails the 402 offered so the operator can choose one there.
const RAIL_NAMES = { 'eip155:1': 'Ethereum', 'eip155:8453': 'Base', 'eip155:42161': 'Arbitrum', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': 'Solana', 'solana:mainnet': 'Solana' }
export function onchainRailsOffered(terms) {
  return [...new Set((terms?.accepts ?? []).filter((x) => x && x.scheme === 'onchain-transfer').map((x) => `${RAIL_NAMES[x.network] ?? x.network} (${x.network})`))]
}
const railsNote = (terms) => {
  const r = onchainRailsOffered(terms)
  return r.length ? ` The endpoint also offers direct on-chain USDC transfers on ${r.join(', ')}; this server does not send transfers (it signs USDC on Base only), so pay those from a wallet you control, for example with @caelaralabs/agentkit and CAELARA_ONCHAIN_RAILS.` : ''
}

export function pickAccept(terms) {
  const a = (terms?.accepts ?? []).find((x) => x && x.scheme === 'exact' && x.network === BASE_NETWORK)
  if (!a) return { error: 'The payment terms offer no USDC payment on Base.' + railsNote(terms) }
  if (String(a.asset).toLowerCase() !== USDC_BASE) return { error: 'The payment terms ask for an asset other than USDC on Base.' + railsNote(terms) }
  if (!ADDRESS.test(String(a.payTo))) return { error: 'The payment terms carry an invalid pay-to address.' }
  const amount = String(a.amount ?? a.maxAmountRequired ?? '')
  if (!/^[0-9]{1,12}$/.test(amount) || Number(amount) <= 0) return { error: 'The payment terms carry an invalid amount.' }
  return { accept: { ...a, amount }, micro: Number(amount) }
}

/** Signs an EIP-3009 transferWithAuthorization for exactly accept.amount and returns the PAYMENT-SIGNATURE header. */
export async function signPayment(signer, terms, accept, nowSec = Math.floor(Date.now() / 1000)) {
  const authorization = { from: signer.address, to: accept.payTo, value: accept.amount, validAfter: String(nowSec - 60), validBefore: String(nowSec + (accept.maxTimeoutSeconds ?? 60)), nonce: '0x' + randomBytes(32).toString('hex') }
  const signature = await signer.signTypedData({
    domain: { name: accept.extra?.name ?? 'USD Coin', version: accept.extra?.version ?? '2', chainId: 8453, verifyingContract: accept.asset },
    types: { TransferWithAuthorization: [{ name: 'from', type: 'address' }, { name: 'to', type: 'address' }, { name: 'value', type: 'uint256' }, { name: 'validAfter', type: 'uint256' }, { name: 'validBefore', type: 'uint256' }, { name: 'nonce', type: 'bytes32' }] },
    primaryType: 'TransferWithAuthorization',
    message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
  })
  const payload = { x402Version: 2, resource: terms.resource, accepted: accept, payload: { signature, authorization }, extensions: terms.extensions ?? {} }
  return Buffer.from(JSON.stringify(payload)).toString('base64')
}

/** A signer from the private key through viem, loaded only when a wallet payer key is configured. */
export async function viemSigner(privateKey, load = () => import('viem/accounts')) {
  let accounts
  try { accounts = await load() } catch {
    throw new Error('Paying with a wallet key needs viem next to this server: run it as `npx -y -p @caelaralabs/shield-mcp -p viem shield-mcp`.')
  }
  const account = accounts.privateKeyToAccount(privateKey)
  return { address: account.address, signTypedData: (a) => account.signTypedData(a) }
}

/** The payer for one server process, or null when CAELARA_PAYER_KEY is unset. Never exposes the key. */
export function createPayer({ env = process.env, home, now, loadSigner = viemSigner, log = () => {} } = {}) {
  const parsed = parsePayerKey(env.CAELARA_PAYER_KEY)
  if (!parsed) return null
  if (parsed.error) { log(`Caelara: ${parsed.error} Paying is off.`); return { kind: 'invalid', error: parsed.error } }
  const max = parseMaxSpend(env.CAELARA_MAX_SPEND)
  if (max.warning) log(`Caelara: ${max.warning}`)
  const cap = createSpendCap({ maxUsd: max.usd, home, now })
  let signer = null
  return {
    kind: parsed.kind,
    cap,
    creditKey: parsed.kind === 'credit' ? parsed.key : null,
    async signer() {
      if (parsed.kind !== 'x402') return null
      if (!signer) signer = await loadSigner(parsed.privateKey)
      return signer
    },
    describe: () => ({ configured: true, kind: parsed.kind === 'credit' ? 'caelara_key' : 'local_wallet', max_spend_usd_per_day: max.usd, spent_today_usd: cap.spentUsd(), remaining_today_usd: Math.max(0, Math.round((max.usd - cap.spentUsd()) * 1e6) / 1e6) }),
  }
}
