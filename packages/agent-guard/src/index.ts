// Typed client for the Caelara Labs agent safety and compliance APIs.
//   agent:      https://agent.caelaralabs.com/v1/*
//   compliance: https://compliance.caelaralabs.com/v1/*

export const VERSION = '1.2.2'
export const USER_AGENT = 'CaelaraLabs-Engine/1.0'
export const DEFAULT_TIMEOUT_MS = 15_000
export const AGENT_API = 'https://agent.caelaralabs.com'
export const COMPLIANCE_API = 'https://compliance.caelaralabs.com'
export const TRIAL_URL = 'https://caelaralabs.com/shield/#trial'
export const PACKS_URL = 'https://caelaralabs.com/pass/'

type Suite = 'agent' | 'compliance'
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface ClientOptions {
  /** Caelara key, sent as X-Caelara-Key. Defaults to process.env.CAELARA_API_KEY. */
  apiKey?: string
  /** Pre-signed x402 payment, sent as X-PAYMENT. Defaults to process.env.CAELARA_X402_PAYMENT. */
  payment?: string
  /** Custom fetch implementation (defaults to the global fetch). */
  fetch?: FetchLike
  /** Per-request timeout in milliseconds (default 15000). */
  timeoutMs?: number
}

export type CaelaraErrorCode = 'payment_required' | 'rate_limited' | 'bad_request' | 'http_error' | 'network_error' | 'timeout' | 'partial' | 'invalid_response'

export interface PaymentTerms {
  priceUsdc?: string
  network?: string
  payTo?: string
  asset?: string
  resource?: string
}

export class CaelaraError extends Error {
  readonly status: number
  readonly code: CaelaraErrorCode
  readonly body: unknown
  /** Present for 402 and 429: how to get access (trial key, RapidAPI, x402). */
  readonly guidance: string | null
  /** x402 terms from a 402 challenge, when the API sent them. */
  readonly terms: PaymentTerms | null

  constructor(init: { status: number; code: CaelaraErrorCode; message: string; body?: unknown; guidance?: string | null; terms?: PaymentTerms | null }) {
    super(init.message)
    this.name = 'CaelaraError'
    this.status = init.status
    this.code = init.code
    this.body = init.body ?? null
    this.guidance = init.guidance ?? null
    this.terms = init.terms ?? null
  }

  /** True when the API refused for billing or rate-limit reasons (HTTP 402 or 429). */
  get isBilling(): boolean {
    return this.status === 402 || this.status === 429
  }
}

export function billingGuidance(status: 402 | 429, suite: Suite = 'agent', terms: PaymentTerms | null = null, serverMessage: string | null = null): string {
  const head =
    status === 429
      ? 'The Caelara Labs API refused this request (HTTP 429: rate limited).'
      : 'The Caelara Labs API refused this request (HTTP 402: payment required).'
  const price = terms?.priceUsdc ? ` at ${terms.priceUsdc} USDC per call` : ''
  return [
    head,
    ...(serverMessage ? [`Server said: ${serverMessage}`] : []),
    'There is no anonymous free tier. Pick one of:',
    `  1. Free trial key, 3 free live calls: ${TRIAL_URL} then set CAELARA_API_KEY`,
    `  2. Prepaid EGU pack, one time from $1 ($0.0002 per EGU, no subscription): ${PACKS_URL} then set CAELARA_API_KEY`,
    `  3. x402 v2 per-call payment in USDC on Base${price}: set CAELARA_X402_PAYMENT to a pre-signed PAYMENT-SIGNATURE payload`,
    ...(status === 429 ? ['A trial key allows about one call per second; wait a moment and retry.'] : []),
  ].join('\n')
}

// ---------- response types ----------

export type InputVerdict = 'allow' | 'review' | 'block'

export interface InjectionMatch {
  rule: string
  severity: number
  excerpt: string
}

export interface PiiFinding {
  type: string
  count: number
}

/** POST /v1/agent-input-firewall */
export interface FirewallResult {
  verdict: InputVerdict
  risk_score: number
  injection_matches: InjectionMatch[]
  pii_findings: PiiFinding[]
  /** null when the verdict is "block". */
  sanitized_text: string | null
  tokens_estimate: number
}

/** POST /v1/prompt-injection-scanner */
export interface InjectionScanResult {
  risk_score: number
  verdict: InputVerdict
  matches: InjectionMatch[]
}

export interface GroundingSentence {
  sentence: string
  support: number
  unsupported_numbers: string[]
  unsupported_entities: string[]
  flagged: boolean
}

