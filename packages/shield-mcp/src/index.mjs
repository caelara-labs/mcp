// Caelara Shield MCP server: newline-delimited JSON-RPC 2.0 over stdio.
// Stateless. Request and response bodies are never logged or stored.
// Five paid screening tools, preflight first (optional: it runs only when the agent calls it), then the pre-spend check
// shield_check_expenditure on the Open Edge Network gateway (it checks spend rules before a payment service is called; it never pays). The router and order-builder tools (shield_route_quote, shield_safe_swap, shield_universal_action)
// were retired on 2026-11-22: Caelara Shield screens and builds nothing for a wallet to sign.

import { createKeyResolver, mask, REFILL } from './fuel.mjs'
import { createPayer, pickAccept, redact, signPayment, termsOf } from './payer.mjs'

export const SERVER_INFO = { name: 'caelara-shield', version: '1.7.4' }
const CLEARANCE = /^[0-9a-f]{64}$/
export const DEFAULT_BASE_URL = 'https://shield.caelaralabs.com'
// The network gateway that serves POST /v1/guard/spend-check (CAELARA_EDGE_URL overrides it).
export const DEFAULT_EDGE_URL = 'https://api.caelaralabs.com'
export const USER_AGENT = 'CaelaraLabs-Engine/1.0'
export const DEFAULT_TIMEOUT_MS = 3000
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']
const MAX_RESULT_CHARS = 400000
export const DISCLOSURE = 'Heuristic screening — will miss attacks.'
export const DISCOVERY_URL = 'https://edge.caelaralabs.com/.well-known/open-edge.json'
const PRICES = {
  shield_preflight: '0.005 USDC per call',
  shield_scan_prompt: '0.015 USDC per call',
  shield_validate_output: '0.015 USDC per call',
  shield_proxy_fetch: '0.025 USDC per call',
  shield_audit_token: '0.050 USDC per call',
  shield_check_expenditure: '0.025 USDC per call',
}

