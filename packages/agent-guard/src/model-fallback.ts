// Model quota fallback: when the primary model answers with a quota or rate-limit error, retry the same model call
// against fallback endpoints the user configured (a local model server, or an official free tier on the user's own key).
//
//   const call = withModelQuotaFallback(
//     { baseUrl: 'https://api.your-model-provider.example/v1', apiKeyEnv: 'PRIMARY_MODEL_KEY' },
//     [{ name: 'ollama', kind: 'local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3.2' }],
//   )
//   const res = await call({ body: { model: 'big-model', messages: [{ role: 'user', content: 'hi' }] } })
//
// Rules, each covered by a unit test:
// - Falls back only on a quota or rate-limit answer: HTTP 429, or HTTP 400/402/403 whose body names a quota or rate
//   limit. Any other status, and any network error, is returned or thrown unchanged.
// - Only endpoints the caller passes in are used. There is no built-in or default fallback. A `local` endpoint must be
//   a loopback address; a `free-tier` endpoint must be https. A fallback on the primary's own origin is refused, so the
//   wrapper never rotates keys against the same provider's quota.
// - The primary's credentials never reach a fallback. A fallback request is built from scratch: JSON content type, the
//   endpoint's own non-credential headers, the endpoint's own key (if any) and the one-hop marker. Caller headers are
//   not forwarded, credential-like top-level body fields are dropped, and a fallback whose key equals a primary
//   credential is skipped.
// - One hop: fallback requests carry x-caelara-model-fallback, and a request that already carries it never falls back.
// - Fallbacks are tried in order. The first 2xx answer wins and carries x-caelara-model-fallback: <endpoint name>.
//   If every fallback fails, the original primary response comes back unchanged.

import type { FetchLike } from './index.js'

export const MODEL_FALLBACK_HEADER = 'x-caelara-model-fallback'
export const LOOPBACK_HOSTS: readonly string[] = ['127.0.0.1', 'localhost', '[::1]', '::1']
export const DEFAULT_MODEL_PATH = '/chat/completions'
export const DEFAULT_MODEL_TIMEOUT_MS = 60_000

export type ModelEndpointKind = 'local' | 'free-tier'

export interface ModelEndpoint {
  /** Label used in the response marker and in onFallback. Defaults to the endpoint host. */
  name?: string
  /** `local` (loopback server) or `free-tier` (an official free tier on your own key). Required for fallbacks. */
  kind?: ModelEndpointKind
  /** Base URL of a chat-completions-compatible API, e.g. http://127.0.0.1:11434/v1. */
  baseUrl: string
  /** Request path appended to baseUrl (default /chat/completions). */
  path?: string
  /** Model name for this endpoint; replaces `model` in the request body. */
  model?: string
  /** This endpoint's own key. Prefer apiKeyEnv so keys stay out of config files. */
  apiKey?: string
  /** Name of the environment variable that holds this endpoint's key, read at call time. */
  apiKeyEnv?: string
  /** Header that carries the key (default Authorization, sent as "Bearer <key>"). */
  apiKeyHeader?: string
  /** Extra non-credential headers for this endpoint only. */
  headers?: Record<string, string>
  /** Per-request timeout in milliseconds (default 60000). */
  timeoutMs?: number
}

export interface ModelRequest {
  /** JSON request body, e.g. { model, messages }. */
  body: Record<string, unknown>
  /** Headers for the primary call only. They are never forwarded to a fallback. */
  headers?: HeadersInit
  signal?: AbortSignal
}

export type ModelCall = (req: ModelRequest) => Promise<Response>

export interface FallbackEvent {
  from: string
  to: string
  status: number
  outcome: 'ok' | 'failed' | 'skipped'
  reason?: string
}

export interface ModelQuotaFallbackOptions {
  /** fetch used for endpoint calls (defaults to the global fetch). */
  fetch?: FetchLike
  /** Override quota detection. Receives a clone; the original response is left unread. */
  isQuotaResponse?: (res: Response) => boolean | Promise<boolean>
  /** Called for each fallback attempt. Never receives keys. */
  onFallback?: (event: FallbackEvent) => void
}

const QUOTA_TEXT = /insufficient[_ ]quota|quota[_ ]?exceeded|exceeded (your )?(current )?quota|resource[_ ]exhausted|rate[_ ]?limit|too many requests|out of credits|usage limit/i
const QUOTA_BODY_STATUSES = [400, 402, 403]
const CREDENTIAL_HEADER = /^(authorization|proxy-authorization|cookie)$|api[-_]?key|token|secret|session|signature|payment|auth/i
const CREDENTIAL_BODY_FIELD = /^(api[-_]?key|key|token|access[-_]?token|secret|password|authorization)$/i
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

const envValue = (name: string): string | undefined => {
  const p = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
  return p?.env?.[name]?.trim() || undefined
}

const isLoopback = (u: URL): boolean => LOOPBACK_HOSTS.includes(u.hostname)

