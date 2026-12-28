// scripts/setup-local-fallback.mjs: probes loopback model servers only, writes the config only where told, never
// stores a key, and produces a file withModelQuotaFallback accepts. Uses a real loopback HTTP server.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import * as S from '../scripts/setup-local-fallback.mjs'
import * as G from '../dist/esm/index.js'

const SCRIPT = fileURLToPath(new URL('../scripts/setup-local-fallback.mjs', import.meta.url))
let server, base, dir
const hits = []

before(async () => {
  server = createServer((req, res) => {
    hits.push(req.url)
    if (req.url === '/v1/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ object: 'list', data: [{ id: 'llama3.2' }, { id: 'qwen2.5' }] })); return }
    res.writeHead(404); res.end()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${server.address().port}/v1`
  dir = mkdtempSync(join(tmpdir(), 'agent-guard-fallback-'))
})
after(() => { server.close(); rmSync(dir, { recursive: true, force: true }) })

const quiet = () => { const lines = []; return { lines, log: (l) => lines.push(l), err: (l) => lines.push(l) } }
// A closed loopback port, so probing finds nothing there.
const DEAD = [{ name: 'none', baseUrl: 'http://127.0.0.1:9/v1' }]

test('probeServer lists models from a loopback server and refuses anything else', async () => {
  const p = await S.probeServer(base)
  assert.deepEqual(p, { ok: true, models: ['llama3.2', 'qwen2.5'] })
  let called = false
  const r = await S.probeServer('http://192.168.1.20:11434/v1', { fetchImpl: async () => { called = true; return new Response('{}') } })
  assert.equal(r.ok, false); assert.equal(called, false, 'non-loopback addresses are never contacted')
  assert.equal((await S.probeServer('http://127.0.0.1:9/v1', { timeoutMs: 500 })).ok, false)
})

test('detects a local server among candidates and writes a config the SDK accepts', async () => {
  const out = join(dir, 'nested', 'fallbacks.json')
  const q = quiet()
  const code = await S.main(['--out', out], { ...q, candidates: [...DEAD, { name: 'ollama', baseUrl: base }] })
  assert.equal(code, 0, q.lines.join('\n'))
  const cfg = JSON.parse(readFileSync(out, 'utf8'))
  assert.equal(cfg.schema, 1)
  assert.deepEqual(cfg.fallbacks, [{ name: 'ollama', kind: 'local', baseUrl: base, model: 'llama3.2' }])
  assert.doesNotThrow(() => G.parseModelFallbackConfig(cfg))
  assert.doesNotThrow(() => G.withModelQuotaFallback({ baseUrl: 'https://api.primary.example/v1' }, G.parseModelFallbackConfig(cfg).fallbacks))
})

test('a free tier is stored by environment variable name only; the key value is never read or written', async () => {
  const out = join(dir, 'free.json')
  const secret = 'fk_' + 'z'.repeat(40)
  process.env.SETUP_TEST_FREE_KEY = secret
  const q = quiet()
  try {
    const code = await S.main(['--out', out, '--url', base, '--model', 'qwen2.5', '--free-tier-url', 'https://free.provider.example/v1', '--free-tier-key-env', 'SETUP_TEST_FREE_KEY', '--free-tier-model', 'small'], q)
    assert.equal(code, 0, q.lines.join('\n'))
  } finally { delete process.env.SETUP_TEST_FREE_KEY }
  const text = readFileSync(out, 'utf8')
  assert.ok(!text.includes(secret) && !q.lines.join('\n').includes(secret), 'no key in the file or the output')
  const cfg = JSON.parse(text)
  assert.deepEqual(cfg.fallbacks[1], { name: 'free-tier', kind: 'free-tier', baseUrl: 'https://free.provider.example/v1', model: 'small', apiKeyEnv: 'SETUP_TEST_FREE_KEY' })
  assert.equal(cfg.fallbacks[0].model, 'qwen2.5')
  assert.doesNotThrow(() => G.parseModelFallbackConfig(cfg))
})

test('refuses: no --out, a remote --url, an http free tier, a missing key env name, env files, and overwriting', async () => {
  const cases = [
    [[], 2],
    [['--out', join(dir, 'a.json'), '--url', 'http://10.1.2.3:11434/v1'], 2],
    [['--out', join(dir, 'b.json'), '--free-tier-url', 'http://free.provider.example/v1', '--free-tier-key-env', 'K'], 2],
    [['--out', join(dir, 'c.json'), '--free-tier-url', 'https://free.provider.example/v1'], 2],
    [['--out', join(dir, 'd.json'), '--bogus'], 2],
    [['--out', join(dir, '.env'), '--url', base], 1],
    [['--out', join(dir, '.env.local'), '--url', base], 1],
    [['--out', join(dir, '.dev.vars'), '--url', base], 1],
  ]
  for (const [argv, want] of cases) {
    const q = quiet()
    assert.equal(await S.main(argv, { ...q, candidates: DEAD }), want, argv.join(' '))
  }
  for (const n of ['.env', '.env.local', '.dev.vars', 'a.json', 'b.json', 'c.json', 'd.json']) assert.equal(existsSync(join(dir, n)), false, n)
  const keep = join(dir, 'keep.json')
  writeFileSync(keep, '{"mine":true}\n')
  assert.equal(await S.main(['--out', keep, '--url', base], quiet()), 1)
  assert.equal(readFileSync(keep, 'utf8'), '{"mine":true}\n', 'an existing file is left alone')
  assert.equal(await S.main(['--out', keep, '--url', base, '--force'], quiet()), 0)
  assert.equal(JSON.parse(readFileSync(keep, 'utf8')).fallbacks[0].kind, 'local')
})

test('nothing found and no free tier: exits 1 and writes nothing; --check writes nothing either', async () => {
  const out = join(dir, 'none.json')
  assert.equal(await S.main(['--out', out], { ...quiet(), candidates: DEAD }), 1)
  assert.equal(existsSync(out), false)
  assert.equal(await S.main(['--check'], { ...quiet(), candidates: [{ name: 'ollama', baseUrl: base }] }), 0)
  assert.equal(await S.main(['--check'], { ...quiet(), candidates: DEAD }), 1)
})

test('runs as a CLI', async () => {
  const out = join(dir, 'cli.json')
  // Async on purpose: the mock server lives in this process, so a blocking spawn would starve it.
  const { stdout } = await promisify(execFile)(process.execPath, [SCRIPT, '--out', out, '--url', base], { encoding: 'utf8' })
  assert.match(stdout, /Found local at .* \(2 models: llama3\.2, qwen2\.5\)/)
  assert.match(stdout, /Wrote local \(local\) to /)
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).fallbacks[0].baseUrl, base)
})
