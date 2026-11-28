#!/usr/bin/env node
// caelara-mcp: stdio MCP server exposing the Caelara Labs suites as tools (caelara_<suite>_<tool>).
//   npx -y @caelaralabs/mcp [--suites=compliance,seo] [--print-config]
//   npx -y @caelaralabs/mcp init [--email you@company.com]   free trial key (First-Call Fuel) + MCP client config + connectivity check
// With no CAELARA_API_KEY the server reads ~/.caelaralabs/credentials.json, or provisions a free trial for this installation on
// the first tool call (never during the handshake). CAELARA_NO_AUTO_TRIAL=1 turns that off.
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { buildTools, callTool, printConfig, refresh, selectSuites, snapshotTools, withNetworkTools, type RegisteredTool } from './registry.js'
import { createKeyResolver, REFILL } from './fuel.js'

const VERSION = '1.3.3'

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
  const server = new Server({ name: 'caelara', version: VERSION }, { capabilities: { tools: { listChanged: true } } })

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as { type: 'object'; properties?: Record<string, unknown> } })),
  }))

  const keys = createKeyResolver({ env: process.env, envName: 'CAELARA_API_KEY', log: (s) => { process.stderr.write(s + '\n') } })

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const t = tools.find((x) => x.name === req.params.name)
    if (!t) return { content: [{ type: 'text', text: JSON.stringify({ error: 'unknown_tool', name: req.params.name }) }], isError: true }
    const key = await keys.get()
    const env = key ? { ...process.env, CAELARA_API_KEY: key } : process.env
    const r = await callTool(t, (req.params.arguments ?? {}) as Record<string, unknown>, env)
    const trial = keys.lastError()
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
