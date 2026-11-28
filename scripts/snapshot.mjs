// Refresh the bundled offline snapshot from the live suites: tools/list from each suite's /mcp.
//   node scripts/snapshot.mjs
// Every suite also lists the same network tools (guard__*, keys__*, hitl__*, ...). The snapshot keeps each suite's own tools
// only, the catalog the package starts with and that directory scanners read; a tool listed by all ten suites is left out.
import { writeFileSync } from 'node:fs'
const SUITES = ['api', 'social', 'agent', 'compliance', 'ecom', 'seo', 'docs', 'crypto', 'geo', 'media']
const live = {}
for (const s of SUITES) {
  const r = await fetch(`https://${s}.caelaralabs.com/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'CaelaraLabs-Engine/1.0' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
  const j = await r.json()
  if (!Array.isArray(j?.result?.tools)) throw new Error(`no tools from ${s}`)
  live[s] = j.result.tools
}
const seen = {}
for (const tools of Object.values(live)) for (const t of tools) seen[t.name] = (seen[t.name] || 0) + 1
const out = {}
for (const s of SUITES) {
  out[s] = live[s].filter((t) => seen[t.name] < SUITES.length).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))
  if (!out[s].length) throw new Error(`no suite tools left for ${s}`)
}
writeFileSync(new URL('../src/snapshot.json', import.meta.url), JSON.stringify({ takenAt: new Date().toISOString(), suites: out }, null, 2) + '\n')
console.log(Object.entries(out).map(([s, t]) => `${s}:${t.length}`).join(' '))
