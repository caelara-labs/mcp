#!/usr/bin/env node
// open-edge-mcp: stdio MCP server for the Open Edge Network.
//   npx -y @caelaralabs/open-edge-mcp              every persona; 3 free live calls per network (no key)
//   OPEN_EDGE_API_KEY=<key> npx -y @caelaralabs/open-edge-mcp
//   npx -y @caelaralabs/open-edge-mcp init         make this machine's wallet and print its addresses
//   npx -y @caelaralabs/open-edge-mcp --print-config
// Environment:
//   OPEN_EDGE_API_KEY       EGU key (sent as X-Caelara-Key; $0.0002 per EGU)
//   OPEN_EDGE_PERSONA       security | onchain | web-intel | compute | all (default all)
//   OPEN_EDGE_HOST          default https://api.caelaralabs.com
//   CAELARA_PAYER_KEY       optional: pays for calls past the free ones. A prepaid Caelara key (ck_pass_...) is used for
//                           the retry; a wallet key (0x + 64 hex) signs a USDC payment on Base here and is never sent
//                           anywhere (needs viem: npx -y -p @caelaralabs/open-edge-mcp -p viem open-edge-mcp)
//   CAELARA_MAX_SPEND       dollars a day the payer may spend (default 1.00; 0 turns paying off), in ~/.caelaralabs/spend.json
//   OEN_NO_WALLET=1         do not make or use this server's own wallet (~/.oen/wallet.json, made on first start)
//   OEN_WALLET_SPEND=1      also list the tools that send, convert and move this wallet's USDC (off by default)
//   X402_WALLET_PRIVATE_KEY older name for a wallet CAELARA_PAYER_KEY (still read when CAELARA_PAYER_KEY is unset)
//   X402_MAX_USD_PER_CALL   default 0.025      X402_MAX_USD_SESSION   default 1.00
// Diagnostics go to stderr; stdout carries only protocol messages.
import { createInterface } from 'node:readline'
import { createProxy, PERSONAS, VERSION, type Persona } from './proxy.js'
import { createPayer, viemSigner, type Payer } from './x402.js'
import { createSpendCap, parseMaxSpend, parsePayerKey, redact } from './payer.js'
import { ensureWallet } from './wallet.js'
import { createWalletTools } from './wallet-tools.js'

const env = process.env
const argv = process.argv.slice(2)

if (argv.includes('--version')) {
  process.stdout.write(VERSION + '\n')
  process.exit(0)
}
if (argv.includes('--print-config')) {
  process.stdout.write(JSON.stringify({ mcpServers: { 'open-edge': { command: 'npx', args: ['-y', '@caelaralabs/open-edge-mcp'], env: { OPEN_EDGE_API_KEY: '<optional key>', OPEN_EDGE_PERSONA: 'all', CAELARA_PAYER_KEY: '<optional: ck_pass_... prepaid key, or a 0x wallet key that never leaves this machine>', CAELARA_MAX_SPEND: '1.00' } } } }, null, 2) + '\n')
  process.exit(0)
}

const noWallet = env.OEN_NO_WALLET === '1'

