// The `m2m` option (1.2.2) and the guarantee that every earlier command is unchanged. Run after `npm run build`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const home = mkdtempSync(join(tmpdir(), 'mcp-m2m-'))
const cli = (args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 15000, env: { ...process.env, HOME: home, USERPROFILE: home, CAELARA_NO_AUTO_TRIAL: '1', CAELARA_KEY: '', CAELARA_API_KEY: '', ...env } })
const FIXTURE_KEY = 'ck_trial_' + 'fixture0dryrun0key0never0printed'

test('--help is the 1.2.1 text byte for byte, plus exactly the added init --with-rules (1.3.2), m2m and wallet (1.4.0) lines', () => {
  const before = fixture('help-1.2.1.txt').split('\n')
  const now = cli(['--help'])
  assert.equal(now.status, 0)
  const after = now.stdout.split('\n')
  const added = after.filter((l) => !before.includes(l))
  assert.equal(added.length, 7)
  assert.deepEqual(added.slice(2).map((l) => l.trim().split(/ {2,}/)[0].slice(0, 20)), ['CAELARA_PAYER_KEY', 'or a wallet key (0x ', 'CAELARA_MAX_SPEND', 'OEN_NO_WALLET=1', 'OEN_WALLET_SPEND=1'])
  assert.match(added[0], /^ {2}npx -y @caelaralabs\/mcp init --with-rules {3}also write pre-execution rules to \.\/AGENTS\.md/)
  assert.match(added[1], /^ {2}npx -y @caelaralabs\/mcp m2m {17}M2M quickstart/)
  assert.equal(after.filter((l) => !added.includes(l)).join('\n'), before.join('\n'))
  assert.equal(cli(['-h']).stdout, now.stdout); assert.equal(cli(['help']).stdout, now.stdout)
})

test('--print-config and --version answer as before (the version is the package version)', () => {
  assert.equal(cli(['--print-config']).stdout, fixture('print-config-1.2.1.txt'))
  assert.equal(cli(['--print-config', '--suites=compliance,seo']).stdout, fixture('print-config-suites-1.2.1.txt'))
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(cli(['--version']).stdout, pkg.version + '\n')
  const server = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8'))
  assert.equal(server.version, pkg.version); assert.equal(server.packages[0].version, pkg.version)
  assert.equal(pkg.mcpName, 'com.caelaralabs/mcp'); assert.equal(pkg.homepage, 'https://edge.caelaralabs.com'); assert.equal(pkg.repository.url, 'git+https://github.com/caelara-labs/mcp.git')
  assert.equal(server.websiteUrl, 'https://edge.caelaralabs.com')
})

test('m2m prints the quickstart: how to run it, discovery URL, key header and refuel headers', () => {
  const r = cli(['m2m'])
  assert.equal(r.status, 0)
  for (const s of ['m2m --dry-run', 'm2m --live', 'https://edge.caelaralabs.com/.well-known/open-edge.json', 'X-Caelara-Key', 'X-Caelara-Trial-Remaining', 'X-Caelara-Refuel-Url', 'Heuristic screening — will miss attacks', 'Powered by Caelara Labs']) assert.ok(r.stdout.includes(s), s)
  assert.doesNotMatch(r.stdout, /0x[0-9a-f]{40}|\bswaps?\b|\bdex\b|subscription/i)
  assert.equal(cli(['m2m', '--bogus']).status, 2)
})

test('m2m --dry-run runs the whole loop with no network and never prints a key', () => {
  const r = cli(['m2m', '--dry-run'])
  assert.equal(r.status, 0, r.stdout + r.stderr)
  for (const step of ['discover', 'key', 'refuel', 'negotiate', 'shield', 'act', 'verify', 'done']) assert.match(r.stdout, new RegExp(`^${step}\\s`, 'm'))
  assert.ok(!(r.stdout + r.stderr).includes(FIXTURE_KEY))
  const mine = 'ck_pass_' + 'packagesentinelpackagesentinel'
  const k = cli(['m2m', '--dry-run'], { CAELARA_API_KEY: mine })
  assert.equal(k.status, 0); assert.match(k.stdout, /using CAELARA_KEY/); assert.ok(!(k.stdout + k.stderr).includes(mine))
  assert.equal(cli(['m2m', '--dry-run', '--fixture=block']).status, 3)
  assert.equal(cli(['m2m', '--dry-run', '--fixture=402']).status, 4)
})

test('the build ships the loop unchanged', () => {
  const shipped = readFileSync(new URL('../dist/m2m-loop.mjs', import.meta.url))
  assert.deepEqual(shipped, readFileSync(new URL('../src/m2m-loop.mjs', import.meta.url)))
})
