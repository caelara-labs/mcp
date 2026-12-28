// Backup routing to compat.caelaralabs.com when a primary provider is rate limited or briefly unavailable.
//
//   const fetchWithFallback = withCaelaraFallback(fetch, { apiKey: process.env.CAELARA_API_KEY })
//   const res = await fetchWithFallback('https://api.your-provider.example/v1/scrape', { method: 'POST', body, headers })
//
// Rules, each covered by a unit test:
// - Fails over only on HTTP 429, 502, 503 or 504 from the primary (and, for retry-safe requests only, on a network error).
// - Retries only retry-safe requests: GET, HEAD or OPTIONS, or any method that carries an explicit Idempotency-Key header.
//   A POST, PUT, PATCH or DELETE without that header is never replayed.
// - Only primary URLs that map to a known compatibility route fail over; anything else is returned untouched.
// - One hop: the forwarded request is marked x-caelara-routed-fallback, and a request that already carries the mark (or
//   already targets the fallback host) never fails over again, so there are no loops and no duplicate charges.
// - Method, query, body and ordinary headers are preserved. The primary provider's credentials (Authorization, cookies,
//   API-key and token headers) are never sent to Caelara Labs; only the caller's own Caelara key or x402 payment is.
// - A fallback answer carries x-caelara-routed-fallback: true. If the fallback fails (any non-2xx or an error), the
//   original upstream response is returned exactly as received, so callers keep the real error.

import type { FetchLike } from './index.js'

export const FALLBACK_BASE = 'https://compat.caelaralabs.com'
export const FALLBACK_STATUSES: readonly number[] = [429, 502, 503, 504]
export const ROUTED_FALLBACK_HEADER = 'x-caelara-routed-fallback'
export const SAFE_METHODS: readonly string[] = ['GET', 'HEAD', 'OPTIONS']

/** The compatibility routes a request can fail over to: method and path on compat.caelaralabs.com. */
export const COMPAT_ROUTES: readonly { method: 'GET' | 'POST'; path: string }[] = [
  { method: 'POST', path: '/v1/scrape' },
  { method: 'GET', path: '/v1/email-verifier' },
  { method: 'GET', path: '/v1/company/find' },
  { method: 'GET', path: '/v1/seo/audit' },
  { method: 'GET', path: '/v1/token/audit' },
  { method: 'GET', path: '/v1/wallet/portfolio' },
  { method: 'POST', path: '/v1/document/extract' },
  { method: 'GET', path: '/v1/compliance/entity' },
]

export interface FallbackOptions {
  /** Your Caelara key, sent as X-Caelara-Key to the fallback only. Defaults to process.env.CAELARA_API_KEY. */
  apiKey?: string
  /** A pre-signed x402 payment, sent as X-PAYMENT to the fallback only. Defaults to process.env.CAELARA_X402_PAYMENT. */
  payment?: string
  /** Fallback base URL (default https://compat.caelaralabs.com). */
  fallbackBase?: string
  /** Extra explicit mappings from a primary path to a compatibility path, e.g. { '/api/v2/crawl': '/v1/scrape' }. */
  routes?: Record<string, string>
  /** Timeout for the fallback request in milliseconds (default 15000). */
  timeoutMs?: number
}

// Hop-by-hop headers and anything that looks like the primary provider's credential never leave the wrapper.
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'host', 'content-length'])
const PRIMARY_SECRET = /^(authorization|proxy-authorization|cookie|x-api-key|api-key|apikey)$|(api[-_]?key|token|secret|session)/i

const env = (name: string): string | undefined => {
  const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
  return p?.env?.[name] || undefined
}

/** True when a request may be sent twice without changing its effect. */
export function isRetrySafe(method: string, headers: Headers): boolean {
  return SAFE_METHODS.includes(method.toUpperCase()) || headers.has('idempotency-key')
}