/** POST /v1/agent-output-validator */
export interface OutputValidation {
  verdict: 'pass' | 'fail'
  json: { parseable: boolean; fixes_applied: string[]; value: unknown }
  schema: { valid: boolean; errors: string[]; coerced?: unknown; coerced_valid?: boolean } | null
  grounding: { sentences: GroundingSentence[]; flagged_count: number; grounding_score: number } | null
  citations: {
    urls: string[]
    dois: string[]
    arxiv: string[]
    numeric_refs: string[]
    author_year: string[]
    markdown_links: Array<{ label: string; url: string }>
    total: number
  }
}

/** POST /v1/pii-redactor */
export interface RedactionResult {
  redacted: string
  findings: PiiFinding[]
  total: number
}

/** GET https://compliance.caelaralabs.com/v1/domain-trust-composite */
export interface DomainTrustReport {
  domain: string
  /** true when one of the underlying checks could not complete. */
  partial: boolean
  trust_score: number
  verdict: 'trusted' | 'caution' | 'risky'
  email_auth: Record<string, unknown>
  certificates: Record<string, unknown>
  security_headers: Record<string, unknown> | null
  flags: string[]
}

// ---------- transport ----------

function envOf(): Record<string, string | undefined> {
  return typeof process !== 'undefined' && process.env ? process.env : {}
}

// Base URLs can only be overridden to a loopback address (local mocks and tests).
function baseFor(suite: Suite): string {
  const raw = envOf()[suite === 'agent' ? 'CAELARA_AGENT_API_BASE' : 'CAELARA_COMPLIANCE_API_BASE']?.trim()
  const fallback = suite === 'agent' ? AGENT_API : COMPLIANCE_API
  if (!raw) return fallback
  try {
    const u = new URL(raw)
    if (['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return u.origin
  } catch {
    /* fall through */
  }
  throw new CaelaraError({ status: 0, code: 'bad_request', message: `${suite === 'agent' ? 'CAELARA_AGENT_API_BASE' : 'CAELARA_COMPLIANCE_API_BASE'} may only point at a loopback address` })
}

// x402 v2: the terms come base64-encoded in the PAYMENT-REQUIRED header (amount in atomic units); the body (v1, maxAmountRequired)
// is the fallback for older hosts.
function decodeTerms(header: string | null): { accepts?: Array<Record<string, unknown>> } | null {
  if (!header) return null
  try { return JSON.parse(typeof atob === 'function' ? atob(header) : Buffer.from(header, 'base64').toString('utf8')) } catch { return null }
}
function termsFrom(body: unknown, header: string | null = null): PaymentTerms | null {
  const v2 = decodeTerms(header)
  const a = (v2?.accepts ?? (body as { accepts?: Array<Record<string, unknown>> } | null)?.accepts)?.[0]
  if (!a) return null
  const raw = typeof a.amount === 'string' ? a.amount : typeof a.maxAmountRequired === 'string' ? a.maxAmountRequired : null
  const atomic = raw !== null ? Number(raw) : NaN
  const s = (v: unknown) => (typeof v === 'string' ? v : undefined)
  return {
    priceUsdc: Number.isFinite(atomic) ? String(atomic / 1_000_000) : undefined,
    network: s(a.network),
    payTo: s(a.payTo),
    asset: s(a.asset),
    resource: s(a.resource) ?? s((v2 as { resource?: { url?: unknown } } | null)?.resource?.url),
  }
}

async function request<T>(suite: Suite, method: 'GET' | 'POST', path: string, payload: Record<string, unknown> | null, query: Record<string, string> | null, opts: ClientOptions = {}): Promise<T> {
  const env = envOf()
  const apiKey = (opts.apiKey ?? env.CAELARA_API_KEY)?.trim() || undefined
  const payment = (opts.payment ?? env.CAELARA_X402_PAYMENT)?.trim() || undefined
  const f: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init))
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS

  const u = new URL(path, baseFor(suite))
  for (const [k, v] of Object.entries(query ?? {})) u.searchParams.set(k, v)
  const headers: Record<string, string> = { 'User-Agent': USER_AGENT, Accept: 'application/json' }
  if (payload) headers['Content-Type'] = 'application/json'
  if (apiKey) headers['X-Caelara-Key'] = apiKey
  if (payment) { headers['PAYMENT-SIGNATURE'] = payment; headers['X-PAYMENT'] = payment } // x402 v2 first, v1 fallback

  let res: Response
  try {
    res = await f(u.toString(), { method, headers, body: payload ? JSON.stringify(payload) : undefined, signal: AbortSignal.timeout(timeoutMs) })
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')
    throw new CaelaraError({
      status: 0,
      code: timedOut ? 'timeout' : 'network_error',
      message: timedOut ? `request to ${u.host} timed out after ${timeoutMs} ms` : `could not reach ${u.host}: ${e instanceof Error ? e.message : String(e)}`,
    })
  }

  const text = await res.text()
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  const b = body as { error?: unknown; message?: unknown; partial?: unknown } | null

  if (res.status === 402 || res.status === 429) {
    const serverMessage = typeof b?.message === 'string' ? b.message : typeof b?.error === 'string' ? b.error : null
    const terms = res.status === 402 ? termsFrom(body, res.headers.get('payment-required')) : null
    const guidance = billingGuidance(res.status, suite, terms, serverMessage)
    throw new CaelaraError({ status: res.status, code: res.status === 402 ? 'payment_required' : 'rate_limited', message: guidance.split('\n')[0], body, guidance, terms })
  }
  if (!res.ok) {
    const msg = typeof b?.error === 'string' ? b.error : `HTTP ${res.status}`
    throw new CaelaraError({ status: res.status, code: res.status === 400 || res.status === 422 ? 'bad_request' : 'http_error', message: msg, body })
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new CaelaraError({ status: res.status, code: 'invalid_response', message: 'response was not a JSON object', body })
  }
  return body as T
}

