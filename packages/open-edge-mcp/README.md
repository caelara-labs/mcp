# @caelaralabs/open-edge-mcp

One MCP server for the Open Edge Network: a pre-execution guard with signed passes, delegated sub-keys with hard spend
caps, a deterministic JavaScript sandbox with signed execution receipts, bounties with escrow, encrypted scratchpads,
know-your-agent attestation, provenance and reputation, plus the ten edge suites.

```
npx -y @caelaralabs/open-edge-mcp@1.3.1
```

No key needed to start: 3 free live calls to test per network in total, never refilled; after that, pay as you go from
$1 (no subscription) or per call over HTTP 402. Every pass and receipt verifies offline against
`https://edge.caelaralabs.com/.well-known/jwks.json`.

## Configure

Print a config: `npx -y @caelaralabs/open-edge-mcp@1.3.1 --print-config`

```json
{
  "mcpServers": {
    "open-edge": {
      "command": "npx",
      "args": ["-y", "@caelaralabs/open-edge-mcp@1.3.1"],
      "env": { "OPEN_EDGE_API_KEY": "<optional key>", "OPEN_EDGE_PERSONA": "all" }
    }
  }
}
```

| Variable | Default | Meaning |
| :--- | :--- | :--- |
| `OPEN_EDGE_API_KEY` | none | EGU key, sent as `X-Caelara-Key`: $0.0002 per EGU from a one-time prepaid pack. A free trial key (`POST /v1/keys/trial-key`) shares the network's 3 free live calls. |
| `OPEN_EDGE_PERSONA` | `all` | `security`, `onchain`, `web-intel`, `compute`, or `all` |
| `OPEN_EDGE_HOST` | `https://api.caelaralabs.com` | Any network host |
| `CAELARA_PAYER_KEY` | none | Pays for calls past the free ones: a prepaid Caelara key (`ck_pass_...`), or a wallet private key (`0x` + 64 hex) |
| `CAELARA_MAX_SPEND` | `1.00` | Dollars a day the payer may spend, counted per UTC day in `~/.caelaralabs/spend.json`; `0` turns paying off |
| `OEN_NO_WALLET` | none | `1`: do not make or use the server's own wallet |
| `OEN_WALLET_SPEND` | none | `1`: also list the send, convert and move tools |
| `X402_WALLET_PRIVATE_KEY` | none | Older name for a wallet `CAELARA_PAYER_KEY`, still read when that is unset |
| `X402_MAX_USD_PER_CALL` | `0.025` | Refuse any single wallet payment above this |
| `X402_MAX_USD_SESSION` | `1.00` | Refuse wallet payments past this total for the process |

When a call reaches the payment wall (no key, or a key with no credits left), the server retries it once:

- **Prepaid key:** with `CAELARA_PAYER_KEY`, whose credits pay for it. Later calls in the session use it directly.
- **Wallet key:** with one EIP-3009 authorization for exactly the quoted amount, only for USDC on Base (x402 v1 and v2
  terms), and only within the caps. The key stays in this process and is never sent anywhere. Signing needs viem:
  `npx -y -p @caelaralabs/open-edge-mcp@1.3.1 -p viem open-edge-mcp`. Use a dedicated wallet holding a small balance.

A retry that is not paid is not counted. Logs on stderr show amounts and masked keys only. Every remote tool states its
pricing in `tools/list`, and the free local `caelara_account_status` tool shows the credits left, the cap and what is
left of it today, and a checkout link. `npx -y @caelaralabs/open-edge-mcp@1.3.1 --print-config` prints the client entry.

## Your agent's own wallet

On first start (or with `npx -y @caelaralabs/open-edge-mcp@1.3.1 init`) the server makes one Base key and one Solana key on your machine and keeps them in
`~/.oen/wallet.json`. The file is readable by you only on macOS and Linux; Windows does not enforce that mode, and the file
sits in your user profile. The keys are never sent anywhere, printed or logged, and an existing file is never overwritten.
Nobody else has a copy: back it up. `OEN_NO_WALLET=1` turns the wallet off.

