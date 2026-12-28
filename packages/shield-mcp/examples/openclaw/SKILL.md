---
name: caelara-shield
description: Screen · Attest · Prove with Caelara Shield by Caelara Labs. Before signing a transaction, paying an address, trusting a token or calling an agent endpoint, screen it, attest it and keep a receipt anyone can verify offline. Also screens untrusted prompts and model output. 3 free live calls, then pay as you go from $1 (no subscription).
homepage: https://caelaralabs.com/shield/
metadata: { "openclaw": { "requires": { "bins": ["curl"], "env": ["CAELARA_KEY"] } } }
---

# Caelara Shield: Screen · Attest · Prove

Use this skill **before** you sign, approve or pay anything from a wallet, before you trust an agent endpoint you did not
build, and whenever the user asks whether a token, transaction, address, prompt or model output is safe.

- **Screen**: check a token, transaction, destination, prompt or model output before acting on it.
- **Attest**: check an agent endpoint live (DNS, cloaking, identity documents, payment terms) and get a signed verdict.
- **Prove**: every answer carries a receipt that anyone can verify offline against the published keys.

Caelara Shield only screens. It never builds, signs or submits a transaction, never holds a private key and never takes
custody of funds. Heuristic screening will miss some attacks: "no findings" is not proof of safety.

