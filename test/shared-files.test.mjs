// The wallet and payment sources are shared with @caelaralabs/open-edge-mcp as byte-identical copies (line endings aside).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('shared wallet and payment files match packages/open-edge-mcp', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8').replace(/\r/g, '')
  for (const f of ['wallet', 'spend', 'wallet-tools', 'payer', 'x402']) assert.equal(read(`../src/${f}.ts`), read(`../packages/open-edge-mcp/src/${f}.ts`), f)
})
