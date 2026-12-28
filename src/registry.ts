// Tool registry for the ten Caelara Labs suites.
// Startup uses the bundled snapshot (instant, works offline). A background refresh then reads each suite's live
// tool list (POST /mcp tools/list) and its agent card (GET /.well-known/agent.json) for live p50/p95 latency.
import { z } from 'zod'
import snapshot from './snapshot.json' with { type: 'json' }

export const ALL_SUITES = ['api', 'social', 'agent', 'compliance', 'ecom', 'seo', 'docs', 'crypto', 'geo', 'media'] as const
export type SuiteId = (typeof ALL_SUITES)[number]

export const SUITE_NAMES: Record<SuiteId, string> = {
  api: 'Web Intelligence', social: 'Social Analytics', agent: 'Agent Safety', compliance: 'Compliance & Trust',
  ecom: 'E-Commerce Intelligence', seo: 'SEO & GEO Readiness', docs: 'Document Utilities', crypto: 'On-Chain Intelligence',
  geo: 'Global Locale', media: 'Dynamic Media',
}

export interface UpstreamTool { name: string; description: string; inputSchema: Record<string, unknown> }
export interface Telemetry { p50Ms: number | null; p95Ms: number | null; measuredAt: string | null }
export interface RegisteredTool {
  name: string // caelara_<suite>_<tool>
  suite: SuiteId
  upstreamName: string
  description: string
  inputSchema: Record<string, unknown>
}

const SuiteList = z.array(z.enum(ALL_SUITES)).min(1)

// --suites=a,b or CAELARA_SUITES=a,b; default all ten. Unknown names are rejected with a clear message.
export function selectSuites(argv: string[], env: NodeJS.ProcessEnv): SuiteId[] {
  const flag = argv.find((a) => a.startsWith('--suites='))?.slice('--suites='.length)
  const raw = (flag ?? env.CAELARA_SUITES ?? '').trim()
  if (!raw) return [...ALL_SUITES]
  const parsed = SuiteList.safeParse(raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))
  if (!parsed.success) throw new Error(`Unknown suite in "${raw}". Valid suites: ${ALL_SUITES.join(', ')}`)
  return [...new Set(parsed.data)]
}

export const host = (s: SuiteId) => `https://${s}.caelaralabs.com`
export const PASS_URL = 'https://caelaralabs.com/pass/?src=workbench'
export const DISCOVERY_URL = 'https://edge.caelaralabs.com/.well-known/open-edge.json'

// Price per call from x402 terms (USDC, 6 decimals), or null when the terms do not say.
export function priceFromTerms(terms: unknown): string | null {
  const accepts = terms && typeof terms === 'object' ? (terms as { accepts?: unknown }).accepts : undefined
  const a = Array.isArray(accepts) ? (accepts[0] as { amount?: unknown; maxAmountRequired?: unknown } | undefined) : undefined
  const n = a ? Number(a.amount ?? a.maxAmountRequired) : NaN
  return Number.isFinite(n) && n > 0 ? `${n / 1e6} USDC per call` : null
}

// The network's free pool is spent (the suite says free_calls_exhausted, or the trial service refused a key as rate_limited):
// a free trial is no longer on offer here, so the answer points to a prepaid key or x402 only.
export const EXHAUSTED_MESSAGE = "Payment required: this network's 3 free live calls are used up. Set CAELARA_API_KEY to a prepaid key (ck_pass_) from https://caelaralabs.com/pass/?src=mcp (from $1, no subscription), or pay per call with x402 in USDC on Base (CAELARA_X402_PAYMENT)."
export function freePoolSpent(terms: unknown, trialError?: { error?: string } | null): boolean {
  return (!!terms && typeof terms === 'object' && (terms as { free_calls_exhausted?: unknown }).free_calls_exhausted === true) || trialError?.error === 'rate_limited'
}