// The edge APIs answer 200 with { partial: true } when a check could not complete.
function requireField<T>(r: T, field: string): T {
  const o = r as Record<string, unknown>
  if (o[field] === undefined) {
    throw new CaelaraError({ status: 200, code: 'partial', message: `the check could not complete (${typeof o.error === 'string' ? o.error : 'partial result'})`, body: r })
  }
  return r
}

const assertText = (v: unknown, name: string) => {
  if (typeof v !== 'string') throw new TypeError(`${name} must be a string`)
}

// ---------- public API ----------

/** Input firewall: injection risk, PII redaction, sanitized text and an allow/review/block verdict. */
export async function sanitizeInput(text: string, opts: ClientOptions & { redactPII?: boolean } = {}): Promise<FirewallResult> {
  assertText(text, 'text')
  const payload: Record<string, unknown> = { text }
  if (opts.redactPII !== undefined) payload.redact_pii = opts.redactPII
  return requireField(await request<FirewallResult>('agent', 'POST', '/v1/agent-input-firewall', payload, null, opts), 'verdict')
}

/** Scores text for prompt-injection patterns. */
export async function scanPromptInjection(text: string, opts: ClientOptions = {}): Promise<InjectionScanResult> {
  assertText(text, 'text')
  return requireField(await request<InjectionScanResult>('agent', 'POST', '/v1/prompt-injection-scanner', { text }, null, opts), 'verdict')
}

/** Validates model output: repairs JSON, enforces an optional JSON Schema, checks grounding against an optional source. */
export async function validateOutput(output: string, opts: ClientOptions & { schema?: Record<string, unknown>; source?: string } = {}): Promise<OutputValidation> {
  assertText(output, 'output')
  const payload: Record<string, unknown> = { output }
  if (opts.schema !== undefined) payload.schema = opts.schema
  if (opts.source !== undefined) payload.source = opts.source
  return requireField(await request<OutputValidation>('agent', 'POST', '/v1/agent-output-validator', payload, null, opts), 'verdict')
}

/** Redacts emails, phone numbers, SSNs, card numbers, IP addresses, API keys and JWTs. */
export async function redactPII(text: string, opts: ClientOptions = {}): Promise<RedactionResult> {
  assertText(text, 'text')
  return requireField(await request<RedactionResult>('agent', 'POST', '/v1/pii-redactor', { text }, null, opts), 'redacted')
}

/** Domain trust report: SPF/DMARC grade, security headers, certificate history and an overall score. */
export async function checkDomainTrust(domain: string, opts: ClientOptions = {}): Promise<DomainTrustReport> {
  assertText(domain, 'domain')
  return requireField(await request<DomainTrustReport>('compliance', 'GET', '/v1/domain-trust-composite', null, { domain }, opts), 'verdict')
}

// Backup routing to compat.caelaralabs.com (429 and transient 5xx, retry-safe requests only, one hop).
export { withCaelaraFallback, isRetrySafe, compatPathFor, FALLBACK_BASE, FALLBACK_STATUSES, ROUTED_FALLBACK_HEADER, SAFE_METHODS, COMPAT_ROUTES, type FallbackOptions } from './fallback.js'

// Model quota fallback to user-configured endpoints only (a loopback model server or an official free tier).
export {
  withModelQuotaFallback, isQuotaResponse, validateFallbackEndpoint, parseModelFallbackConfig,
  MODEL_FALLBACK_HEADER, LOOPBACK_HOSTS, DEFAULT_MODEL_PATH, DEFAULT_MODEL_TIMEOUT_MS,
  type ModelEndpoint, type ModelEndpointKind, type ModelRequest, type ModelCall, type ModelQuotaFallbackOptions, type FallbackEvent,
} from './model-fallback.js'
