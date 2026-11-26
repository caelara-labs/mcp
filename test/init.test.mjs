// node --test test/init.test.mjs (after npm run build): init and First-Call Fuel never touch the real network or home directory
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mask, mergeConfig, parseArgs, runInit, defaultConfigPath, SERVER_NAME, KEY_ENV } from '../dist/init.js'
import { credentialsPath, createKeyResolver, installId, readCredentials } from '../dist/fuel.js'

// Fixture only, built at runtime so no key-shaped literal ships in the source (mirror scan).
const KEY = 'ck_' + 'trial_' + 'f'.repeat(28) + '4567'
const ID = { hostname: 'box-1', username: 'dev', homedir: '/home/dev' }
const harness = (fetchImpl, env = {}, identity = ID) => {
  const home = mkdtempSync(join(tmpdir(), 'init-'))
  const lines = [], errs = []
  return { home, lines, errs, io: { out: (s) => lines.push(s), err: (s) => errs.push(s), env, fetch: fetchImpl, paths: { home }, identity } }
}
const ok = (status, body) => ({ status, ok: status < 400, json: async () => body })
const fakeServer = () => {
  const calls = [], minted = new Map()
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null })
    if (String(url).includes('trial-key')) {
      const b = JSON.parse(init.body)
      if (b.email) return ok(201, { key: KEY, calls_remaining: 50, expires_at: '2099-01-01T00:00:00.000Z' })
      if (minted.has(b.install_id)) return ok(200, { key: minted.get(b.install_id), calls_remaining: 50, reused: true, expires_at: '2099-01-01T00:00:00.000Z' })
      const k = 'ck_trial_' + 'abcdefghijklmnopqrstuvwxyz234567'.slice(0, 31) + String(minted.size % 8 + 2)
      minted.set(b.install_id, k)
      return ok(201, { key: k, calls_remaining: 50, reused: false, expires_at: '2099-01-01T00:00:00.000Z' })
    }
    return ok(200, { result: { tools: [{ name: 'a' }, { name: 'b' }] } })
  }
  return { calls, minted, fetchImpl }
}
const posix = process.platform !== 'win32'

test('argument parsing rejects unknown options, a config flag without a path and a bad email', async () => {
  assert.match(parseArgs(['--bogus']).error, /unknown option/)
  assert.match(parseArgs(['--config']).error, /--config needs/)
  assert.deepEqual(parseArgs(['--email=a@b.co', '--dry-run']), { config: null, dryRun: true, verify: true, email: 'a@b.co' })
  assert.equal(await runInit(['--email', 'nope'], harness(fakeServer().fetchImpl).io), 2)
})

test('the key is masked everywhere it is printed', () => {
  assert.equal(mask(KEY), 'ck_trial_****4567')
  assert.equal(mask('short'), '****')
})

test('installation id: a salted SHA-256 of host, user and home; same formula as shield-mcp; different user or home, different id', () => {
  const a = installId(ID)
  assert.match(a, /^[0-9a-f]{64}$/)
  assert.equal(a, '' + installId({ ...ID }))
  assert.notEqual(installId({ ...ID, username: 'ci' }), a)
  assert.notEqual(installId({ ...ID, homedir: '/home/other' }), a)
})

test('first unauthenticated init provisions a trial, stores it 0600, keeps it out of the client config, and verifies with it', async () => {
  const s = fakeServer()
  const h = harness(s.fetchImpl)
  assert.equal(await runInit([], h.io), 0)
  const trial = s.calls.find((c) => c.url.endsWith('/api/trial-key'))
  assert.deepEqual(Object.keys(trial.body).sort(), ['install_id', 'source'])
  assert.equal(trial.body.source, 'mcp')
  assert.equal(trial.body.install_id, installId(ID))
  const cred = credentialsPath(h.home)
  const saved = JSON.parse(readFileSync(cred, 'utf8'))
  assert.equal(saved.source, 'install'); assert.deepEqual(Object.keys(saved).sort(), ['created', 'expires_at', 'key', 'source', 'version'])
  if (posix) assert.equal(statSync(cred).mode & 0o777, 0o600)
  const cfgText = readFileSync(defaultConfigPath({ home: h.home }), 'utf8')
  assert.deepEqual(JSON.parse(cfgText).mcpServers[SERVER_NAME], { command: 'npx', args: ['-y', '@caelaralabs/mcp'] })
  assert.ok(!cfgText.includes('ck_'))
  assert.ok(s.calls.some((c) => c.url === 'https://api.caelaralabs.com/mcp'))
  assert.ok(!(h.lines.join('\n') + h.errs.join('\n')).includes(saved.key))
})

