// Refresh the bundled offline snapshot from the live suites: tools/list from each suite's /mcp.
//   node scripts/snapshot.mjs
import { writeFileSync } from 'node:fs'
const SUITES = ['api', 'social', 'agent', 'compliance', 'ecom', 'seo', 'docs', 'crypto', 'geo', 'media']
const out = {}
for (const s of SUITES) {
  const r = await fetch(`https://${s}.caelaralabs.com/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
  const j = await r.json()
  if (!Array.isArray(j?.result?.tools)) throw new Error(`no tools from ${s}`)
  out[s] = j.result.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))
}
writeFileSync(new URL('../src/snapshot.json', import.meta.url), JSON.stringify({ takenAt: new Date().toISOString(), suites: out }, null, 2) + '\n')
console.log(Object.entries(out).map(([s, t]) => `${s}:${t.length}`).join(' '))
