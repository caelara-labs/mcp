#!/usr/bin/env node
// caelara-mcp: stdio MCP server exposing the Caelara Labs suites as tools (caelara_<suite>_<tool>).
//   npx -y @caelaralabs/mcp [--suites=compliance,seo] [--print-config]
//   npx -y @caelaralabs/mcp init [--email you@company.com]   free trial key (First-Call Fuel) + MCP client config + connectivity check
// With no CAELARA_API_KEY the server reads ~/.caelaralabs/credentials.json, or provisions a free trial for this installation on
// the first tool call (never during the handshake). CAELARA_NO_AUTO_TRIAL=1 turns that off.
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { buildTools, findTool, printConfig, refresh, selectSuites, snapshotTools, withNetworkTools, type RegisteredTool } from './registry.js'
import { createKeyResolver, REFILL } from './fuel.js'
import { paidCall, type Funding } from './pay.js'
import { createSpendCap, parseMaxSpend, parsePayerKey, redact } from './payer.js'
import { ensureWallet } from './wallet.js'
import { createWalletTools } from './wallet-tools.js'
import { createPayer, viemSigner, type Payer } from './x402.js'

const VERSION = '1.4.1'

const HELP = `caelara-mcp: one MCP server (stdio) for the ten Caelara Labs API suites. Powered by Caelara Labs.

Usage:
  npx -y @caelaralabs/mcp                     start the stdio MCP server (for MCP clients)
  npx -y @caelaralabs/mcp init                free trial key, MCP client config and a connectivity check
                                              (options: --email <address>, --config <path>, --dry-run)
  npx -y @caelaralabs/mcp init --with-rules   also write pre-execution rules to ./AGENTS.md (or --rules-dir <path>)
  npx -y @caelaralabs/mcp m2m                 M2M quickstart; m2m --dry-run or m2m --live [host] runs the agent loop
  npx -y @caelaralabs/mcp --print-config      print a ready-to-paste mcpServers entry
  npx -y @caelaralabs/mcp --suites=geo,seo    load only some suites (also CAELARA_SUITES)
  npx -y @caelaralabs/mcp --version           print the version

Environment:
  CAELARA_API_KEY          Caelara key sent as X-Caelara-Key (ck_trial_, ck_edge_ or ck_pass_)
  CAELARA_NO_AUTO_TRIAL=1  never request a free trial automatically
  CAELARA_PAYER_KEY        optional: pays for calls past the free ones when the local wallet cannot. A prepaid Caelara key,
                           or a wallet key (0x + 64 hex) used instead of the local wallet and never sent anywhere
  CAELARA_MAX_SPEND        dollars a day this machine may spend on calls and from its wallet (default 1.00; 0 = nothing)
  OEN_NO_WALLET=1          do not make or use a local wallet (~/.oen/wallet.json, made on first start)
  OEN_WALLET_SPEND=1       also list the tools that send, convert and move the wallet's USDC (off by default)
  CAELARA_X402_PAYMENT     optional pre-signed x402 v2 payment to forward
  CAELARA_CLEARANCE        optional clearance_id from a Caelara Shield preflight
  CAELARA_OFFLINE=1        use the bundled tool list only

Without a key, calls answer with pay-per-call terms. Keys and prepaid packs: https://caelaralabs.com/pass/?src=workbench
`