function parseBase(raw: unknown, label: string): URL {
  if (typeof raw !== 'string' || !raw.trim()) throw new TypeError(`${label}: baseUrl must be a non-empty string`)
  let u: URL
  try { u = new URL(raw) } catch { throw new TypeError(`${label}: baseUrl is not a valid URL`) }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new TypeError(`${label}: baseUrl must be http or https`)
  if (u.username || u.password) throw new TypeError(`${label}: baseUrl must not contain credentials`)
  if (u.search || u.hash) throw new TypeError(`${label}: baseUrl must not carry a query or fragment (keys belong in apiKeyEnv)`)
  return u
}

function checkCommon(e: ModelEndpoint, label: string): void {
  if (e.apiKeyEnv !== undefined && (typeof e.apiKeyEnv !== 'string' || !ENV_NAME.test(e.apiKeyEnv))) throw new TypeError(`${label}: apiKeyEnv must be an environment variable name`)
  if (e.apiKeyHeader !== undefined && (typeof e.apiKeyHeader !== 'string' || !/^[A-Za-z0-9-]+$/.test(e.apiKeyHeader))) throw new TypeError(`${label}: apiKeyHeader must be a header name`)
  for (const name of Object.keys(e.headers ?? {})) {
    if (CREDENTIAL_HEADER.test(name)) throw new TypeError(`${label}: header "${name}" looks like a credential; use apiKeyEnv and apiKeyHeader instead`)
  }
  if (e.path !== undefined && (typeof e.path !== 'string' || !e.path.startsWith('/'))) throw new TypeError(`${label}: path must start with /`)
}

/** Throws a TypeError unless the endpoint is a valid user-configured fallback (loopback `local` or https `free-tier`). */
export function validateFallbackEndpoint(e: ModelEndpoint, index = 0): ModelEndpoint {
  const label = `fallback ${e?.name ?? index}`
  if (!e || typeof e !== 'object') throw new TypeError(`${label}: must be an object`)
  const u = parseBase(e.baseUrl, label)
  if (e.kind === 'local') {
    if (!isLoopback(u)) throw new TypeError(`${label}: a local fallback must be a loopback address (127.0.0.1, localhost or [::1])`)
  } else if (e.kind === 'free-tier') {
    if (u.protocol !== 'https:') throw new TypeError(`${label}: a free-tier fallback must use https`)
  } else {
    throw new TypeError(`${label}: kind must be "local" or "free-tier"`)
  }
  checkCommon(e, label)
  return e
}

/**
 * Validates a fallback configuration file's parsed JSON ({ fallbacks: [...] }), as written by
 * scripts/setup-local-fallback.mjs. Inline keys are refused: store them in an environment variable and set apiKeyEnv.
 */
export function parseModelFallbackConfig(json: unknown): { fallbacks: ModelEndpoint[] } {
  const list = (json as { fallbacks?: unknown } | null)?.fallbacks
  if (!Array.isArray(list)) throw new TypeError('fallback config: "fallbacks" must be an array')
  const fallbacks = list.map((raw, i) => {
    const e = raw as ModelEndpoint
    if (e && typeof e === 'object' && 'apiKey' in e) throw new TypeError(`fallback ${e.name ?? i}: inline apiKey is not allowed in a config file; set apiKeyEnv to an environment variable name`)
    return validateFallbackEndpoint(e, i)
  })
  return { fallbacks }
}

/** True for a quota or rate-limit answer: 429, or 400/402/403 whose body names a quota or rate limit. */
export async function isQuotaResponse(res: Response): Promise<boolean> {
  if (res.status === 429) return true
  if (!QUOTA_BODY_STATUSES.includes(res.status)) return false
  try {
    const text = (await res.clone().text()).slice(0, 8192)
    return QUOTA_TEXT.test(text)
  } catch {
    return false
  }
}

function endpointKey(e: ModelEndpoint): string | undefined {
  return e.apiKey?.trim() || (e.apiKeyEnv ? envValue(e.apiKeyEnv) : undefined)
}

function endpointUrl(e: ModelEndpoint): string {
  return String(e.baseUrl).replace(/\/+$/, '') + (e.path ?? DEFAULT_MODEL_PATH)
}

function endpointName(e: ModelEndpoint): string {
  if (e.name) return e.name
  try { return new URL(e.baseUrl).host } catch { return 'endpoint' }
}

function withTimeout(ms: number, outer?: AbortSignal): AbortSignal {
  const t = AbortSignal.timeout(ms)
  if (!outer) return t
  const any = (AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }).any
  return any ? any([outer, t]) : outer
}

function ownHeaders(e: ModelEndpoint, key: string | undefined): Headers {
  const h = new Headers({ 'content-type': 'application/json', accept: 'application/json' })
  for (const [n, v] of Object.entries(e.headers ?? {})) h.set(n, v)
  if (key) {
    const header = e.apiKeyHeader ?? 'authorization'
    h.set(header, header.toLowerCase() === 'authorization' ? `Bearer ${key}` : key)
  }
  return h
}