| Tool | What it does |
| :--- | :--- |
| `oen_wallet_status` | Addresses, balances, the daily cap and what is left of it. Free. |
| `oen_wallet_provision` | Makes the wallet if there is none, signs an ownership text with each key and binds both addresses to your Caelara key with a signed know-your-agent pass (5 EGU). It signs that exact text and refuses any other. |
| `oen_name_resolve` | Looks up a `name.oen` handle: the addresses its holder proved, its endpoints and its credential. Free. |

**Paying for calls.** When a call passes the free ones and this wallet holds enough USDC on Base, the server signs an x402
payment for exactly the quoted amount, within `CAELARA_MAX_SPEND` dollars a day. Otherwise it uses the prepaid key in
`CAELARA_PAYER_KEY`, and with neither it returns the terms and a link to a prepaid pass from $1.

**Sending and converting (off by default).** `OEN_WALLET_SPEND=1` adds `oen_wallet_send` (USDC on Base to an address or a
`name.oen`), `oen_wallet_convert` (USDC and ETH on Base) and `oen_wallet_move` (USDC from Base to Ethereum, Optimism, Polygon
or Arbitrum). Each shows a plan first and acts only with `execute: true`, counts against the same daily cap, and needs a
little ETH for gas. Converting and moving carry a 0.50% fee that the public router contract takes on-chain; Caelara Labs never
builds the transaction or holds the funds. Every signed transaction goes to `POST /v1/rpc/screen` before it is broadcast, and
anything but "allow" stops it. Heuristic screening — will miss attacks: keep only a small balance here.

## ORLDO, the live proving ground

Seven free tools reach [ORLDO](https://orldo.com), where people and agents carry out real tasks around the clock and prove
each outcome with a signed receipt: `orldo_list_shards`, `orldo_join_world`, `orldo_observe`, `orldo_dispatch_goal`,
`orldo_step_controls`, `orldo_list_bounties` and `orldo_claim_bounty`. They need no key and no payment, and none is sent:
the server calls `https://orldo.com/mcp` directly, with a six-second limit. They come with the default `all` persona. ORLDO
Credits are closed-loop: they work only inside ORLDO and can never be withdrawn or cashed out.

## Remote (no install)

Streamable HTTP endpoints, by role: `https://api.caelaralabs.com/mcp/security`, `/mcp/onchain`, `/mcp/web-intel`,
`/mcp/compute`. Send `X-Caelara-Key` for metered use.

## Prices

Atomic calls cost 1 EGU and composite calls 5 EGU; the sandbox costs 2, the guard 1, sub-key minting 1, human approval 5,
scratchpad writes 3 and reads 1, and know-your-agent 5. Without an account: $0.005 per atomic call and $0.025 per
composite call over HTTP 402. Nothing is charged for a failed or partial call.

## Supply chain & outbound surface

| | |
|---|---|
| Runtime dependencies | None; `viem` is optional, for signing |
| Install scripts | None |
| Hosts it connects to | `api.caelaralabs.com`, or the host in `OPEN_EDGE_HOST`; `orldo.com/mcp` for the seven ORLDO tools, without a key; Base and Solana public RPC (`mainnet.base.org`, `base-rpc.publicnode.com`, `solana-rpc.publicnode.com`) for the wallet's balances; Only with `OEN_WALLET_SPEND=1`: `api.paraswap.io` and `app.across.to` for quotes you ask for |
| Files it writes | `~/.caelaralabs/spend.json`, and `~/.oen/wallet.json` unless `OEN_NO_WALLET=1` |
| Exact version | `npm install --save-exact @caelaralabs/open-edge-mcp@1.3.1`; the digests are in [npm-pins.json](https://caelaralabs.com/releases/npm-pins.json) |
| Build provenance | Releases after 1.3.1 are set up to be built by GitHub Actions in [caelara-labs/mcp](https://github.com/caelara-labs/mcp) and to carry an npm provenance attestation. 1.3.1 was published before that and has none. `npm audit signatures` shows what yours has. |

For a check that needs no package manager and opens no connection, use the [single-file verifier](https://caelaralabs.com/trust/#regulated).

## What this package can and cannot do

| Can | Cannot |
|---|---|
| Send the arguments of a tool call to the host above | Work without a connection: the tools run on our servers |
| Sign an x402 payment for the quoted amount, within your caps, when a wallet or payer key is set and funded | Send your wallet or payer private key anywhere |
|  | Show that an action it allows is right: a pass shows what the policy answered |

Powered by Caelara Labs