async function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    process.stdout.write(HELP)
    return
  }
  if (argv[0] === 'init') {
    const { runInit } = await import('./init.js')
    process.exitCode = await runInit(argv.slice(1))
    return
  }
  if (argv[0] === 'm2m') {
    process.exitCode = await runM2m(argv.slice(1))
    return
  }
  let suites
  try {
    suites = selectSuites(argv, process.env)
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`)
    process.exit(2)
  }
  if (argv.includes('--print-config')) {
    process.stdout.write(printConfig(suites) + '\n')
    return
  }
  if (argv.includes('--version')) {
    process.stdout.write(VERSION + '\n')
    return
  }

  // Instant start from the bundled snapshot; refreshed from the live suites in the background.
  let tools: RegisteredTool[] = withNetworkTools(buildTools(suites, snapshotTools()))
  const env = process.env, log = (s: string) => { process.stderr.write(`caelara-mcp: ${redact(s)}\n`) }
  const keys = createKeyResolver({ env, envName: 'CAELARA_API_KEY', log: (s) => { process.stderr.write(s + '\n') } })
  const max = parseMaxSpend(env.CAELARA_MAX_SPEND), cap = createSpendCap({ maxUsd: max.usd }), parsed = parsePayerKey(env.CAELARA_PAYER_KEY)
  if (max.warning) log(max.warning)
  if (parsed && 'error' in parsed) log(`${parsed.error} It is not used.`)
  const creditKey = parsed && 'key' in parsed ? parsed.key : undefined
  const noWallet = env.OEN_NO_WALLET === '1', caps = { maxUsdSession: max.usd, daily: cap }
  // A configured wallet key, or else the wallet of this machine, made here on first start. No network call, and the
  // handshake does not wait for it.
  const wallet: Promise<{ payer: Payer; address: string } | null> = (async () => {
    if (parsed && 'privateKey' in parsed) { const s = await viemSigner(parsed.privateKey); return { payer: createPayer(s, caps), address: s.address } }
    if (noWallet) return null
    const { wallet: w, created } = await ensureWallet()
    if (created) log(`made a wallet in ${w.file} (Base ${w.base}). Its keys are only in that file: back it up. OEN_NO_WALLET=1 turns this off.`)
    return { payer: createPayer(w.signer, caps), address: w.base }
  })().catch((e) => { log(`no local wallet: ${e instanceof Error ? e.message : String(e)}`); return null })
  const walletPayer: Payer = {
    pay: async (t, r) => { const w = await wallet; if (!w) throw new Error('there is no local wallet to pay from'); return w.payer.pay(t, r) },
    refund: (t) => { void wallet.then((w) => w?.payer.refund(t)) },
    spentUsd: () => cap.spentUsd(),
  }
  const local = createWalletTools({ userAgent: 'CaelaraLabs-Engine/1.0', cap, key: async () => (await keys.get()) ?? creditKey, payer: walletPayer, off: noWallet, spend: env.OEN_WALLET_SPEND === '1' })
  const funding: Funding = { cap, creditKey, log, wallet: { payer: walletPayer, holds: async () => { const w = await wallet; return w ? local.funds(w.address) : null } } }

  const server = new Server({ name: 'caelara', version: VERSION }, { capabilities: { tools: { listChanged: true } } })

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...tools, ...local.tools].map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as { type: 'object'; properties?: Record<string, unknown> } })),
  }))

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (local.has(req.params.name)) { await wallet; return local.call(req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>) }
    const t = findTool(tools, req.params.name)
    if (!t) return { content: [{ type: 'text', text: JSON.stringify({ error: 'unknown_tool', name: req.params.name }) }], isError: true }
    const key = await keys.get()
    const callEnv = key ? { ...env, CAELARA_API_KEY: key } : env
    const trial = keys.lastError()
    const r = await paidCall(t, (req.params.arguments ?? {}) as Record<string, unknown>, callEnv, funding, { trialError: key ? null : trial })
    if (!key && r.isError && trial) {
      return { content: [{ type: 'text', text: r.text }, { type: 'text', text: JSON.stringify({ refill: REFILL, trial }) }], isError: true }
    }
    return { content: [{ type: 'text', text: r.text }], isError: r.isError }
  })

  await server.connect(new StdioServerTransport())

  if (process.env.CAELARA_OFFLINE !== '1') {
    refresh(suites).then((live) => {
      tools = withNetworkTools(buildTools(suites, live.tools, live.telemetry))
      server.sendToolListChanged().catch(() => undefined)
    }).catch(() => undefined)
  }
}

// `m2m`: print the M2M quickstart; `m2m --dry-run` (no network) or `m2m --live [host]` runs the reference agent loop.
// The loop is dist/m2m-loop.mjs, a byte-identical copy of the standalone starter. CAELARA_KEY, or else CAELARA_API_KEY, is
// the key; without either the live loop mints one free trial key and keeps it in memory only.
async function runM2m(args: string[]): Promise<number> {
  const loop = await import(new URL('./m2m-loop.mjs', import.meta.url).href)
  const live = args.includes('--live')
  if (!live && !args.includes('--dry-run')) {
    const extra = args.filter((a) => a !== '--help' && a !== '-h')
    if (extra.length) { process.stderr.write(`unknown option ${extra[0]}: use m2m, m2m --dry-run or m2m --live [host]\n`); return 2 }
    process.stdout.write(loop.QUICKSTART)
    return 0
  }
  const key = process.env.CAELARA_KEY || process.env.CAELARA_API_KEY || ''
  return loop.run({ argv: args.filter((a) => a !== '--live'), env: { ...process.env, CAELARA_KEY: key } })
}

main().catch((e) => {
  process.stderr.write(`caelara-mcp: ${e instanceof Error ? e.message : String(e)}\n`)
  process.exit(1)
})
