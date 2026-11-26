# @caelaralabs/mcp

[![caelara-labs/mcp MCP server](https://glama.ai/mcp/servers/caelara-labs/mcp/badges/score.svg)](https://glama.ai/mcp/servers/caelara-labs/mcp)

One MCP server for all ten Caelara Labs API suites: tools for web intelligence, social analytics, agent safety, compliance, e-commerce, SEO, documents, on-chain intelligence, locale and media. Powered by Caelara Labs (https://caelaralabs.com).

```
npx -y @caelaralabs/mcp
```

Works with any MCP client that runs a stdio server: Cursor, Windsurf, Cline, Zed and desktop assistants. Node 18 or newer.

**Where calls go:** every tool call is sent to the matching Caelara Labs edge API at `https://<suite>.caelaralabs.com`, through that suite's `/mcp` endpoint. Only this thin server runs locally, and it does not log or store requests.

## Configure

Print a ready-to-paste config:

```
npx -y @caelaralabs/mcp --print-config
```

```json
{
  "mcpServers": {
    "caelara": {
      "command": "npx",
      "args": ["-y", "@caelaralabs/mcp"],
      "env": { "CAELARA_API_KEY": "<your Caelara key>" }
    }
  }
}
```

- **Cursor:** `.cursor/mcp.json` in a project, or `~/.cursor/mcp.json`.
- **Windsurf:** `~/.codeium/windsurf/mcp_config.json`.
- **Desktop assistants and other stdio clients:** add the same `mcpServers` entry to the client's MCP configuration.
- **Command-line agents:** register the command `npx -y @caelaralabs/mcp` with `CAELARA_API_KEY` in its environment.

Load only some suites with `--suites=compliance,seo,geo` or `CAELARA_SUITES=compliance,seo,geo`.

## Keys and payment

| Variable | Purpose |
|---|---|
| `CAELARA_API_KEY` | Your Caelara key, sent as `X-Caelara-Key`. A trial key (`ck_trial_`), a free developer key (`ck_edge_`) and a prepaid key (`ck_pass_`) all work the same way. Optional: without it the server uses `~/.caelaralabs/credentials.json` or a free trial (First-Call Fuel). |
| `CAELARA_NO_AUTO_TRIAL=1` | Optional. Never request a free trial automatically. |
| `CAELARA_X402_PAYMENT` | Optional pre-signed x402 v2 payment, forwarded as `PAYMENT-SIGNATURE` (and `X-PAYMENT` for older hosts). This server never holds a wallet or signs payments. |
| `CAELARA_CLEARANCE` | Optional. The `clearance_id` from a Caelara Shield preflight (`POST https://shield.caelaralabs.com/v1/shield/preflight`), forwarded as `X-Caelara-Clearance`. Opt-in: nothing changes without it. |
| `CAELARA_SUITES` | Optional suite list (default: all ten). |
| `CAELARA_OFFLINE=1` | Optional. Skip the live refresh and use the bundled tool list only. |

Without a key or a payment, a tool call never crashes: it returns a readable `payment_required` result with the price per call, where to get a key or a one-time prepaid pack (https://caelaralabs.com/pass/?src=workbench), the network discovery file (https://edge.caelaralabs.com/.well-known/open-edge.json) and the suite's x402 terms (USDC on Base), so an agent sees the price before paying. The key is never printed.

## Tools

Tool names are `caelara_<suite>_<tool>`. The server starts from a bundled tool list, so it starts at once and works offline, then refreshes from the live suites. When a suite has benchmark data, its measured p50 and p95 latency (from https://benchmarks.caelaralabs.com) is added to the tool descriptions.

| Suite | Host | Tools |
|---|---|---|
| Web Intelligence | `api.caelaralabs.com` | `caelara_api_company_intel_composite`, `caelara_api_lead_verify_composite`, `caelara_api_url_to_markdown`, `caelara_api_seo_xray`, `caelara_api_email_mx_forensics`, `caelara_api_social_card_extractor`, `caelara_api_sitemap_crawler`, `caelara_api_html_table_parser`, `caelara_api_rss_json_normalizer`, `caelara_api_prompt_firewall_structurer` |
| Social Analytics | `social.caelaralabs.com` | `caelara_social_video_viral_audit_composite`, `caelara_social_creator_profile_composite`, `caelara_social_tiktok_oembed`, `caelara_social_youtube_metadata`, `caelara_social_reels_hook_scorer`, `caelara_social_thumbnail_analyzer`, `caelara_social_caption_hashtag_extractor`, `caelara_social_bio_link_auditor`, `caelara_social_transcript_cleaner`, `caelara_social_engagement_rate_calc` |
| Agent Safety | `agent.caelaralabs.com` | `caelara_agent_agent_input_firewall`, `caelara_agent_agent_output_validator`, `caelara_agent_pii_redactor`, `caelara_agent_prompt_injection_scanner`, `caelara_agent_token_compressor`, `caelara_agent_json_auto_repair`, `caelara_agent_schema_enforcer`, `caelara_agent_hallucination_diff`, `caelara_agent_citation_extractor`, `caelara_agent_context_chunker` |
| Compliance & Trust | `compliance.caelaralabs.com` | `caelara_compliance_domain_trust_composite`, `caelara_compliance_entity_kyb_composite`, `caelara_compliance_spf_dmarc_grader`, `caelara_compliance_ssl_cert_inspector`, `caelara_compliance_ip_asn_reputation`, `caelara_compliance_disposable_email_db`, `caelara_compliance_iban_bic_validator`, `caelara_compliance_vat_ein_checkdigit`, `caelara_compliance_sanctions_fuzzy_screen`, `caelara_compliance_security_headers_audit` |
| E-Commerce Intelligence | `ecom.caelaralabs.com` | `caelara_ecom_product_intel_composite`, `caelara_ecom_storefront_xray_composite`, `caelara_ecom_jsonld_product_parser`, `caelara_ecom_shopify_feed_extractor`, `caelara_ecom_gtin_upc_validator`, `caelara_ecom_price_drop_comparator`, `caelara_ecom_ad_pixel_detector`, `caelara_ecom_currency_margin_calc`, `caelara_ecom_review_sentiment_parser`, `caelara_ecom_sku_normalizer` |
| SEO & GEO Readiness | `seo.caelaralabs.com` | `caelara_seo_geo_readiness_composite`, `caelara_seo_technical_seo_composite`, `caelara_seo_llms_txt_auditor`, `caelara_seo_ai_bot_robots_check`, `caelara_seo_redirect_chain_tracer`, `caelara_seo_schema_org_validator`, `caelara_seo_serp_pixel_preview`, `caelara_seo_keyword_ngrams_extractor`, `caelara_seo_hreflang_validator`, `caelara_seo_broken_link_scanner` |
| Document Utilities | `docs.caelaralabs.com` | `caelara_docs_invoice_json_composite`, `caelara_docs_universal_data_bridge`, `caelara_docs_csv_to_typed_json`, `caelara_docs_xml_to_json_clean`, `caelara_docs_markdown_to_sanitized_html`, `caelara_docs_html_to_clean_text`, `caelara_docs_regex_entity_extractor`, `caelara_docs_address_normalizer`, `caelara_docs_phone_e164_formatter`, `caelara_docs_dedupe_fuzzy_matcher` |
| On-Chain Intelligence | `crypto.caelaralabs.com` | `caelara_crypto_token_safety_composite`, `caelara_crypto_wallet_portfolio_composite`, `caelara_crypto_solana_mint_auditor`, `caelara_crypto_base_erc20_inspector`, `caelara_crypto_dex_liquidity_depth`, `caelara_crypto_stablecoin_depeg_monitor`, `caelara_crypto_gas_fee_estimator`, `caelara_crypto_tx_hash_decoder`, `caelara_crypto_address_checksum_validator`, `caelara_crypto_token_price_aggregator` |
| Global Locale | `geo.caelaralabs.com` | `caelara_geo_global_scheduling_composite`, `caelara_geo_cross_border_checkout_composite`, `caelara_geo_timezone_converter`, `caelara_geo_business_hours_calc`, `caelara_geo_public_holiday_lookup`, `caelara_geo_live_fx_rates`, `caelara_geo_vat_gst_rate_lookup`, `caelara_geo_postal_code_validator`, `caelara_geo_country_iso_enricher`, `caelara_geo_distance_haversine_calc` |
| Dynamic Media | `media.caelaralabs.com` | `caelara_media_brand_kit_composite`, `caelara_media_dynamic_social_card_composite`, `caelara_media_edge_og_svg_generator`, `caelara_media_qr_code_svg_builder`, `caelara_media_color_palette_extractor`, `caelara_media_favicon_hd_resolver`, `caelara_media_avatar_initials_svg`, `caelara_media_badge_shield_generator`, `caelara_media_aspect_ratio_calc`, `caelara_media_image_meta_inspector` |

Full input schemas: `https://<suite>.caelaralabs.com/openapi.json`, or the suite's `/mcp` `tools/list`.

**Network tool:** `shield_check_expenditure` is listed whatever suites you load. It checks a spend before your payment service is called (per-payment and daily limits, blocked categories, a merchant allow-list, an approval threshold and a screen of the merchant domain) and answers allow, escalate (with a one-tap approval) or block, with a hash-only signed clearance receipt. It never pays or moves money and refuses card numbers and wallet addresses. Heuristic screening — will miss attacks.

## Develop

```
npm install
npm run build
npm test
node dist/cli.js --help
npm run snapshot   # refresh the bundled tool list from the live suites
```

## License

MIT. Powered by Caelara Labs · ops@caelaralabs.com.

## First-Call Fuel: a trial key with no signup

The first time you run `npx -y @caelaralabs/mcp init`, or the first time the server handles a tool call without a key, it requests a free
trial key for this installation: 50 calls over 7 days, no card.

- **What is sent:** only a SHA-256 hash of `caelara-install-v1|<hostname>|<username>|<home directory>`. The raw hostname, username
  and path never leave your machine. The same installation always gets the same trial back (no duplicates); a different user,
  home directory or CI runner gets its own. The service also applies per-network rate limits.
- **Where it is kept:** `~/.caelaralabs/credentials.json`, readable by you only (mode 0600 on macOS and Linux; on Windows the file
  sits in your user profile, which Windows protects with its own permissions). It is never written into a project folder or into
  your MCP client config, and it is only ever printed masked.
- **Order of precedence:** `CAELARA_API_KEY` in the environment, then the saved credentials, then a free trial, then no key (each call
  then answers with its x402 pay-per-call terms).
- **Opt out:** set `CAELARA_NO_AUTO_TRIAL=1`. Nothing is requested during the MCP handshake; provisioning happens only before the
  first tool call.
- **When the trial runs out:** buy a one-time prepaid pack at https://caelaralabs.com/pass/?src=workbench (card or PayPal), or pay per call with x402 USDC on Base.

## Quickstart

```
npx -y @caelaralabs/mcp init
```

Gets a free trial key for this installation (or, with `--email you@company.com`, for that address), saves it to `~/.caelaralabs/credentials.json`, adds the server to `~/.cursor/mcp.json` (existing entries are kept and a `.bak` copy is made), and checks that a suite answers with your key. For any other MCP client that reads an `mcpServers` JSON file, pass its path with `--config <path>`. Use `--dry-run` to preview, or set `CAELARA_API_KEY` to reuse a key you already have.

## M2M agent loop

```
npx -y @caelaralabs/mcp m2m              # quickstart: discovery URL, key header, refuel headers
npx -y @caelaralabs/mcp m2m --dry-run    # run the reference agent loop on local fixture answers, no network
npx -y @caelaralabs/mcp m2m --live       # run it against https://edge.caelaralabs.com (or pass a host)
```

A program that calls the Open Edge Network on its own repeats one loop. It reads the discovery file
(https://edge.caelaralabs.com/.well-known/open-edge.json) and uses `CAELARA_KEY` or `CAELARA_API_KEY`, or else mints one free
trial key and keeps it in memory. It sends the key as `X-Caelara-Key` and negotiates a route (`POST /v1/route/negotiate`). It
screens the planned step with Caelara Shield (`POST /v1/shield/inspect`) and stops on a `block`. If the step is allowed, it
runs it, then verifies the signed receipt with `POST /v1/execution/verify` and offline with Ed25519 against
`/.well-known/jwks.json`. When a trial key runs low, answers carry `X-Caelara-Trial-Remaining` and `X-Caelara-Refuel-Url`, and
the loop prints the refuel link. When a call needs payment, it prints the x402 terms (network, asset, price) with no address.
The key is never printed. Add `--save <file>` to keep a minted trial key in a file with mode 0600. Heuristic screening — will
miss attacks.