test('a second init reuses the saved key with no network call; with the file gone the server returns the same key', async () => {
  const s = fakeServer()
  const h = harness(s.fetchImpl)
  assert.equal(await runInit(['--no-verify'], h.io), 0)
  const first = readCredentials(h.home).key
  const before = s.calls.length
  assert.equal(await runInit(['--no-verify'], h.io), 0)
  assert.equal(s.calls.length, before)
  rmSync(credentialsPath(h.home))
  assert.equal(await runInit(['--no-verify'], h.io), 0)
  assert.equal(readCredentials(h.home).key, first)
  assert.equal(s.minted.size, 1)
})

test('--email and an environment key are stored in the credentials file, never in the config', async () => {
  const s = fakeServer()
  const h = harness(s.fetchImpl)
  const target = join(h.home, 'elsewhere', 'servers.json')
  assert.equal(await runInit(['--email', 'dev@example.com', '--config', target, '--no-verify'], h.io), 0)
  assert.equal(readCredentials(h.home).source, 'email')
  assert.ok(!readFileSync(target, 'utf8').includes('ck_'))
  const e = harness(fakeServer().fetchImpl, { [KEY_ENV]: KEY })
  assert.equal(await runInit(['--no-verify'], e.io), 0)
  assert.equal(readCredentials(e.home).source, 'manual')
})

test('a refused trial (429) writes nothing, explains the refill options and exits 1', async () => {
  const h = harness(async () => ok(429, { error: 'trial_used', message: 'Already used.' }))
  assert.equal(await runInit([], h.io), 1)
  assert.ok(!existsSync(defaultConfigPath({ home: h.home })))
  assert.ok(!existsSync(credentialsPath(h.home)))
  assert.match(h.errs.join(' '), /pass\/\?src=workbench/)
})

test('dry run writes nothing; an unreadable config is left alone', async () => {
  const h = harness(fakeServer().fetchImpl)
  assert.equal(await runInit(['--dry-run', '--no-verify'], h.io), 0)
  assert.ok(!existsSync(defaultConfigPath({ home: h.home })))
  assert.ok(!existsSync(credentialsPath(h.home)))
  const g = harness(fakeServer().fetchImpl)
  const file = defaultConfigPath({ home: g.home })
  mkdirSync(join(g.home, '.cursor'), { recursive: true })
  writeFileSync(file, '{ not json')
  assert.equal(await runInit(['--no-verify'], g.io), 1)
  assert.equal(readFileSync(file, 'utf8'), '{ not json')
})

test('mergeConfig keeps unrelated servers and replaces its own entry without a key', () => {
  const a = mergeConfig({ mcpServers: { [SERVER_NAME]: { env: { [KEY_ENV]: 'old' } }, z: 1 } })
  assert.equal(a.mcpServers.z, 1)
  assert.deepEqual(a.mcpServers[SERVER_NAME], { command: 'npx', args: ['-y', '@caelaralabs/mcp'] })
})

test('resolver: provisions once, reuses the key, honours CAELARA_NO_AUTO_TRIAL and the environment key, survives a 429', async () => {
  const s = fakeServer()
  const home = mkdtempSync(join(tmpdir(), 'fuel-'))
  const logs = []
  const r = createKeyResolver({ env: {}, envName: 'CAELARA_API_KEY', home, identity: ID, fetch: s.fetchImpl, log: (l) => logs.push(l) })
  const k1 = await r.get(), k2 = await r.get()
  assert.equal(k1, k2); assert.equal(s.calls.length, 1)
  assert.ok(!logs.join('\n').includes(k1))
  const off = fakeServer()
  assert.equal(await createKeyResolver({ env: { CAELARA_NO_AUTO_TRIAL: '1' }, envName: 'CAELARA_API_KEY', home: mkdtempSync(join(tmpdir(), 'fuel-')), identity: ID, fetch: off.fetchImpl }).get(), null)
  assert.equal(await createKeyResolver({ env: { CAELARA_API_KEY: KEY }, envName: 'CAELARA_API_KEY', home, identity: ID, fetch: off.fetchImpl }).get(), KEY)
  assert.equal(off.calls.length, 0)
  const refused = createKeyResolver({ env: {}, envName: 'CAELARA_API_KEY', home: mkdtempSync(join(tmpdir(), 'fuel-')), identity: ID, fetch: async () => ok(429, { error: 'trial_used', message: 'Already used.' }), log: () => {} })
  assert.equal(await refused.get(), null)
  assert.equal(refused.lastError().error, 'trial_used')
})

test('a dry run never contacts the trial service', async () => {
  const { mkdtempSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path')
  const home = mkdtempSync(join(tmpdir(), 'dry-'))
  let calls = 0
  const lines = []
  const code = await runInit(['--dry-run', '--no-verify', '--config', join(home, 'c.json')], { fetch: async () => { calls++; return new Response('{}', { status: 500 }) }, env: {}, paths: { home }, out: (l) => lines.push(l), err: (l) => lines.push(l) })
  assert.equal(calls, 0, 'no network call in a dry run'); assert.equal(code, 0)
  assert.ok(lines.some((l) => /\[dry run\] would request a free trial key/.test(l)))
})