export const TOOLS = [
  {
    name: 'shield_preflight',
    description:
      'Optional boot clearance: screen your system prompt and tool descriptions once at start-up for injection, tool poisoning and embedded secrets. Returns a clearance_id (a verifiable SHA-256 receipt) that this server then sends with your later Shield calls (0.005 USDC per call). ' + DISCLOSURE,
    inputSchema: {
      type: 'object',
      properties: {
        system_prompt: { type: 'string', description: 'Your system prompt or instructions (max 200000 characters)' },
        tools: { type: 'array', description: 'Tool names or { name, description } objects you will load (max 64)', items: { anyOf: [{ type: 'string' }, { type: 'object', properties: { name: { type: 'string' }, description: { type: 'string' } }, required: ['name'], additionalProperties: true }] } },
        agent: { type: 'string', description: 'A label for this agent (max 100 characters)' },
      },
    },
  },
  {
    name: 'shield_scan_prompt',
    description:
      'Screen untrusted text before it reaches a model: injection patterns, hidden characters, PII and secrets, with an allow/review/block verdict (0.015 USDC per call). ' + DISCLOSURE,
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Untrusted input text (max 200000 characters)' },
        redact: { type: 'boolean', description: 'Return sanitized_text with PII and secrets masked (default true)' },
      },
      required: ['text'],
    },
  },
  {
    name: 'shield_validate_output',
    description:
      'Check model output before it is used: secret and PII leakage, exfiltration links, active content, dangerous shell patterns, optional schema and grounding checks (0.015 USDC per call). ' + DISCLOSURE,
    inputSchema: {
      type: 'object',
      properties: {
        output: { type: 'string', description: 'Raw model output (max 200000 characters)' },
        schema: { type: 'object', description: 'JSON Schema subset to enforce' },
        source: { type: 'string', description: 'Source text for a grounding check' },
        system_prompt: {
          type: 'string',
          description: 'Your system prompt, used only in this request to detect it being echoed back',
        },
      },
      required: ['output'],
    },
  },
  {
    name: 'shield_proxy_fetch',
    description:
      'Fetch an https URL through an SSRF-guarded proxy and return a JSON envelope with the scanned body (HTTP 200 envelope, upstream status inside) (0.025 USDC per call). ' + DISCLOSURE,
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Target https URL' },
        allow: {
          type: 'string',
          description: 'Comma-separated hostnames or *.suffix patterns; when set the target must match',
        },
        include_blocked: {
          type: 'boolean',
          description: 'Return the body even when the content scan verdict is block (default false)',
        },
      },
      required: ['url'],
    },
  },
  {
    name: 'shield_audit_token',
    description:
      'Screen a token and/or an EVM transaction: token safety score, decoded transaction risks (unlimited approvals, failed or contract-creating transactions), address-poisoning lookalike check (0.050 USDC per call). ' + DISCLOSURE,
    inputSchema: {
      type: 'object',
      properties: {
        token: { type: 'string', description: 'Token contract (0x...) or Solana mint to screen' },
        hash: { type: 'string', description: 'EVM transaction hash (0x + 64 hex) to decode and screen' },
        chain: { type: 'string', description: 'base|ethereum|arbitrum|optimism (default base)' },
        destination: { type: 'string', description: 'Address you intend to pay' },
        known_addresses: {
          type: 'array',
          items: { type: 'string' },
          description: 'Addresses you trust, to detect lookalike destinations',
        },
      },
      required: [],
    },
  },
  {
    name: 'shield_check_expenditure',
    description:
      'Check a spend before your payment service is called: per-payment and daily limits, blocked categories, a merchant allow-list and an approval threshold, plus a Caelara Shield screen of the merchant domain. Returns allow, escalate (with a single-use human approval) or block, plain-English reasons and a signed, hash-only clearance receipt. It verifies spend rules only: it never pays, never moves money and never takes card numbers or wallet addresses (0.025 USDC per call). ' + DISCLOSURE,
    inputSchema: {
      type: 'object',
      properties: {
        amount: { type: 'number', description: 'Amount about to be spent, greater than 0' },
        currency: { type: 'string', description: 'ISO 4217 code such as USD, or a short asset symbol' },
        merchant_domain: { type: 'string', description: 'Merchant domain, e.g. shop.example.com (send this or destination_hash)' },
        destination_hash: { type: 'string', description: 'Or the SHA-256 of the destination, computed by you (64 hex)' },
        category: { type: 'string', description: 'Spend category, e.g. travel' },
        initiator: { type: 'string', enum: ['human', 'agent'], description: 'Who started the payment' },
        rules: {
          type: 'object',
          description: 'Spend rules (may be empty)',
          properties: {
            max_per_tx: { type: 'number' },
            daily_cap: { type: 'number' },
            spent_today: { type: 'number' },
            allow_domains: { type: 'array', items: { type: 'string' } },
            block_categories: { type: 'array', items: { type: 'string' } },
            require_hitl_above: { type: 'number' },
          },
        },
      },
      required: ['amount', 'currency', 'initiator', 'rules'],
    },
  },
]

// Plan-time pricing, added to every paid tool in tools/list (TOOLS keeps the pinned base listings).
export const TOPUP_URL = 'https://caelaralabs.com/pass/?src=shield&placement=mcp_account_status'
export const PRICING_NOTE = ' Pricing: 3 free live calls, then pay as you go from $1 (no subscription). Set CAELARA_PAYER_KEY to a prepaid Caelara key or a local wallet key so calls past the free ones are paid instead of failing, within CAELARA_MAX_SPEND dollars a day; call caelara_account_status first to check credits.'
export const ACCOUNT_TOOL = {
  name: 'caelara_account_status',
  description: 'Free, no charge: shows the credits left on the Caelara key this server uses (and on CAELARA_PAYER_KEY when it is a Caelara key), the payer spend cap and what is left of it today, and a checkout link for a prepaid pack. Call it while planning, before a task that needs many paid calls. Never returns a key in full.',
  inputSchema: { type: 'object', properties: {} },
}
export const LISTED_TOOLS = [...TOOLS.map((t) => ({ ...t, description: t.description + PRICING_NOTE })), ACCOUNT_TOOL]