/** The compatibility path for a primary URL and method, or null when the request has no safe equivalent. */
export function compatPathFor(url: URL, method: string, routes: Record<string, string> = {}): string | null {
  const m = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase()
  const explicit = routes[url.pathname]
  const candidate = explicit ?? COMPAT_ROUTES.find((r) => url.pathname === r.path || url.pathname.endsWith(r.path))?.path ?? null
  if (!candidate) return null
  const route = COMPAT_ROUTES.find((r) => r.path === candidate)
  if (!route) return null
  return route.method === m || m === 'OPTIONS' ? route.path : null
}

function fallbackHeaders(original: Headers, opts: FallbackOptions): Headers {
  const h = new Headers()
  original.forEach((value, name) => {
    const n = name.toLowerCase()
    if (HOP_BY_HOP.has(n) || n === 'x-caelara-key' || n === 'x-payment') return
    if (PRIMARY_SECRET.test(n)) return
    h.set(name, value)
  })
  const key = opts.apiKey ?? original.get('x-caelara-key') ?? env('CAELARA_API_KEY')
  const payment = opts.payment ?? original.get('payment-signature') ?? original.get('x-payment') ?? env('CAELARA_X402_PAYMENT')
  if (key) h.set('X-Caelara-Key', key)
  if (payment) { h.set('PAYMENT-SIGNATURE', payment); h.set('X-PAYMENT', payment) } // x402 v2 first, v1 fallback
  h.set(ROUTED_FALLBACK_HEADER, 'true')
  return h
}

async function bufferedBody(input: string | URL | Request, init: RequestInit | undefined): Promise<BodyInit | undefined | 'unreplayable'> {
  const b = init?.body
  if (b === undefined || b === null) {
    if (input instanceof Request && input.body) return await input.clone().arrayBuffer()
    return undefined
  }
  if (typeof b === 'string' || b instanceof ArrayBuffer || ArrayBuffer.isView(b) || b instanceof URLSearchParams || (typeof Blob !== 'undefined' && b instanceof Blob)) return b as BodyInit
  return 'unreplayable' // a stream can be read once; it is never replayed
}

function marked(res: Response): Response {
  const headers = new Headers(res.headers)
  headers.set(ROUTED_FALLBACK_HEADER, 'true')
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

/**
 * Wrap a fetch so that a rate-limited or briefly unavailable primary is answered once by compat.caelaralabs.com.
 * The returned function has the same call shape as fetch.
 */
export function withCaelaraFallback(fetchImpl: FetchLike = (u, i) => fetch(u, i), opts: FallbackOptions = {}) {
  const base = String(opts.fallbackBase ?? FALLBACK_BASE).replace(/\/+$/, '')
  const baseHost = new URL(base).host
  const timeoutMs = opts.timeoutMs ?? 15_000

  return async function fetchWithFallback(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    const path = compatPathFor(url, method, opts.routes)
    const eligible = path !== null && isRetrySafe(method, headers) && !headers.has(ROUTED_FALLBACK_HEADER) && url.host !== baseHost
    // Not eligible: pass the call through exactly as made.
    if (!eligible) return fetchImpl(input instanceof Request ? (input as unknown as string) : url.toString(), init)
    const body = await bufferedBody(input, init)
    const canReplay = eligible && body !== 'unreplayable'

    const primaryInit: RequestInit = { ...init, method, headers }
    if (canReplay && body !== undefined) primaryInit.body = body as BodyInit
    let original: Response
    try {
      original = await fetchImpl(url.toString(), primaryInit)
    } catch (err) {
      if (!canReplay) throw err
      const routed = await tryFallback(url, method, headers, body as BodyInit | undefined, path as string)
      if (routed) return routed
      throw err
    }
    if (!canReplay || !FALLBACK_STATUSES.includes(original.status)) return original
    const routed = await tryFallback(url, method, headers, body as BodyInit | undefined, path as string)
    return routed ?? original
  }

  async function tryFallback(url: URL, method: string, headers: Headers, body: BodyInit | undefined, path: string): Promise<Response | null> {
    try {
      const res = await fetchImpl(base + path + url.search, {
        method,
        headers: fallbackHeaders(headers, opts),
        body: method === 'GET' || method === 'HEAD' ? undefined : body,
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (res.status < 200 || res.status > 299) return null
      return marked(res)
    } catch {
      return null
    }
  }
}