Set `CAELARA_KEY` to a Caelara key, sent as the `X-Caelara-Key` header: a trial key (3 free live calls, at
https://caelaralabs.com/shield/#trial) or a prepaid `ck_pass_...` key (pay as you go from $1, no subscription, at
https://caelaralabs.com/pass/). A call past the free ones without credit answers HTTP 402 with its terms; nothing is
charged for a failed or partial call.

## Screen a token, a transaction or a destination

```bash
curl -s https://shield.caelaralabs.com/v1/shield/tx \
  -H "X-Caelara-Key: $CAELARA_KEY" -H 'Content-Type: application/json' \
  -d '{"token":"<token address or Solana mint>","chain":"base","destination":"<address you will pay>","known_addresses":["<addresses you trust>"]}'
```

At least one of `token`, `hash` (an EVM transaction hash) or `destination` is required. `chain` is one of solana, ethereum, base,
arbitrum, optimism, polygon or bnb (default base). 0.050 USDC per call.

## Screen untrusted text and model output

```bash
curl -s https://shield.caelaralabs.com/v1/shield/prompt -H "X-Caelara-Key: $CAELARA_KEY" -H 'Content-Type: application/json' -d '{"text":"...","redact":true}'
curl -s https://shield.caelaralabs.com/v1/shield/output -H "X-Caelara-Key: $CAELARA_KEY" -H 'Content-Type: application/json' -d '{"output":"..."}'
```

0.015 USDC per call each.

## Attest an agent endpoint

```bash
curl -s https://agent.caelaralabs.com/v1/agent-endpoint-attestation \
  -H "X-Caelara-Key: $CAELARA_KEY" -H 'Content-Type: application/json' \
  -d '{"url":"https://<agent endpoint>","probe_x402":true}'
```

`POST /v1/agent-endpoint-attestation` runs live checks against the endpoint itself: DNSSEC and CAA, the page as a browser
sees it against the page as an agent sees it (cloaking and hidden instructions), and its `agent-card.json`, `jwks.json` and
payment terms (`probe_x402`; add `expected_jwks_kid` to pin a key). `verdict` is `verified`, `suspicious`, `cloaked` or
`payment_mismatch`, with `reasons`. `attestation` holds a SHA-256 `digest` and an Ed25519 `signature` (with `kid` and
`jwks_uri`). Nothing about the target is stored. One composite call (5 credits); nothing charged for a partial answer.

### Optional: carry a principal assertion (GLEIF LEI / vLEI)

When the agent acts on behalf of a legal entity, add `principal` to the same call. This is one optional field of the
Attest verdict (scheme `oen-vlei-principal/1`); without it nothing changes. The example uses the placeholder LEI
`00000000000000000098` (an unallocated prefix, never a real entity):

```bash
curl -s https://agent.caelaralabs.com/v1/agent-endpoint-attestation \
  -H "X-Caelara-Key: $CAELARA_KEY" -H 'Content-Type: application/json' \
  -d '{"url":"https://<agent endpoint>","principal":{"lei":"00000000000000000098","legal_name":"<legal name>","qvi_issuer":"<44-character QVI AID>","credential_said":"<44-character vLEI credential SAID>","agent_key_id":"<kid in the endpoint jwks.json>","expires_at":"2027-03-01T00:00:00Z","context":"ai_agent","mandate_scope":{"max_spend_usdc":100,"allowed_routes":["/v1/guard/eval"],"valid_from":"2026-12-14T00:00:00Z","valid_until":"2027-03-14T00:00:00Z","revocation_endpoint":"https://<issuer>/revoke"}}}'
```

The answer carries `principal_status` (`unasserted`, `verified_lei`, `invalid_lei`, `expired_credential` or
`revoked_credential`), `principal_binding_level`, `check_outcome`, `revocation_status`, `chain_status`,
`revoked_at_level` and `revocation_unchecked`, all signed into `attestation.signature` and the `X-Caelara-Receipt`
header, plus an `execution_passport` whose first chain link is the principal digest. `verified_lei` means the LEI passed
its ISO 17442 check digits, not that it is registered with GLEIF. `context` is a label, not a compliance claim.

Be exact about what it proves:

- The SAID is checked for well-formedness and signature match; it is not recomputed from credential content because the
  full ACDC is not embedded. This is a principal **assertion**, not a binding; a full `acdc` is refused.
- Offline verification confirms signature integrity and credential structure only. It does not establish live
  revocation status. For current status, query the issuer or GLEIF API.
- Until a refresh runs, revocation is not checked and the upstream vLEI chain status is unknown. vLEI revocation
  cascades: a revoked Legal Entity credential invalidates all OOR/ECR credentials under it.
  `POST https://agent.caelaralabs.com/v1/principal/refresh` with `{"lei":"...","credential_said":"..."}` reads GLEIF's
  LEI registration status and, only where an issuer status source is configured, the per-level vLEI status; pass its
  `refresh_token` as `principal.revocation_check` within 24 hours. No issuer source is configured today, so revocation
  stays `unknown`.

To enforce the mandate on an action, send the same `principal` with `action_route` to `POST /v1/guard/eval`: a route
outside `allowed_routes`, a spend over `max_spend_usdc` (`context_meta.spend_usdc`) or an ended window blocks. To check a
receipt's principal, `POST /v1/receipts/verify` with `receipt`, `expected_lei` and `expected_credential_said`, or open
https://caelaralabs.com/verify/ to verify a sample in the browser, including each key's `not_before`, `not_after` and
`revoked`.

## Prove: verify a receipt offline

Signed receipts check offline against published Ed25519 keys, without an account and without trusting Caelara Labs.
Changing one character breaks the signature.

- **A Shield inspect receipt** (the `receipt` field or `X-Caelara-Receipt` header of `POST /v1/shield/inspect`): paste it
  at https://getshield.caelaralabs.com/verify/. The page runs on your device and fetches only the key set.
- **Any compact receipt or signed pass**: `node examples/verify-receipt-offline.mjs <receipt>` from the
  `@caelaralabs/shield-mcp` package (Node 18 or newer, no dependencies).
- **An endpoint attestation**: check `attestation.signature` against the key set at its `jwks_uri`, then recompute
  `attestation.digest`.

Screening answers also carry an `audit_receipt` (a SHA-256 record) that anyone can look up at its `verify_url`.

## Data handling and confidentiality

Each call sends only the fields in its request, plus your key, over HTTPS (TLS 1.3 supported) to `caelaralabs.com` hosts:
the token, hash or addresses for a transaction check, the text for a prompt or output check, or the URL for an attestation.

- **Zero payload retention.** The text is processed in memory and is not stored or logged. Receipts keep only SHA-256
  digests, the verdict and the time.
- **No model training.** Caelara Labs does not train models on caller payloads.
- **Redact first, on this machine.** Remove passwords, keys, seed phrases and personal data before sending text.
  `POST https://agent.caelaralabs.com/v1/pii-redactor` can clean text before it goes on to anyone else, but it is a remote
  call too: never use it for text that must not leave this machine.
- **Confidential documents:** ask the user before sending one, and send only the passage in doubt.

## Rules

1. **Show the verdict before acting.** Show `verdict` (`allow`, `review` or `block`) and every finding to the user before anything is signed.
2. **`block` means stop.** Do not sign or pay unless the user explicitly confirms after seeing the findings.
3. **`review` means ask.** Get explicit confirmation from the user first.
4. **An endpoint that is not `verified` is not trusted.** Show `reasons` and ask before sending it data or payment.
5. **Never paste a private key or seed phrase anywhere.** Shield never asks for one.

## Alternative: MCP server

```json
{ "mcpServers": { "caelara-shield": { "command": "npx", "args": ["-y", "@caelaralabs/shield-mcp@1.7.4"], "env": { "CAELARA_PAYER_KEY": "ck_pass_...", "CAELARA_MAX_SPEND": "1.00" } } } }
```

- `CAELARA_PAYER_KEY=ck_pass_...`: a prepaid key from https://caelaralabs.com/pass/. Calls past the 3 free ones are paid
  from its credits instead of failing.
- `CAELARA_MAX_SPEND`: the most the server spends in a UTC day, in dollars (default `1.00`).
- `caelara_account_status`: a free local tool that shows the credits left, today's spend against the cap and the top-up link.
  Call it first.

The screening tools are `shield_audit_token`, `shield_scan_prompt`, `shield_validate_output` and `shield_proxy_fetch`.
The same variables and `caelara_account_status` work in `@caelaralabs/open-edge-mcp`, and the open-edge-network skill
installs with `npx skills@1.10.1 add caelara-labs/open-edge-network-skill`.

Powered by Caelara Labs · ops@caelaralabs.com