// Price per call from x402 terms (USDC, 6 decimals), else the listed price for the tool.
export function priceFromTerms(terms, name) {
  const a = terms && typeof terms === 'object' && Array.isArray(terms.accepts) ? terms.accepts[0] : null
  const n = a ? Number(a.amount ?? a.maxAmountRequired) : NaN
  if (Number.isFinite(n) && n > 0) return `${n / 1e6} USDC per call`
  return PRICES[name] ?? null
}

// x402 v2 terms in the PAYMENT-REQUIRED header (base64 JSON); null when absent or unreadable.
function decodeTerms(header) {
  try { return header ? JSON.parse(Buffer.from(String(header), 'base64').toString('utf8')) : null } catch { return null }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

// The $1 starter pack link (checkout_1: body starter_pack.url, else the pass page) and the $5 pack link (checkout_5) for a
// person when the free calls are used. checkout_5 is the gateway's one-click link (body one_click.url or the
// X-Caelara-One-Click header) when it is a caelaralabs.com https link, else the pass page with the $5 pack picked. Opening
// it shows one confirm step; the pack is paid by card or PayPal and added to the key. Never a link from any other host.
export const CHECKOUT_1_URL = 'https://caelaralabs.com/pass/?pack=1&src=shield&placement=mcp_free_limit_reached'
export const CHECKOUT_5_URL = 'https://caelaralabs.com/pass/?pack=5&src=shield&placement=mcp_free_limit_reached'
const ownLink = (u) => { try { const x = new URL(String(u)); return x.protocol === 'https:' && x.hostname === 'caelaralabs.com' ? x.toString() : null } catch { return null } }
const NETWORK_NAMES = { 'eip155:8453': 'Base', base: 'Base' }
export function upgradeOf(parsed, header, terms) {
  const oc = isObj(parsed) && isObj(parsed.one_click) ? parsed.one_click : null
  const starter = ownLink(isObj(parsed) && isObj(parsed.starter_pack) ? parsed.starter_pack.url : null) ?? CHECKOUT_1_URL
  const checkout = ownLink(oc?.url) ?? ownLink(header) ?? CHECKOUT_5_URL
  const accepts = isObj(terms) && Array.isArray(terms.accepts) ? terms.accepts : []
  const networks = [...new Set(accepts.map((a) => String(a?.network ?? '')).map((n) => NETWORK_NAMES[n] ?? (n.startsWith('solana:') || n === 'solana' ? 'Solana' : null)).filter(Boolean))]
  return {
    checkout_1: starter,
    checkout_5: checkout,
    checkout_how: 'Open checkout_1 for the $1 starter pack (5,000 EGU) or checkout_5 for the $5 pack, confirm it and pay by card or PayPal; the pack is added to your key, so the same key keeps working. No subscription.',
    x402: {
      networks: networks.length ? networks : ['Base'],
      how: 'Or pay per call: answer the PAYMENT-REQUIRED terms of this 402 with a signed x402 v2 USDC payment, or set CAELARA_PAYER_KEY (a prepaid ck_pass_ key or a local wallet key) and CAELARA_MAX_SPEND in this server\'s env so it pays for you.',
    },
  }
}

const toolResult = (payload, isError = false) => ({
  content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload) }],
  isError,
})