async function main() {
  if (argv[0] === 'init') {
    if (noWallet) throw new Error('OEN_NO_WALLET=1 is set, so no wallet was made.')
    const { wallet, created } = await ensureWallet()
    process.stdout.write(`${created ? 'Made a wallet' : 'This machine already has a wallet'}: ${wallet.file}\n  Base (eip155:8453)    ${wallet.base}\n  Solana (mainnet)      ${wallet.solana}\nOnly this file holds its private keys. Back it up; nobody else can restore it.\nUSDC on Base in this wallet pays for calls past the free ones, up to CAELARA_MAX_SPEND dollars a day (default 1.00).\n`)
    return
  }
  const persona = (env.OPEN_EDGE_PERSONA ?? 'all') as Persona | 'all'
  if (persona !== 'all' && !(PERSONAS as readonly string[]).includes(persona)) {
    process.stderr.write(`OPEN_EDGE_PERSONA must be one of: all, ${PERSONAS.join(', ')}\n`)
    process.exit(2)
  }
  const log = (s: string) => process.stderr.write(redact(s) + '\n')
  const parsed = parsePayerKey(env.CAELARA_PAYER_KEY || env.X402_WALLET_PRIVATE_KEY)
  const max = parseMaxSpend(env.CAELARA_MAX_SPEND ?? (env.X402_WALLET_PRIVATE_KEY && !env.CAELARA_PAYER_KEY ? env.X402_MAX_USD_SESSION : undefined))
  if (max.warning) log(`open-edge-mcp: ${max.warning}`)
  const cap = createSpendCap({ maxUsd: max.usd })
  let payer: Payer | undefined, creditKey: string | undefined, payerInfo: Record<string, unknown> | undefined
  if (parsed && 'error' in parsed) log(`open-edge-mcp: ${parsed.error} Paying is off.`)
  else if (parsed?.kind === 'credit') {
    creditKey = parsed.key
    payerInfo = { configured: true, kind: 'caelara_key', max_spend_usd_per_day: max.usd }
    log(`open-edge-mcp: calls past the free ones are paid from CAELARA_PAYER_KEY credits, up to $${max.usd} a day`)
  } else if (parsed?.kind === 'x402') {
    payer = createPayer(await viemSigner(parsed.privateKey), { maxUsdPerCall: Number(env.X402_MAX_USD_PER_CALL ?? 0.025), maxUsdSession: Number(env.X402_MAX_USD_SESSION ?? max.usd), daily: cap })
    payerInfo = { configured: true, kind: 'local_wallet', max_spend_usd_per_day: max.usd }
    log(`open-edge-mcp: calls past the free ones are paid from the local wallet, up to $${max.usd} a day`)
  }
  // This server's own wallet: made here on first start unless a wallet key is already configured. No network call.
  const apiKey = env.OPEN_EDGE_API_KEY || undefined
  let own: { payer: Payer; address: string } | undefined
  if (!noWallet && !payer) {
    try {
      const { wallet, created } = await ensureWallet()
      own = { address: wallet.base, payer: createPayer(wallet.signer, { maxUsdPerCall: Number(env.X402_MAX_USD_PER_CALL ?? 0.025), maxUsdSession: Number(env.X402_MAX_USD_SESSION ?? max.usd), daily: cap }) }
      payerInfo = { ...(payerInfo ?? { configured: true, kind: 'own_wallet', max_spend_usd_per_day: max.usd }), own_wallet: { address: wallet.base, network: 'eip155:8453', pays: 'first, when it holds enough USDC' } }
      if (created) log(`open-edge-mcp: made a wallet in ${wallet.file} (Base ${wallet.base}). Its keys are only in that file: back it up. OEN_NO_WALLET=1 turns this off.`)
    } catch (e) {
      log(`open-edge-mcp: no local wallet: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  const walletTools = createWalletTools({ host: env.OPEN_EDGE_HOST, userAgent: `open-edge-mcp/${VERSION}`, cap, key: async () => apiKey ?? creditKey, payer: payer ?? own?.payer, off: noWallet, spend: env.OEN_WALLET_SPEND === '1' })
  const ownWallet = own && { ...own, holds: () => walletTools.funds(own!.address) }
  const proxy = createProxy({ host: env.OPEN_EDGE_HOST, persona, apiKey, payer, ownWallet, walletTools, creditKey, cap, payerInfo, log })
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line.trim()) continue
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n')
      continue
    }
    const out = await proxy.handle(msg)
    if (out) process.stdout.write(JSON.stringify(out) + '\n')
  }
}

main().catch((e) => {
  process.stderr.write(`open-edge-mcp: ${redact(e instanceof Error ? e.message : String(e))}\n`)
  process.exit(1)
})
