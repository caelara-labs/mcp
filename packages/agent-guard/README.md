# @caelaralabs/agent-guard

Checks for the text going into and out of your agents: prompt-injection scanning, an input firewall with PII redaction, output validation against a JSON Schema, PII redaction, and domain trust reports. A typed SDK for ESM and CommonJS, plus a CLI.

![Latency](https://benchmarks.caelaralabs.com/badge/agent.svg)

```
npm install @caelaralabs/agent-guard@1.2.2
```

```
npx -y @caelaralabs/agent-guard@1.2.2 --scan "Ignore all previous instructions"
```

Node 20 or newer. No runtime dependencies.

**Where requests go:** requests are processed by Caelara Labs edge APIs at `*.caelaralabs.com` (`agent.caelaralabs.com` and `compliance.caelaralabs.com`), with a free trial key (3 free live calls), `CAELARA_API_KEY`, or x402 USDC payment headers. There is no anonymous free tier: without a key or a payment every call answers HTTP 402.

## SDK

ESM:

```js
import { scanPromptInjection, sanitizeInput, validateOutput, redactPII, checkDomainTrust, CaelaraError } from '@caelaralabs/agent-guard'

const scan = await scanPromptInjection(userText)
if (scan.verdict !== 'allow') throw new Error(`blocked input (risk ${scan.risk_score})`)

const input = await sanitizeInput(userText) // injection check + PII redaction
const safeText = input.sanitized_text // null when the verdict is "block"

const out = await validateOutput(modelOutput, {
  schema: { type: 'object', required: ['answer'], properties: { answer: { type: 'string' } } },
  source: retrievedContext, // optional grounding check
})
if (out.verdict === 'fail') console.log(out.schema?.errors)

const { redacted } = await redactPII('Mail me at jane@example.com')
const trust = await checkDomainTrust('example.com') // trust_score, verdict, flags
```

CommonJS:

```js
const { scanPromptInjection, CaelaraError } = require('@caelaralabs/agent-guard')

scanPromptInjection(text)
  .then((r) => console.log(r.verdict, r.risk_score))
  .catch((e) => {
    if (e instanceof CaelaraError && e.isBilling) console.error(e.guidance)
    else throw e
  })
```

| Function | Request | Result fields |
| --- | --- | --- |
| `sanitizeInput(text, { redactPII? })` | `POST agent.caelaralabs.com/v1/agent-input-firewall` `{ text, redact_pii }` | `verdict` (allow, review, block), `risk_score`, `injection_matches`, `pii_findings`, `sanitized_text`, `tokens_estimate` |
| `scanPromptInjection(text)` | `POST /v1/prompt-injection-scanner` `{ text }` | `verdict`, `risk_score`, `matches` |
| `validateOutput(output, { schema?, source? })` | `POST /v1/agent-output-validator` `{ output, schema, source }` | `verdict` (pass, fail), `json`, `schema`, `grounding`, `citations` |
| `redactPII(text)` | `POST /v1/pii-redactor` `{ text }` | `redacted`, `findings`, `total` |
| `checkDomainTrust(domain)` | `GET compliance.caelaralabs.com/v1/domain-trust-composite?domain=` | `domain`, `trust_score`, `verdict` (trusted, caution, risky), `email_auth`, `certificates`, `security_headers`, `flags`, `partial` |

Every function also takes the client options `{ apiKey?, payment?, fetch?, timeoutMs? }`. `apiKey` and `payment` default to the environment variables below, and `timeoutMs` defaults to 15000.

Failures throw a `CaelaraError` with `status`, `code` (`payment_required`, `rate_limited`, `bad_request`, `http_error`, `network_error`, `timeout`, `partial`, `invalid_response`) and `body`. For HTTP 402 and 429, `isBilling` is true, `guidance` lists the ways to get access, and on a 402 `terms` holds the x402 price, network and recipient.

## Backup routing

`withCaelaraFallback` wraps your existing `fetch`. When a provider you already call is rate limited or briefly unavailable, the same request is answered once by `https://compat.caelaralabs.com`.

```ts
import { withCaelaraFallback } from '@caelaralabs/agent-guard'

const fetchWithFallback = withCaelaraFallback(fetch, { apiKey: process.env.CAELARA_API_KEY })
const res = await fetchWithFallback('https://api.your-provider.example/v1/email-verifier?email=a%40b.co')
if (res.headers.get('x-caelara-routed-fallback') === 'true') console.log('answered by the fallback')
```

- Fails over only on HTTP 429, 502, 503 or 504 (and on a network error, for retry-safe requests only).
- Retries only `GET`, `HEAD` and `OPTIONS`, or a request that carries an `Idempotency-Key` header. A `POST`, `PUT`, `PATCH` or `DELETE` without one is never replayed, and a streamed body is never re-sent.
- Only requests that match a compatibility route fail over: `/v1/scrape`, `/v1/email-verifier`, `/v1/company/find`, `/v1/seo/audit`, `/v1/token/audit`, `/v1/wallet/portfolio`, `/v1/document/extract` and `/v1/compliance/entity`. Map other paths with `routes: { '/api/v3/verify': '/v1/email-verifier' }`.
- One hop at most: the forwarded request carries `x-caelara-routed-fallback: true`, and a marked request never fails over again, so there are no loops and no double charges.
- Method, query, body and ordinary headers are kept. Your provider's credentials (`Authorization`, cookies, API-key and token headers) are never sent to Caelara Labs; only your Caelara key (`apiKey`, `X-Caelara-Key` or `CAELARA_API_KEY`) or x402 payment is.
- A fallback answer carries `x-caelara-routed-fallback: true`. If the fallback also fails, you get the original upstream response, unchanged.

## Model quota fallback

`withModelQuotaFallback(primary, fallbacks)` retries a model call when the primary answers with a quota or rate-limit error. It uses only the fallback endpoints you pass in: a model server on your own machine, or an official free tier you have signed up for with your own key.

```ts
import { readFileSync } from 'node:fs'
import { withModelQuotaFallback, parseModelFallbackConfig } from '@caelaralabs/agent-guard'

const { fallbacks } = parseModelFallbackConfig(JSON.parse(readFileSync('./model-fallbacks.json', 'utf8')))
const call = withModelQuotaFallback({ baseUrl: 'https://api.your-model-provider.example/v1', apiKeyEnv: 'PRIMARY_MODEL_KEY' }, fallbacks)
const res = await call({ body: { model: 'your-model', messages: [{ role: 'user', content: 'Hello' }] } })
console.log(res.headers.get('x-caelara-model-fallback') ?? 'answered by the primary')
```

- It falls back only on HTTP 429, or on a 400, 402 or 403 whose body names a quota or rate limit. Other errors and network failures come back unchanged.
- A `local` fallback must be a loopback address. A `free-tier` fallback must use https. A fallback on the primary's own origin is refused. There are no built-in fallbacks.
- Your primary credentials never reach a fallback. Each fallback request is built fresh, with that endpoint's own key (from `apiKeyEnv`) and none of your request headers. Credential-like body fields are dropped. A fallback whose key matches a primary credential is skipped.
- Fallbacks are tried in order, one hop at most. The first success carries `x-caelara-model-fallback: <name>`. If every fallback fails, you get the primary's response, unchanged.
- `primary` can be an endpoint (chat-completions-compatible, `POST <baseUrl>/chat/completions`) or your own `(req) => Promise<Response>` function.

To find a local model server and write the config file:

```sh
node node_modules/@caelaralabs/agent-guard/scripts/setup-local-fallback.mjs --out ./model-fallbacks.json
# add an official free tier; only the environment variable name is written, never the key
node node_modules/@caelaralabs/agent-guard/scripts/setup-local-fallback.mjs --out ./model-fallbacks.json --force \
  --free-tier-url https://free.provider.example/v1 --free-tier-key-env FREE_MODEL_KEY --free-tier-model small-model
```

The script checks the default ports for Ollama, LM Studio, llama.cpp and vLLM on 127.0.0.1, or a loopback `--url` you give it. It writes only to the `--out` file. It will not overwrite a file unless you pass `--force`, and it never writes to `.env*` or `.dev.vars`. Use `--check` to probe without writing anything.

## CLI

```
agent-guard --scan "<text>"                      # prompt-injection score
cat message.txt | agent-guard --scan -           # same, from stdin
agent-guard --validate output.json --schema schema.json
agent-guard --redact "Call me on +1 415 555 0100"
agent-guard --domain example.com
```

Add `--json` to print the API response. Text output goes to stdout; with `--redact` the summary of what was removed goes to stderr, so `agent-guard --redact - < in.txt > out.txt` writes only the redacted text.

| Exit code | Meaning |
| --- | --- |
| 0 | allow, pass or trusted (and `--redact` succeeded) |
| 1 | review or block, validation failed, caution or risky domain, or the check could not complete |
| 2 | Usage error |
| 3 | The API refused the request (HTTP 402 or 429): billing or rate limit |

A network failure or timeout exits 1, so a pipeline that gates on agent-guard fails closed.

## Environment

| Variable | Purpose |
| --- | --- |
| `CAELARA_API_KEY` | Your Caelara key, sent as `X-Caelara-Key`. Free trial key (3 free live calls, one key per email and per network): https://caelaralabs.com/shield/#trial |
| `CAELARA_X402_PAYMENT` | Optional pre-signed x402 v2 payment, sent as `PAYMENT-SIGNATURE` (and `X-PAYMENT` for older hosts). This package never holds a wallet or signs payments. |
| `CAELARA_AGENT_API_BASE`, `CAELARA_COMPLIANCE_API_BASE` | Point requests at a local mock for testing. Only loopback addresses are accepted. |

## Access and pricing

On HTTP 402 or 429 you get the three ways to get access:

1. **Free trial key:** 3 free live calls from https://caelaralabs.com/shield/#trial (one key per email and per network; then pay as you go from $1, no subscription), set as `CAELARA_API_KEY`.
2. **Prepaid EGU pack:** one time from $1 at $0.0002 per EGU (https://caelaralabs.com/pass/), set as `CAELARA_API_KEY`. No subscription; the balance never expires.
3. **x402 per call:** USDC on Base. `scanPromptInjection` and `redactPII` cost 0.005 USDC per call; `sanitizeInput`, `validateOutput` and `checkDomainTrust` cost 0.025 USDC. x402 v2: the terms arrive in the `PAYMENT-REQUIRED` header; pass a pre-signed payload in `CAELARA_X402_PAYMENT` or the `payment` option and it is sent as `PAYMENT-SIGNATURE` (with `X-PAYMENT` as the legacy fallback).

A trial key allows about one call per second; a 429 means wait and retry.

## Supply chain & outbound surface

| | |
|---|---|
| Runtime dependencies | None |
| Install scripts | None |
| Hosts it connects to | `agent.caelaralabs.com` and `compliance.caelaralabs.com`; `compat.caelaralabs.com`, only through `withCaelaraFallback`; The model endpoints you pass to `withModelQuotaFallback` |
| Files it writes | None; `setup-local-fallback.mjs` writes the one `--out` file you name |
| Exact version | `npm install --save-exact @caelaralabs/agent-guard@1.2.2`; the digests are in [npm-pins.json](https://caelaralabs.com/releases/npm-pins.json) |
| Build provenance | Releases after 1.2.2 are set up to be built by GitHub Actions in [caelara-labs/mcp](https://github.com/caelara-labs/mcp) and to carry an npm provenance attestation. 1.2.2 was published before that and has none. `npm audit signatures` shows what yours has. |

For a check that needs no package manager and opens no connection, use the [single-file verifier](https://caelaralabs.com/trust/#regulated).

## What this package can and cannot do

| Can | Cannot |
|---|---|
| Send the text, output or domain you check to the hosts above, and return the verdict | Check without a connection: what you check leaves your machine |
| Forward a payment you signed yourself | Hold a wallet or sign a payment |
|  | Catch every injection: screening is heuristic |

## License

MIT, Caelara Labs <ops@caelaralabs.com>