// A readable payment_required tool result: price, where to get a key or a prepaid pack, and the raw x402 terms. Never the key.
export function paymentRequired(terms: unknown, hasKey: boolean, trialError?: { error?: string } | null): string {
  const message = freePoolSpent(terms, trialError)
    ? EXHAUSTED_MESSAGE
    : (hasKey
      ? 'Payment required: your Caelara key was not accepted or has no calls left. '
      : 'Payment required: no Caelara key is set. Run npx -y @caelaralabs/mcp init for a free trial, or set CAELARA_API_KEY to a trial (ck_trial_), free developer (ck_edge_) or prepaid (ck_pass_) key. ') +
      `Get a key or a prepaid pack at ${PASS_URL}, or pay per call with x402 in USDC on Base (CAELARA_X402_PAYMENT).`
  return JSON.stringify({ error: 'payment_required', status: 402, message, price: priceFromTerms(terms) ?? undefined, get_key: PASS_URL, discovery: DISCOVERY_URL, terms })
}

function decodeTerms(header: string | null): unknown {
  try { return header ? JSON.parse(Buffer.from(header, 'base64').toString('utf8')) : null } catch { return null }
}
// A suite tool already namespaced with its own suite (crypto__multi_regime on crypto) is not prefixed twice:
// caelara_crypto_multi_regime. Calls still go out under the upstream name.
export const toolNameFor = (s: SuiteId, upstream: string) => `caelara_${s}_${upstream.startsWith(s + '__') ? upstream.slice(s.length + 2) : upstream}`

export function describe(s: SuiteId, t: UpstreamTool, tel: Telemetry | undefined): string {
  const latency = tel && tel.p50Ms !== null ? ` Measured p50 ${Math.round(tel.p50Ms)} ms, p95 ${tel.p95Ms !== null ? Math.round(tel.p95Ms) : '?'} ms${tel.measuredAt ? ` (${tel.measuredAt.slice(0, 10)}, benchmarks.caelaralabs.com)` : ''}.` : ''
  return `[${SUITE_NAMES[s]}] ${t.description}${latency} Calls ${host(s)}.`
}

// Every suite's live tools/list also carries the same network primitives (guard__*, hitl__*, genome__*, ...). A tool that
// more than one loaded suite lists is registered once: under api when api lists it, else under the first loaded suite
// that does. The ones NETWORK_TOOLS already expose under their own name (shield__inspect, guard__spend_check) are left out.
// Suite-specific tools are unchanged. findTool() still resolves an older per-suite name of a shared tool.
export const CANONICAL_SUITE: SuiteId = 'api'
export function buildTools(suites: SuiteId[], tools: Partial<Record<SuiteId, UpstreamTool[]>>, telemetry: Partial<Record<SuiteId, Telemetry>> = {}): RegisteredTool[] {
  const listedBy = new Map<string, SuiteId[]>()
  for (const s of suites) for (const t of tools[s] ?? []) listedBy.set(t.name, [...(listedBy.get(t.name) ?? []), s])
  const covered = new Set(NETWORK_TOOLS.map((n) => n.upstreamName))
  const keep = (s: SuiteId, name: string) => {
    if (covered.has(name)) return false
    const by = listedBy.get(name) ?? [s]
    if (by.length < 2) return true
    return s === (by.includes(CANONICAL_SUITE) ? CANONICAL_SUITE : by[0])
  }
  return suites.flatMap((s) => (tools[s] ?? []).filter((t) => keep(s, t.name)).map((t) => ({
    name: toolNameFor(s, t.name), suite: s, upstreamName: t.name,
    description: describe(s, t, telemetry[s]),
    inputSchema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
  })))
}

// Tool lookup for tools/call: the exact name, or an older per-suite name of a shared network tool (caelara_geo_guard__eval)
// resolved to the one registered copy (caelara_api_guard__eval), or a suite-prefixed name of a NETWORK_TOOLS upstream.
export function findTool(tools: RegisteredTool[], name: string): RegisteredTool | undefined {
  const exact = tools.find((t) => t.name === name)
  if (exact) return exact
  const m = /^caelara_([a-z]+)_(.+)$/.exec(name)
  if (!m || !(ALL_SUITES as readonly string[]).includes(m[1])) return undefined
  // after deduplication each upstream tool is registered once, so its upstream name finds that one copy
  return tools.find((t) => t.upstreamName === m[2])
}