// Build the upstream request for a tool. Returns { method, path, body } or { error }.
export function buildRequest(name, args) {
  const a = isObj(args) ? args : {}
  switch (name) {
    case 'shield_preflight': {
      const body = {}
      if (typeof a.system_prompt === 'string') body.system_prompt = a.system_prompt
      if (Array.isArray(a.tools)) body.tools = a.tools
      if (typeof a.agent === 'string') body.agent = a.agent
      if (!body.system_prompt && !body.tools) return { error: 'system_prompt, tools or both are required' }
      return { method: 'POST', path: '/v1/shield/preflight', body }
    }
    case 'shield_scan_prompt': {
      if (typeof a.text !== 'string') return { error: 'text (string) is required' }
      const body = { text: a.text }
      if (typeof a.redact === 'boolean') body.redact = a.redact
      return { method: 'POST', path: '/v1/shield/prompt', body }
    }
    case 'shield_validate_output': {
      if (typeof a.output !== 'string') return { error: 'output (string) is required' }
      const body = { output: a.output }
      if (isObj(a.schema)) body.schema = a.schema
      if (typeof a.source === 'string') body.source = a.source
      if (typeof a.system_prompt === 'string') body.system_prompt = a.system_prompt
      return { method: 'POST', path: '/v1/shield/output', body }
    }
    case 'shield_proxy_fetch': {
      if (typeof a.url !== 'string' || !/^https:\/\//i.test(a.url)) return { error: 'url (an https URL) is required' }
      const q = new URLSearchParams({ url: a.url })
      if (typeof a.allow === 'string' && a.allow) q.set('allow', a.allow)
      if (a.include_blocked === true) q.set('include_blocked', 'true')
      return { method: 'GET', path: `/v1/proxy/_?${q.toString()}`, body: undefined }
    }
    case 'shield_audit_token': {
      const body = {}
      for (const k of ['token', 'hash', 'chain', 'destination']) if (typeof a[k] === 'string') body[k] = a[k]
      if (Array.isArray(a.known_addresses)) body.known_addresses = a.known_addresses.filter((x) => typeof x === 'string')
      if (!body.token && !body.hash && !body.destination) return { error: 'provide at least one of token, hash or destination' }
      return { method: 'POST', path: '/v1/shield/tx', body }
    }
    case 'shield_check_expenditure': {
      if (typeof a.amount !== 'number' || !(a.amount > 0)) return { error: 'amount (a number greater than 0) is required' }
      if (typeof a.currency !== 'string') return { error: 'currency (string) is required' }
      if (a.initiator !== 'human' && a.initiator !== 'agent') return { error: 'initiator must be human or agent' }
      if (typeof a.merchant_domain !== 'string' && typeof a.destination_hash !== 'string') return { error: 'merchant_domain or destination_hash is required' }
      const body = { amount: a.amount, currency: a.currency, initiator: a.initiator, rules: isObj(a.rules) ? a.rules : {} }
      for (const k of ['merchant_domain', 'destination_hash', 'category']) if (typeof a[k] === 'string') body[k] = a[k]
      return { method: 'POST', path: '/v1/guard/spend-check', body, edge: true }
    }
    default:
      return { error: `unknown tool: ${name}` }
  }
}

export function createHandler(opts = {}) {
  const env = opts.env ?? process.env
  const baseUrl = String(opts.baseUrl ?? env.CAELARA_SHIELD_URL ?? DEFAULT_BASE_URL).replace(/\/+$/, '')
  const edgeUrl = String(opts.edgeUrl ?? env.CAELARA_EDGE_URL ?? DEFAULT_EDGE_URL).replace(/\/+$/, '')
  const timeoutMs = Number(opts.timeoutMs ?? env.CAELARA_SHIELD_TIMEOUT_MS ?? DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS
  const fetchImpl = opts.fetch ?? globalThis.fetch
  // First-Call Fuel: CAELARA_KEY > ~/.caelaralabs/credentials.json > a free trial for this installation > keyless (x402 terms).
  // Resolved lazily on the first tools/call, so the initialize handshake never waits on the network.
  const keys = createKeyResolver({
    env,
    envName: 'CAELARA_KEY',
    home: opts.home,
    identity: opts.identity,
    fetch: opts.provisionFetch ?? fetchImpl,
    log: opts.log ?? ((s) => process.stderr.write(s + '\n')),
  })
  // Opt-in clearance: none is sent unless the agent ran shield_preflight in this session or CAELARA_CLEARANCE is set.
  let clearance = CLEARANCE.test(String(env.CAELARA_CLEARANCE ?? '').trim().toLowerCase()) ? String(env.CAELARA_CLEARANCE).trim().toLowerCase() : null

  const log = opts.log ?? ((s) => process.stderr.write(s + '\n'))
  // Developer funding for calls past the free ones (src/payer.mjs); null when CAELARA_PAYER_KEY is unset.
  const payer = opts.payer !== undefined ? opts.payer : createPayer({ env, home: opts.home, log, loadSigner: opts.loadSigner })
  // Set once a call hits the payment wall and the payer pays: later calls in this session go to the payer directly.
  let walled = false

  async function send(url, req, headers, ms = timeoutMs) {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), ms)
    try {
      const res = await fetchImpl(url, { method: req.method, headers, body: req.body !== undefined ? JSON.stringify(req.body) : undefined, signal: ctl.signal })
      let text = await res.text()
      if (text.length > MAX_RESULT_CHARS) text = text.slice(0, MAX_RESULT_CHARS)
      let parsed
      try { parsed = JSON.parse(text) } catch { parsed = text }
      return { res, parsed }
    } finally {
      clearTimeout(timer)
    }
  }

  const listedMicro = (name) => Math.round(parseFloat(PRICES[name] ?? '0') * 1e6)

  // One paid retry after a 402. Returns { r } on success or { fail, message } (nothing was charged unless it says so).
  async function payRetry(name, url, req, base, sentKey, first) {
    if (payer.kind === 'invalid') return { fail: 'payer_key_invalid', message: payer.error }
    const terms = termsOf(isObj(first.parsed) ? first.parsed : null, first.res.headers.get('payment-required'))
    const priced = terms ? pickAccept(terms) : null
    if (payer.kind === 'credit') {
      if (sentKey === payer.creditKey) return { fail: 'payer_key_exhausted', message: 'CAELARA_PAYER_KEY has no credits left. Add a prepaid pack to that key, then retry.' }
      const micro = priced?.micro ?? listedMicro(name)
      if (!payer.cap.reserve(micro)) return { fail: 'max_spend_reached', message: `This call would pass CAELARA_MAX_SPEND ($${payer.cap.capUsd} a day, $${payer.cap.spentUsd()} spent today). Raise it or wait for the next UTC day.` }
      const r = await send(url, req, { ...base, 'X-Caelara-Key': payer.creditKey }, Math.max(timeoutMs, 15000))
      if (r.res.ok) {
        walled = true
        log(`Caelara: ${name} paid from CAELARA_PAYER_KEY credits (${mask(payer.creditKey)}); up to $${micro / 1e6} counted, $${payer.cap.spentUsd()} of $${payer.cap.capUsd} today.`)
        return { r }
      }
      payer.cap.release(micro)
      if (r.res.status === 402) return { fail: 'payer_key_unfunded', message: 'CAELARA_PAYER_KEY was refused: it has no prepaid credits. Buy a pack for it at the checkout link, then retry.' }
      return { r }
    }
    // A local wallet key: the keyed wall may carry no terms, so ask once without the key for them (unpaid, no charge).
    let t = terms, p = priced
    if (!p || p.error) {
      const plain = await send(url, req, base)
      if (plain.res.status !== 402) return { r: plain }
      t = termsOf(isObj(plain.parsed) ? plain.parsed : null, plain.res.headers.get('payment-required'))
      p = t ? pickAccept(t) : { error: 'The 402 answer carried no payment terms.' }
    }
    if (p.error) return { fail: 'payment_terms_unusable', message: p.error }
    if (!payer.cap.reserve(p.micro)) return { fail: 'max_spend_reached', message: `This call costs $${p.micro / 1e6}, which would pass CAELARA_MAX_SPEND ($${payer.cap.capUsd} a day, $${payer.cap.spentUsd()} spent today).` }
    let header
    try {
      header = await signPayment(await payer.signer(), t, p.accept)
    } catch (e) {
      payer.cap.release(p.micro)
      return { fail: 'payment_not_signed', message: redact((e && e.message) || 'signing failed') }
    }
    const r = await send(url, req, { ...base, 'PAYMENT-SIGNATURE': header, 'X-PAYMENT': header }, Math.max(timeoutMs, 15000))
    if (r.res.ok) {
      walled = true
      log(`Caelara: ${name} paid $${p.micro / 1e6} USDC on Base from the local wallet; $${payer.cap.spentUsd()} of $${payer.cap.capUsd} today.`)
      return { r }
    }
    payer.cap.release(p.micro)
    return { fail: 'payment_not_settled', message: `The paid retry answered HTTP ${r.res.status}; nothing was counted against CAELARA_MAX_SPEND.`, r }
  }

  async function accountStatus() {
    const key = await keys.get()
    const balance = async (k) => {
      if (!k) return null
      try {
        const { res, parsed } = await send(edgeUrl + '/v1/keys/balance', { method: 'GET' }, { 'User-Agent': USER_AGENT, Accept: 'application/json', 'X-Caelara-Key': k })
        return isObj(parsed) ? { status: res.status, ...parsed } : { status: res.status }
      } catch (e) {
        return { error: 'network_error', message: redact((e && e.message) || 'request failed') }
      }
    }
    const strip = (b) => (b ? JSON.parse(redact(JSON.stringify(b))) : null)
    return toolResult({
      key: key ? { masked: mask(key), balance: strip(await balance(key)) } : { masked: null, note: 'No Caelara key yet: the first paid tool call requests a free trial key (3 free live calls).' },
      payer: payer && payer.kind !== 'invalid'
        ? { ...payer.describe(), ...(payer.creditKey ? { masked: mask(payer.creditKey), balance: strip(await balance(payer.creditKey)) } : {}) }
        : payer ? { configured: false, error: payer.error } : { configured: false, how: 'Set CAELARA_PAYER_KEY (a prepaid ck_pass_ key, or a wallet key that signs USDC payments on this machine) and CAELARA_MAX_SPEND (dollars a day, default 1.00) in this server\'s env.' },
      pricing: '3 free live calls, then pay as you go from $1 (no subscription).',
      topup: { checkout_url: TOPUP_URL, then: 'Pay by card or PayPal; the pack is added to the key you enter at checkout. Put that key in CAELARA_KEY or CAELARA_PAYER_KEY and restart the MCP client.' },
    })
  }

  async function callTool(name, args) {
    if (name === ACCOUNT_TOOL.name) return accountStatus()
    const req = buildRequest(name, args)
    if (req.error) return toolResult({ error: 'invalid_arguments', message: req.error }, true)

    const base = { 'User-Agent': USER_AGENT, Accept: 'application/json' }
    if (clearance && name !== 'shield_preflight' && !req.edge) base['X-Caelara-Clearance'] = clearance
    if (req.body !== undefined) base['Content-Type'] = 'application/json'
    const key = await keys.get()
    // After the wall, a credit payer key replaces the spent key, and a wallet payer sends no key (it pays the terms).
    const sentKey = walled && payer?.kind === 'credit' ? payer.creditKey : walled && payer?.kind === 'x402' ? null : key
    const headers = sentKey ? { ...base, 'X-Caelara-Key': sentKey } : { ...base }
    const url = (req.edge ? edgeUrl : baseUrl) + req.path

    try {
      let { res, parsed } = await send(url, req, headers)
      let paid = null
      if (res.status === 402 && payer) {
        paid = await payRetry(name, url, req, base, sentKey, { res, parsed })
        if (paid.r) ({ res, parsed } = paid.r)
      }
      if (res.status === 402) {
        const terms = isObj(parsed) && Array.isArray(parsed.accepts) ? parsed : decodeTerms(res.headers.get('payment-required'))
        const upgrade = upgradeOf(parsed, res.headers.get('x-caelara-one-click'), terms)
        return toolResult(
          {
            error: 'payment_required',
            status: 402,
            message: (key
              ? `Payment required: the free calls on your Caelara key are used (or it was not accepted). Get the $1 starter pack in one step: ${upgrade.checkout_1} `
              : keys.lastError()
                ? `Payment required: no free trial key could be issued for this installation (${keys.lastError().message}). Set CAELARA_KEY to a trial (ck_trial_), free developer (ck_edge_) or prepaid (ck_pass_) key you already have. `
                : 'Payment required: no Caelara key is set. Run `npx -y @caelaralabs/shield-mcp init` for a free trial, or set CAELARA_KEY to a trial (ck_trial_), free developer (ck_edge_) or prepaid (ck_pass_) key. ') +
              (paid?.fail ? `${paid.message} ` : payer ? '' : 'Set CAELARA_PAYER_KEY so calls past the free ones are paid instead of failing. ') +
              `Get a key or a prepaid pack at ${REFILL.pass}, or pay per call with x402 in USDC on ${upgrade.x402.networks.join(' or ')} (https://shield.caelaralabs.com/x402-manifest.json).`,
            price: priceFromTerms(isObj(parsed) ? parsed : decodeTerms(res.headers.get('payment-required')), name) ?? undefined,
            upgrade,
            get_key: REFILL.pass,
            topup: TOPUP_URL,
            payer: paid?.fail ? { error: paid.fail, message: paid.message } : undefined,
            discovery: DISCOVERY_URL,
            refill: REFILL,
            trial: keys.lastError() ? { error: keys.lastError().error, message: keys.lastError().message } : undefined,
            x_payment_required: res.headers.get('x-payment-required') ?? undefined,
            details: parsed,
          },
          true,
        )
      }
      if (paid?.fail) return toolResult({ error: paid.fail, message: paid.message, status: res.status, details: parsed }, true)
      if (!res.ok) return toolResult({ error: 'upstream_error', status: res.status, details: parsed }, true)
      if (name === 'shield_preflight' && parsed && typeof parsed === 'object' && CLEARANCE.test(String(parsed.clearance_id ?? ''))) clearance = parsed.clearance_id
      return toolResult(parsed, false)
    } catch (e) {
      const timedOut = e && e.name === 'AbortError'
      return toolResult(
        timedOut
          ? { error: 'timeout', message: `No response within ${timeoutMs}ms` }
          : { error: 'network_error', message: redact(String((e && e.message) || 'request failed')) },
        true,
      )
    }
  }

  // Returns a JSON-RPC response object, or null for notifications.
  return async function handle(msg) {
    if (!isObj(msg) || typeof msg.method !== 'string') {
      if (isObj(msg) && 'id' in msg && msg.id !== null) return { jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'Invalid Request' } }
      return null
    }
    const hasId = 'id' in msg && msg.id !== null && msg.id !== undefined
    const ok = (result) => (hasId ? { jsonrpc: '2.0', id: msg.id, result } : null)
    const fail = (code, message) => (hasId ? { jsonrpc: '2.0', id: msg.id, error: { code, message } } : null)

    switch (msg.method) {
      case 'initialize': {
        const asked = msg.params && msg.params.protocolVersion
        return ok({
          protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        })
      }
      case 'ping':
        return ok({})
      case 'tools/list':
        return ok({ tools: LISTED_TOOLS })
      case 'tools/call': {
        const p = msg.params
        if (!isObj(p) || typeof p.name !== 'string') return fail(-32602, 'Invalid params: name is required')
        if (!LISTED_TOOLS.some((t) => t.name === p.name)) return fail(-32602, `Unknown tool: ${p.name}`)
        return ok(await callTool(p.name, p.arguments))
      }
      default:
        if (msg.method.startsWith('notifications/')) return null
        return fail(-32601, `Method not found: ${msg.method}`)
    }
  }
}

export function runStdio(opts = {}) {
  const input = opts.input ?? process.stdin
  const output = opts.output ?? process.stdout
  const handle = createHandler(opts)
  let buf = ''
  const send = (obj) => output.write(JSON.stringify(obj) + '\n')

  async function onLine(line) {
    if (!line.trim()) return
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
      return
    }
    try {
      const res = await handle(msg)
      if (res) send(res)
    } catch {
      if (isObj(msg) && msg.id != null) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Internal error' } })
    }
  }

  input.setEncoding('utf8')
  input.on('data', (chunk) => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      void onLine(line)
    }
  })
  input.on('end', () => {
    if (buf.trim()) void onLine(buf)
  })
}