function bodyFor(e: ModelEndpoint, body: Record<string, unknown>): string {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(body)) if (!CREDENTIAL_BODY_FIELD.test(k)) out[k] = v
  if (e.model) out.model = e.model
  return JSON.stringify(out)
}

// Every credential value the primary call could carry: its endpoint key, plus credential-like header values the caller
// passed. Used to refuse a fallback that would receive the same secret.
function primarySecrets(primary: ModelEndpoint | null, reqHeaders: Headers): Set<string> {
  const s = new Set<string>()
  const k = primary ? endpointKey(primary) : undefined
  if (k) s.add(k)
  reqHeaders.forEach((value, name) => {
    if (!CREDENTIAL_HEADER.test(name)) return
    const v = value.trim()
    if (v) { s.add(v); s.add(v.replace(/^Bearer\s+/i, '')) }
  })
  return s
}

function marked(res: Response, name: string): Response {
  const headers = new Headers(res.headers)
  headers.set(MODEL_FALLBACK_HEADER, name)
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

/**
 * Wrap a model call so that a quota or rate-limit answer from the primary is retried, in order, against the
 * user-configured fallbacks. `primary` is either an endpoint description or your own call function.
 */
export function withModelQuotaFallback(primary: ModelEndpoint | ModelCall, fallbacks: readonly ModelEndpoint[], opts: ModelQuotaFallbackOptions = {}): ModelCall {
  if (!Array.isArray(fallbacks)) throw new TypeError('fallbacks must be an array of endpoints')
  const f: FetchLike = opts.fetch ?? ((u, i) => fetch(u, i))
  const detect = opts.isQuotaResponse ?? isQuotaResponse
  const primaryEndpoint = typeof primary === 'function' ? null : primary
  if (primaryEndpoint) {
    parseBase(primaryEndpoint.baseUrl, 'primary')
    checkCommon(primaryEndpoint, 'primary')
  } else if (typeof primary !== 'function') {
    throw new TypeError('primary must be an endpoint or a function')
  }
  const list = fallbacks.map((e, i) => validateFallbackEndpoint(e, i))
  if (primaryEndpoint) {
    const origin = new URL(primaryEndpoint.baseUrl).origin
    for (const e of list) {
      if (new URL(e.baseUrl).origin === origin) throw new TypeError(`fallback ${endpointName(e)}: a fallback on the primary's own origin is not allowed`)
    }
  }
  const fromName = primaryEndpoint ? endpointName(primaryEndpoint) : 'primary'

  const callPrimary: ModelCall = primaryEndpoint
    ? (req) => {
        const h = ownHeaders(primaryEndpoint, endpointKey(primaryEndpoint))
        new Headers(req.headers).forEach((v, n) => h.set(n, v))
        return f(endpointUrl(primaryEndpoint), {
          method: 'POST',
          headers: h,
          body: JSON.stringify(primaryEndpoint.model ? { ...req.body, model: primaryEndpoint.model } : req.body),
          signal: withTimeout(primaryEndpoint.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS, req.signal),
        })
      }
    : (primary as ModelCall)

  return async function callWithModelFallback(req: ModelRequest): Promise<Response> {
    if (!req || typeof req.body !== 'object' || req.body === null || Array.isArray(req.body)) throw new TypeError('request body must be a JSON object')
    const reqHeaders = new Headers(req.headers)
    const original = await callPrimary(req)
    if (list.length === 0 || reqHeaders.has(MODEL_FALLBACK_HEADER)) return original
    if (!(await detect(original.clone()))) return original

    const secrets = primarySecrets(primaryEndpoint, reqHeaders)
    for (const e of list) {
      const to = endpointName(e)
      const key = endpointKey(e)
      if (key && secrets.has(key)) {
        opts.onFallback?.({ from: fromName, to, status: original.status, outcome: 'skipped', reason: 'fallback key matches a primary credential' })
        continue
      }
      if (e.apiKeyEnv && !key) {
        opts.onFallback?.({ from: fromName, to, status: original.status, outcome: 'skipped', reason: `${e.apiKeyEnv} is not set` })
        continue
      }
      const headers = ownHeaders(e, key)
      headers.set(MODEL_FALLBACK_HEADER, '1')
      try {
        const res = await f(endpointUrl(e), { method: 'POST', headers, body: bodyFor(e, req.body), signal: withTimeout(e.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS, req.signal) })
        if (res.status >= 200 && res.status <= 299) {
          opts.onFallback?.({ from: fromName, to, status: original.status, outcome: 'ok' })
          return marked(res, to)
        }
        opts.onFallback?.({ from: fromName, to, status: original.status, outcome: 'failed', reason: `HTTP ${res.status}` })
      } catch (err) {
        opts.onFallback?.({ from: fromName, to, status: original.status, outcome: 'failed', reason: err instanceof Error ? err.name : 'error' })
      }
    }
    return original
  }
}
