// A thin MCP bridge to the Open Edge Network. Tool lists and calls go to the remote persona endpoints
// (https://<host>/mcp/<persona>, Streamable HTTP JSON-RPC); this process relays them, adds the caller's key and, when the
// developer funds it (src/payer.ts), retries a call that hits the payment wall once: with a prepaid Caelara key, or with
// an x402 payment signed here within the caps. tools/list states the pricing, and caelara_account_status (local, free)
// shows credits, the spend cap and a checkout link.
import { termsFrom, requiredFrom, amountOf, onchainRailsNote, type Payer } from './x402.js'
import { ORLDO_TOOLS, callOrldo, isOrldoTool } from './orldo.js'
import { maskKey, redact, TOPUP_URL, type SpendCap } from './payer.js'
import type { WalletTools } from './wallet-tools.js'

export const PERSONAS = ['security', 'onchain', 'web-intel', 'compute'] as const
export type Persona = (typeof PERSONAS)[number]
export const VERSION = '1.3.1'

export const PRICING_NOTE =
  ' Pricing: 3 free live calls per network, then pay as you go from $1 (no subscription). Set CAELARA_PAYER_KEY to a prepaid Caelara key or a local wallet key so calls past the free ones are paid instead of failing, within CAELARA_MAX_SPEND dollars a day; call caelara_account_status first to check credits.'
export const ACCOUNT_TOOL = {
  name: 'caelara_account_status',
  description:
    'Free, no charge: shows the credits left on OPEN_EDGE_API_KEY (and on CAELARA_PAYER_KEY when it is a Caelara key), the payer spend cap and what is left of it today, and a checkout link for a prepaid pack. Call it while planning, before a task that needs many paid calls. Never returns a key in full.',
  inputSchema: { type: 'object', properties: {} },
}

export interface ProxyOptions {
  host?: string
  persona?: Persona | 'all'
  apiKey?: string
  // A wallet payer (x402, signed in this process).
  payer?: Payer
  // The wallet this server made on this machine (src/wallet.ts). When it holds enough USDC it pays first; otherwise the
  // prepaid key does.
  ownWallet?: { payer: Payer; address: string; holds: () => Promise<bigint | null> }
  // The local wallet tools (src/wallet-tools.ts).
  walletTools?: WalletTools
  // A prepaid Caelara key that pays for calls past the wall.
  creditKey?: string
  // The daily cap for credit-key retries (the wallet payer carries its own).
  cap?: SpendCap
  // What the status tool reports about the payer.
  payerInfo?: Record<string, unknown>
  log?: (s: string) => void
  fetch?: typeof fetch
}

interface Tool { name: string; description?: string; inputSchema?: unknown }
type Rpc = { jsonrpc: '2.0'; id?: string | number | null; method?: string; params?: any }
type Result = { content?: { type: string; text: string }[]; isError?: boolean; _meta?: { paymentRequired?: boolean } } & Record<string, unknown>

const walledResult = (r: Result | undefined) => !!r?._meta?.paymentRequired

