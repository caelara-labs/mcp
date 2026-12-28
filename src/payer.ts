// Developer funding for calls past the free ones: CAELARA_PAYER_KEY and the daily cap CAELARA_MAX_SPEND.
// The same rules and the same ledger file as @caelaralabs/shield-mcp, so one cap covers both servers on a machine:
//   - a Caelara key (ck_pass_..., ck_live_..., ck_edge_...): a call that hits the payment wall is retried once with it;
//   - a wallet private key (0x + 64 hex): the x402 payment is signed in this process (src/x402.ts) and never sent anywhere.
// Each paid retry counts against CAELARA_MAX_SPEND dollars per UTC day (default 1.00; 0 turns paying off), kept in
// ~/.caelaralabs/spend.json so a restart does not reset it. A retry that is not paid is given back.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const DEFAULT_MAX_SPEND_USD = 1
export const TOPUP_URL = 'https://caelaralabs.com/pass/?src=edge&placement=mcp_account_status'
const CREDIT_KEY = /^ck_(pass|live|edge|trial)_[A-Za-z0-9_-]{8,}$/
const PRIVATE_KEY = /^0x[0-9a-fA-F]{64}$/

export type PayerKey = { kind: 'credit'; key: string } | { kind: 'x402'; privateKey: string } | { error: string }

/** Masks anything that looks like a Caelara key or a private key. */
export function redact(s: unknown): string {
  return String(s)
    .replace(/0x[0-9a-fA-F]{64}/g, '0x****')
    .replace(/ck_(pass|live|edge|trial|owner)_[A-Za-z0-9_-]{4,}/g, (k) => `${k.slice(0, k.indexOf('_', 3) + 1)}****${k.slice(-4)}`)
}

export const maskKey = (k: string) => (k.length > 12 ? `${k.slice(0, 9)}****${k.slice(-4)}` : '****')

export function parsePayerKey(value: unknown): PayerKey | null {
  const v = String(value ?? '').trim()
  if (!v) return null
  if (CREDIT_KEY.test(v)) return { kind: 'credit', key: v }
  if (PRIVATE_KEY.test(v)) return { kind: 'x402', privateKey: v }
  return { error: 'CAELARA_PAYER_KEY must be a Caelara key (ck_pass_..., ck_live_..., ck_edge_...) or a wallet private key (0x + 64 hex).' }
}

export function parseMaxSpend(value: unknown): { usd: number; warning?: string } {
  if (value === undefined || value === null || String(value).trim() === '') return { usd: DEFAULT_MAX_SPEND_USD }
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return { usd: DEFAULT_MAX_SPEND_USD, warning: `CAELARA_MAX_SPEND "${value}" is not a dollar amount; using ${DEFAULT_MAX_SPEND_USD}.` }
  return { usd: n }
}

export interface SpendCap {
  capUsd: number
  spentUsd(): number
  reserve(micro: number): boolean
  release(micro: number): void
}

export const spendPath = (home = homedir()) => join(home, '.caelaralabs', 'spend.json')

export function createSpendCap({ maxUsd, home = homedir(), now = () => Date.now() }: { maxUsd: number; home?: string; now?: () => number }): SpendCap {
  const capMicro = Math.round(maxUsd * 1e6)
  const file = spendPath(home)
  const day = () => new Date(now()).toISOString().slice(0, 10)
  const read = () => {
    try {
      const j = JSON.parse(readFileSync(file, 'utf8'))
      return j && j.day === day() && Number.isSafeInteger(j.micro) && j.micro >= 0 ? (j.micro as number) : 0
    } catch {
      return 0
    }
  }
  const write = (micro: number) => {
    try {
      if (!existsSync(dirname(file))) mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, JSON.stringify({ version: 1, day: day(), micro }) + '\n', { mode: 0o600 })
      try { chmodSync(file, 0o600) } catch { /* not supported on this file system */ }
    } catch { /* an unwritable home keeps the in-memory check */ }
  }
  let session = 0
  return {
    capUsd: maxUsd,
    spentUsd: () => Math.max(read(), session) / 1e6,
    reserve(micro) {
      const spent = Math.max(read(), session)
      if (!(micro > 0) || spent + micro > capMicro) return false
      session = spent + micro
      write(session)
      return true
    },
    release(micro) {
      session = Math.max(0, Math.max(read(), session) - micro)
      write(session)
    },
  }
}