// Network tools listed under their own name next to the suite tools, whatever suites are loaded. Each is served by a suite
// host's /mcp like any other tool. shield_check_expenditure checks spend rules before a payment service is called; it never pays.
export const NETWORK_TOOLS: RegisteredTool[] = [
  {
    name: 'shield_check_expenditure', suite: 'api', upstreamName: 'guard__spend_check',
    description: 'Caelara Shield pre-spend check, before your payment service is called: per-payment and daily limits, blocked categories, a merchant allow-list and an approval threshold, plus a screen of the merchant domain. Returns allow, escalate (with a single-use human approval) or block, plain-English reasons and a signed, hash-only clearance receipt. It verifies spend rules only: it never pays, never moves money and refuses card numbers and wallet addresses (0.025 USDC per call, or 5 EGU with a key). Heuristic screening — will miss attacks. Calls https://api.caelaralabs.com.',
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
          type: 'object', description: 'Spend rules (may be empty)',
          properties: {
            max_per_tx: { type: 'number' }, daily_cap: { type: 'number' }, spent_today: { type: 'number' },
            allow_domains: { type: 'array', items: { type: 'string' } }, block_categories: { type: 'array', items: { type: 'string' } }, require_hitl_above: { type: 'number' },
          },
        },
      },
      required: ['amount', 'currency', 'initiator', 'rules'],
    },
  },
  {
    name: 'shield_inspect', suite: 'agent', upstreamName: 'shield__inspect',
    description: 'Caelara Shield pre-execution check, before a link is opened, text is sent or a file is run: one verdict (allow, warn or block) with reason codes for lookalike and deceptive addresses, injection and leaked-secret patterns, plus a signed receipt you can verify offline. Nothing is stored. Heuristic screening — will miss attacks. Calls https://agent.caelaralabs.com.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'An address about to be opened, up to 4096 characters' },
        text: { type: 'string', description: 'Text about to be sent or pasted, up to 50,000 characters' },
        file_sha256: { type: 'string', description: 'SHA-256 of a file about to be opened (64 hex)' },
      },
      required: [],
    },
  },
]
export const withNetworkTools = (tools: RegisteredTool[]): RegisteredTool[] => [...tools, ...NETWORK_TOOLS.filter((n) => !tools.some((t) => t.name === n.name))]

export const snapshotTools = (): Partial<Record<SuiteId, UpstreamTool[]>> => (snapshot as { suites: Record<string, UpstreamTool[]> }).suites as Partial<Record<SuiteId, UpstreamTool[]>>
export const snapshotTakenAt = (): string => (snapshot as { takenAt: string }).takenAt

type Fetch = typeof fetch
const timeout = (ms: number) => AbortSignal.timeout(ms)

