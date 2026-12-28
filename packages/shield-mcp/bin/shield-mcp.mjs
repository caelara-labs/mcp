#!/usr/bin/env node
// shield-mcp            starts the stdio MCP server
// shield-mcp init ...   one-step quickstart: free trial key, MCP client config, connectivity check
const arg = process.argv[2]
if (arg === '--help' || arg === '-h' || arg === 'help') {
  process.stdout.write(`shield-mcp: Caelara Shield MCP server (stdio). Powered by Caelara Labs.

Usage:
  npx -y @caelaralabs/shield-mcp            start the stdio MCP server (for MCP clients)
  npx -y @caelaralabs/shield-mcp init       free trial key, MCP client config and a connectivity check
                                            (options: --email <address>, --config <path>, --dry-run)
  npx -y @caelaralabs/shield-mcp --version  print the version
  npx -y @caelaralabs/shield-mcp --print-config  MCP client entry with the optional funding variables

Environment:
  CAELARA_KEY                 Caelara key sent as X-Caelara-Key (ck_trial_, ck_edge_ or ck_pass_)
  CAELARA_NO_AUTO_TRIAL=1     never request a free trial automatically
  CAELARA_SHIELD_URL          base URL (default https://shield.caelaralabs.com)
  CAELARA_SHIELD_TIMEOUT_MS   request timeout in milliseconds (default 3000)
  CAELARA_CLEARANCE           optional clearance_id from an earlier shield_preflight
  CAELARA_PAYER_KEY           pays for calls past the free ones: a prepaid ck_pass_ key, or a wallet key
                              (0x + 64 hex) that signs USDC payments here and is never sent anywhere (needs viem)
  CAELARA_MAX_SPEND           dollars a day the payer may spend (default 1.00; 0 turns paying off)

Without a key, calls answer with pay-per-call terms. Keys and prepaid packs: https://caelaralabs.com/pass/?src=workbench
Heuristic screening — will miss attacks. No findings is not proof of safety.
`)
} else if (arg === '--version' || arg === '-v') {
  const { SERVER_INFO } = await import('../src/index.mjs')
  process.stdout.write(SERVER_INFO.version + '\n')
} else if (arg === '--print-config') {
  const { configTemplate } = await import('../src/init.mjs')
  process.stdout.write(JSON.stringify(configTemplate(), null, 2) + '\n')
} else if (arg === 'init') {
  const { runInit } = await import('../src/init.mjs')
  process.exitCode = await runInit(process.argv.slice(3))
} else {
  const { runStdio } = await import('../src/index.mjs')
  runStdio()
}
