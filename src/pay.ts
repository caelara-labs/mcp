// What happens when a suite answers with its payment terms. In order:
//   1. a wallet, when it holds enough USDC on Base and the call is within the caps: the x402 payment is signed in this process;
//   2. a prepaid Caelara key in CAELARA_PAYER_KEY, counted against the same daily cap;
//   3. the terms go back to the caller, with the $1+ pass page to add credits.
import { callTool, type RegisteredTool } from './registry.js'
import { redact, type SpendCap } from './payer.js'
import { amountOf, requiredFrom, termsFrom, type Payer } from './x402.js'

export interface Funding {
  cap: SpendCap
  wallet?: { payer: Payer; holds: () => Promise<bigint | null> }
  creditKey?: string
  log?: (s: string) => void
}
type Answer = { text: string; isError: boolean }
type Call = (env: NodeJS.ProcessEnv) => Promise<Answer>

// callTool reports an unpaid call as { error: 'payment_required', terms }.
const wall = (a: Answer): { terms?: unknown } | null => {
  if (!a.isError) return null
  try { const j = JSON.parse(a.text); return j?.error === 'payment_required' ? j : null } catch { return null }
}

export async function payAndRetry(first: Answer, env: NodeJS.ProcessEnv, call: Call, f: Funding): Promise<Answer> {
  let hit = wall(first)
  if (!hit) return first
  const { CAELARA_API_KEY: key, CAELARA_X402_PAYMENT: _signed, ...plain } = env
  let text = JSON.stringify(hit.terms ?? null)
  if (key && !termsFrom(text) && (f.wallet || f.creditKey)) {
    // The answer to a used-up key may carry no terms: ask once without it (unpaid, nothing is charged).
    const bare = await call(plain), w = wall(bare)
    if (!w) return bare
    hit = w
    text = JSON.stringify(hit.terms ?? null)
  }
  const terms = termsFrom(text), micro = terms && /^\d{1,12}$/.test(amountOf(terms)) ? Number(amountOf(terms)) : 0
  let refused = ''
  if (f.wallet && terms && micro > 0 && ((await f.wallet.holds()) ?? 0n) >= BigInt(micro)) {
    let header: string | null = null
    try { header = await f.wallet.payer.pay(terms, requiredFrom(text)) } catch (e) { refused = redact(e instanceof Error ? e.message : String(e)) }
    if (header) {
      const r = await call({ ...plain, CAELARA_X402_PAYMENT: header })
      if (!r.isError) { f.log?.(`paid $${micro / 1e6} USDC on Base from the local wallet`); return r }
      f.wallet.payer.refund(terms)
      if (!wall(r)) return r // the tool's own error: paying again from elsewhere would not change it
    }
  }
  if (f.creditKey && f.creditKey !== key) {
    if (!f.cap.reserve(micro || 1)) return { text: JSON.stringify({ ...hit, payer: `This call would pass CAELARA_MAX_SPEND ($${f.cap.capUsd} a day, $${f.cap.spentUsd()} spent today).` }), isError: true }
    const r = await call({ ...plain, CAELARA_API_KEY: f.creditKey })
    if (r.isError) f.cap.release(micro || 1)
    if (!wall(r)) return r
    refused = 'CAELARA_PAYER_KEY has no credits left.'
  }
  return refused ? { text: JSON.stringify({ ...hit, payer: refused }), isError: true } : first
}

export const paidCall = async (t: RegisteredTool, args: Record<string, unknown>, env: NodeJS.ProcessEnv, f: Funding, opts: Parameters<typeof callTool>[5]): Promise<Answer> => {
  const call: Call = (e) => callTool(t, args, e, undefined, undefined, opts)
  return payAndRetry(await call(env), env, call, f)
}