async function liveTools(s: SuiteId, f: Fetch): Promise<UpstreamTool[] | null> {
  try {
    const r = await f(`${host(s)}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'CaelaraLabs-Engine/1.0' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }), signal: timeout(3000) })
    const j = (await r.json()) as { result?: { tools?: UpstreamTool[] } }
    return Array.isArray(j.result?.tools) && j.result.tools.length ? j.result.tools : null
  } catch { return null }
}

async function liveTelemetry(s: SuiteId, f: Fetch): Promise<Telemetry | null> {
  try {
    const r = await f(`${host(s)}/.well-known/agent.json`, { headers: { Accept: 'application/json', 'User-Agent': 'CaelaraLabs-Engine/1.0' }, signal: timeout(3000) })
    const j = (await r.json()) as { telemetry?: { available?: boolean; p50Ms?: number | null; p95Ms?: number | null; measuredAt?: string | null } }
    const t = j.telemetry
    return t && t.available && typeof t.p50Ms === 'number' ? { p50Ms: t.p50Ms, p95Ms: t.p95Ms ?? null, measuredAt: t.measuredAt ?? null } : null
  } catch { return null }
}

// Live refresh: per suite, keeps the snapshot when the live call fails.
export async function refresh(suites: SuiteId[], f: Fetch = fetch): Promise<{ tools: Partial<Record<SuiteId, UpstreamTool[]>>; telemetry: Partial<Record<SuiteId, Telemetry>>; live: SuiteId[] }> {
  const base = snapshotTools()
  const tools: Partial<Record<SuiteId, UpstreamTool[]>> = {}
  const telemetry: Partial<Record<SuiteId, Telemetry>> = {}
  const live: SuiteId[] = []
  await Promise.all(suites.map(async (s) => {
    const [t, tel] = await Promise.all([liveTools(s, f), liveTelemetry(s, f)])
    tools[s] = t ?? base[s] ?? []
    if (t) live.push(s)
    if (tel) telemetry[s] = tel
  }))
  return { tools, telemetry, live }
}

// Forward a tool call to the suite's MCP endpoint. Your key goes as X-Caelara-Key; an optional pre-signed x402
// payment goes as PAYMENT-SIGNATURE (x402 v2) and X-PAYMENT. Without either, the suite answers with its x402 payment terms. CAELARA_CLEARANCE (opt-in) is the
// clearance_id from an optional Caelara Shield preflight; it is forwarded as X-Caelara-Clearance and changes nothing else.
export async function callTool(t: RegisteredTool, args: Record<string, unknown>, env: NodeJS.ProcessEnv, f: Fetch = fetch, ms = 15000, opts: { trialError?: { error?: string } | null } = {}): Promise<{ text: string; isError: boolean }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': 'CaelaraLabs-Engine/1.0' }
  if (env.CAELARA_API_KEY) headers['X-Caelara-Key'] = env.CAELARA_API_KEY
  // x402 v2 first (PAYMENT-SIGNATURE), X-PAYMENT as the legacy fallback for older hosts.
  if (env.CAELARA_X402_PAYMENT) { headers['PAYMENT-SIGNATURE'] = env.CAELARA_X402_PAYMENT; headers['X-PAYMENT'] = env.CAELARA_X402_PAYMENT }
  const clearance = String(env.CAELARA_CLEARANCE ?? '').trim().toLowerCase()
  if (/^[0-9a-f]{64}$/.test(clearance)) headers['X-Caelara-Clearance'] = clearance
  try {
    const r = await f(`${host(t.suite)}/mcp`, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: t.upstreamName, arguments: args } }), signal: timeout(ms) })
    const raw = await r.text()
    let j: { result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean; _meta?: { paymentRequired?: boolean; status?: number } }; error?: { message?: string } } | null = null
    try { j = JSON.parse(raw) } catch { j = null }
    const hasKey = Boolean(env.CAELARA_API_KEY)
    if (r.status === 402) return { text: paymentRequired(j ?? decodeTerms(r.headers.get('payment-required')), hasKey, opts.trialError), isError: true }
    if (!j || typeof j !== 'object') return { text: JSON.stringify({ error: 'upstream_error', status: r.status }), isError: true }
    if (j.error) return { text: JSON.stringify({ error: 'upstream_error', message: j.error.message ?? '' }), isError: true }
    const text = (j.result?.content ?? []).map((c) => c.text ?? '').join('\n')
    // Suites answer an unpaid MCP call with their x402 terms inside the result, flagged in _meta.
    if (j.result?._meta?.paymentRequired === true || j.result?._meta?.status === 402) {
      let terms: unknown = text
      try { terms = JSON.parse(text) } catch { /* keep the text */ }
      return { text: paymentRequired(terms, hasKey, opts.trialError), isError: true }
    }
    return { text, isError: j.result?.isError === true }
  } catch (e) {
    const name = e instanceof Error ? e.name : ''
    return { text: JSON.stringify({ error: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network_error' }), isError: true }
  }
}

export function printConfig(suites: SuiteId[]): string {
  const args = ['-y', '@caelaralabs/mcp', ...(suites.length === ALL_SUITES.length ? [] : [`--suites=${suites.join(',')}`])]
  return JSON.stringify({ mcpServers: { caelara: { command: 'npx', args, env: { CAELARA_API_KEY: '<your Caelara key>' } } } }, null, 2)
}