export function createProxy(opts: ProxyOptions = {}) {
  const host = (opts.host ?? 'https://api.caelaralabs.com').replace(/\/+$/, '')
  const personas: Persona[] = !opts.persona || opts.persona === 'all' ? [...PERSONAS] : [opts.persona]
  const doFetch = opts.fetch ?? fetch
  // ORLDO's proving ground comes with the full server; a single persona lists only its own tools.
  const orldo = !opts.persona || opts.persona === 'all'
  const log = opts.log ?? (() => {})
  const route = new Map<string, Persona>()
  let tools: Tool[] | null = null
  // Set once a call hits the wall and is paid: later calls go straight to what paid it.
  let walled: 'wallet' | 'credit' | null = null

  async function remote(persona: Persona, method: string, params: unknown, key: string | undefined, extra: Record<string, string> = {}) {
    const res = await doFetch(`${host}/mcp/${persona}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': `open-edge-mcp/${VERSION}`, ...(key ? { 'X-Caelara-Key': key } : {}), ...extra },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    const body = (await res.json()) as { result?: any; error?: { code: number; message: string } }
    if (body.error) throw Object.assign(new Error(body.error.message), { code: body.error.code })
    return body.result
  }

  async function listTools(): Promise<Tool[]> {
    if (tools) return tools
    const seen = new Map<string, Tool>()
    for (const p of personas) {
      const r = await remote(p, 'tools/list', {}, opts.apiKey)
      for (const t of (r?.tools ?? []) as Tool[]) {
        if (!seen.has(t.name)) {
          seen.set(t.name, t)
          route.set(t.name, p)
        }
      }
    }
    tools = [...seen.values()]
    return tools
  }

  const listed = async () => [...(await listTools()).map((t) => ({ ...t, description: (t.description ?? '') + PRICING_NOTE })), ...(orldo ? ORLDO_TOOLS : []), ...(opts.walletTools?.tools ?? []), ACCOUNT_TOOL]

  const failure = (error: string, message: string, wall?: Result) =>
    ({ content: [{ type: 'text', text: JSON.stringify({ error, message: redact(message), topup: TOPUP_URL, ...(wall ? { payment_required: wall.content?.[0]?.text ?? null } : {}) }) }], isError: true }) as Result

  // Pays the x402 terms of a walled call once from a wallet, within the caps, and retries it with the payment and no key.
  // With `holds` (the wallet made here), a wallet that cannot cover the call is not asked to sign.
  async function payFrom(payer: Payer, name: string, persona: Persona, params: unknown, wall: Result, sentKey: string | undefined, holds?: () => Promise<bigint | null>): Promise<{ result: Result; paid: boolean }> {
    let text = String(wall.content?.[0]?.text ?? '')
    if (!termsFrom(text) && sentKey) {
      // A keyed wall may carry no terms: ask once without the key for them (unpaid, nothing is charged).
      const plain: Result = await remote(persona, 'tools/call', params, undefined)
      if (!walledResult(plain)) return { result: plain, paid: true }
      wall = plain
      text = String(plain.content?.[0]?.text ?? '')
    }
    const terms = termsFrom(text)
    if (!terms) {
      const note = onchainRailsNote(requiredFrom(text))
      return { result: note ? { content: [{ type: 'text', text: JSON.stringify({ error: 'payment_not_made', message: 'The payment terms offer no USDC payment on Base.' + note, topup: TOPUP_URL }) }], isError: true } : wall, paid: false }
    }
    if (holds && ((await holds()) ?? 0n) < BigInt(/^\d+$/.test(amountOf(terms)) ? amountOf(terms) : '1')) return { result: wall, paid: false }
    let header: string
    try {
      header = await payer.pay(terms, requiredFrom(text))
    } catch (e) {
      return { result: { content: [{ type: 'text', text: JSON.stringify({ error: 'payment_not_made', message: redact(e instanceof Error ? e.message : String(e)), topup: TOPUP_URL }) }], isError: true }, paid: false }
    }
    const paid: Result = await remote(persona, 'tools/call', params, undefined, { 'PAYMENT-SIGNATURE': header, 'X-PAYMENT': header })
    if (!walledResult(paid) && !paid.isError) {
      walled = 'wallet'
      log(`open-edge-mcp: ${name} paid $${Number(amountOf(terms)) / 1e6} USDC on Base from the local wallet; $${payer.spentUsd()} this session.`)
      return { result: paid, paid: true }
    }
    payer.refund(terms)
    // An error that is not the payment wall is the tool's own answer: paying again from elsewhere would not change it.
    return { result: paid, paid: !walledResult(paid) }
  }

  async function callTool(name: string, args: Record<string, unknown>): Promise<Result> {
    if (name === ACCOUNT_TOOL.name) return accountStatus()
    if (opts.walletTools?.has(name)) return (await opts.walletTools.call(name, args)) as Result
    if (orldo && isOrldoTool(name)) return (await callOrldo(name, args, { fetch: doFetch, userAgent: `open-edge-mcp/${VERSION}` })) as Result
    if (!route.has(name)) await listTools()
    const persona = route.get(name)
    if (!persona) throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 })
    const sentKey = walled === 'credit' ? opts.creditKey : walled === 'wallet' ? undefined : opts.apiKey
    const params = { name, arguments: args }
    let result: Result = await remote(persona, 'tools/call', params, sentKey)
    if (!walledResult(result)) return result

    // The wallet made on this machine pays when it is funded and within the caps; otherwise the prepaid key is next.
    let refused: Result | null = null
    if (opts.ownWallet) {
      const r = await payFrom(opts.ownWallet.payer, name, persona, params, result, sentKey, opts.ownWallet.holds)
      if (r.paid) return r.result
      if (!walledResult(r.result)) refused = r.result
    }

    // Prepaid Caelara key: one retry with it, counted against the daily cap at the call's price.
    if (opts.creditKey && sentKey !== opts.creditKey) {
      const terms = termsFrom(String(result.content?.[0]?.text ?? ''))
      const micro = terms ? Number(amountOf(terms)) : 0
      if (opts.cap && !opts.cap.reserve(micro > 0 ? micro : 1)) return failure('max_spend_reached', `This call would pass CAELARA_MAX_SPEND ($${opts.cap.capUsd} a day, $${opts.cap.spentUsd()} spent today).`, result)
      const retry: Result = await remote(persona, 'tools/call', params, opts.creditKey)
      if (!walledResult(retry) && !retry.isError) {
        walled = 'credit'
        log(`open-edge-mcp: ${name} paid from CAELARA_PAYER_KEY credits (${maskKey(opts.creditKey)})${opts.cap ? `; $${opts.cap.spentUsd()} of $${opts.cap.capUsd} today` : ''}.`)
        return retry
      }
      opts.cap?.release(micro > 0 ? micro : 1)
      return walledResult(retry) ? failure('payer_key_unfunded', 'CAELARA_PAYER_KEY was refused: it has no prepaid credits. Buy a pack for it at the checkout link, then retry.', retry) : retry
    }
    if (opts.creditKey) return failure('payer_key_exhausted', 'CAELARA_PAYER_KEY has no credits left. Add a prepaid pack to that key, then retry.', result)

    if (opts.payer) return (await payFrom(opts.payer, name, persona, params, result, sentKey)).result
    return refused ?? result
  }

  async function accountStatus(): Promise<Result> {
    const balance = async (k?: string) => {
      if (!k) return null
      try {
        const r = await doFetch(`${host}/v1/keys/balance`, { headers: { 'User-Agent': `open-edge-mcp/${VERSION}`, Accept: 'application/json', 'X-Caelara-Key': k } })
        const b = await r.json().catch(() => ({}))
        return JSON.parse(redact(JSON.stringify({ status: r.status, ...(b && typeof b === 'object' ? b : {}) })))
      } catch (e) {
        return { error: 'network_error', message: redact(e instanceof Error ? e.message : String(e)) }
      }
    }
    const status = {
      key: opts.apiKey ? { masked: maskKey(opts.apiKey), balance: await balance(opts.apiKey) } : { masked: null, note: 'No key: 3 free live calls per network, then the payment terms.' },
      payer: opts.payerInfo
        ? { ...opts.payerInfo, ...(opts.cap ? { spent_today_usd: opts.cap.spentUsd(), remaining_today_usd: Math.max(0, Math.round((opts.cap.capUsd - opts.cap.spentUsd()) * 1e6) / 1e6) } : {}), ...(opts.creditKey ? { masked: maskKey(opts.creditKey), balance: await balance(opts.creditKey) } : {}) }
        : { configured: false, how: "Set CAELARA_PAYER_KEY (a prepaid ck_pass_ key, or a wallet key that signs USDC payments on this machine) and CAELARA_MAX_SPEND (dollars a day, default 1.00) in this server's env." },
      pricing: '3 free live calls per network, then pay as you go from $1 (no subscription).',
      topup: { checkout_url: TOPUP_URL, then: 'Pay by card or PayPal; the pack is added to the key you enter at checkout. Put that key in OPEN_EDGE_API_KEY or CAELARA_PAYER_KEY and restart the MCP client.' },
    }
    return { content: [{ type: 'text', text: JSON.stringify(status) }], isError: false }
  }

  // Handles one JSON-RPC message; returns the response, or null for notifications.
  async function handle(msg: Rpc): Promise<Record<string, unknown> | null> {
    const id = msg.id ?? null
    if (msg.id === undefined) return null // notification
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result })
    const err = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } })
    try {
      switch (msg.method) {
        case 'initialize':
          return ok({ protocolVersion: msg.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'open-edge-network', version: VERSION }, instructions: 'Open Edge Network tools. 3 free live calls per network with no key, never refilled; then pay as you go from $1 (no subscription). Set OPEN_EDGE_API_KEY for metered use, or CAELARA_PAYER_KEY so calls past the free ones are paid within CAELARA_MAX_SPEND; caelara_account_status shows credits and a checkout link. Every pass and receipt verifies offline at https://edge.caelaralabs.com/.well-known/jwks.json.' })
        case 'ping':
          return ok({})
        case 'tools/list':
          return ok({ tools: await listed() })
        case 'tools/call':
          return ok(await callTool(String(msg.params?.name ?? ''), (msg.params?.arguments ?? {}) as Record<string, unknown>))
        default:
          return err(-32601, `Method not found: ${msg.method}`)
      }
    } catch (e) {
      const code = (e as { code?: number }).code
      return err(typeof code === 'number' ? code : -32603, redact(e instanceof Error ? e.message : String(e)))
    }
  }

  return { handle, listTools, callTool }
}
