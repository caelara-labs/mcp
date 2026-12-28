// agent-guard command implementation, separate from the entry point so it can be tested with a mocked fetch.
import { readFileSync } from 'node:fs'
import {
  CaelaraError,
  VERSION,
  checkDomainTrust,
  redactPII,
  scanPromptInjection,
  validateOutput,
  type ClientOptions,
  type FetchLike,
} from './index.js'

export const EXIT = { allow: 0, flagged: 1, usage: 2, billing: 3 } as const

export const HELP = `agent-guard ${VERSION}: check agent inputs and outputs from the command line

Usage
  agent-guard --scan "<text>"              Score text for prompt injection
  agent-guard --scan -                     Same, reading the text from stdin
  agent-guard --validate <file|-> [--schema <file>]
                                           Validate model output (JSON repair, schema)
  agent-guard --redact "<text>"            Redact PII (use - to read stdin)
  agent-guard --domain <domain>            Domain trust report

Options
  --json       Print the API response as JSON
  --help       Show this help
  --version    Print the version

Exit codes
  0  allow / pass / trusted (and --redact succeeded)
  1  review or block, validation failed, caution or risky domain, or the check
     could not complete
  2  usage error
  3  the API refused the request (HTTP 402 or 429): billing or rate limit

Environment
  CAELARA_API_KEY        Caelara key, sent as X-Caelara-Key
  CAELARA_X402_PAYMENT   Optional pre-signed x402 v2 payment, sent as PAYMENT-SIGNATURE (X-PAYMENT for older hosts)

Requests are processed by Caelara Labs edge APIs at *.caelaralabs.com
(agent.caelaralabs.com and compliance.caelaralabs.com), with a free trial key
(3 free live calls, https://caelaralabs.com/shield/#trial), CAELARA_API_KEY, or x402
USDC payment headers. There is no anonymous free tier: without a key or
payment the API answers HTTP 402.
`

export interface Io {
  out: (s: string) => void
  err: (s: string) => void
}

export interface Deps {
  fetch?: FetchLike
  readStdin: () => Promise<string>
  readFile?: (path: string) => string
}

type Action = { kind: 'scan' | 'redact'; text: string } | { kind: 'validate'; file: string; schema?: string } | { kind: 'domain'; domain: string }

export class UsageError extends Error {}

export interface Args {
  action: Action | null
  json: boolean
  help: boolean
  version: boolean
}

export function parseArgs(argv: string[]): Args {
  const a: Args = { action: null, json: false, help: false, version: false }
  let schema: string | undefined
  const set = (act: Action) => {
    if (a.action) throw new UsageError('use only one of --scan, --validate, --redact or --domain')
    a.action = act
  }
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1
    const flag = eq > 0 ? raw.slice(0, eq) : raw
    const inline = eq > 0 ? raw.slice(eq + 1) : undefined
    const value = (): string => {
      if (inline !== undefined) return inline
      const v = argv[i + 1]
      // "-" (stdin) is a value; other dash-prefixed words are flags.
      if (v === undefined || (v.startsWith('--') && v !== '-')) throw new UsageError(`${flag} needs a value`)
      i++
      return v
    }
    switch (flag) {
      case '--scan': set({ kind: 'scan', text: value() }); break
      case '--redact': set({ kind: 'redact', text: value() }); break
      case '--validate': set({ kind: 'validate', file: value() }); break
      case '--schema': schema = value(); break
      case '--domain': set({ kind: 'domain', domain: value() }); break
      case '--json': a.json = true; break
      case '--help': case '-h': a.help = true; break
      case '--version': case '-v': a.version = true; break
      default: throw new UsageError(`unknown option: ${raw}`)
    }
  }
  if (schema !== undefined) {
    if (a.action?.kind !== 'validate') throw new UsageError('--schema only works with --validate')
    a.action.schema = schema
  }
  return a
}

function normalizeDomain(input: string): string {
  const raw = input.trim()
  let host = raw
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).hostname
  } catch {
    throw new UsageError(`not a valid domain: ${input}`)
  }
  if (!host.includes('.')) throw new UsageError(`not a valid domain: ${input}`)
  return host
}

export async function run(argv: string[], env: NodeJS.ProcessEnv, io: Io, deps: Deps): Promise<number> {
  let args: Args
  try {
    args = parseArgs(argv)
  } catch (e) {
    io.err(`${e instanceof Error ? e.message : String(e)}\nRun agent-guard --help for usage.`)
    return EXIT.usage
  }
  if (args.help) {
    io.out(HELP)
    return EXIT.allow
  }
  if (args.version) {
    io.out(VERSION)
    return EXIT.allow
  }
  const action = args.action
  if (!action) {
    io.err('nothing to do: pass --scan, --validate, --redact or --domain\nRun agent-guard --help for usage.')
    return EXIT.usage
  }

  const readFile = deps.readFile ?? ((p: string) => readFileSync(p, 'utf8'))
  const opts: ClientOptions = { apiKey: env.CAELARA_API_KEY, payment: env.CAELARA_X402_PAYMENT, fetch: deps.fetch }

  // Gather input first so usage problems exit 2 before any request is made.
  let text = ''
  let schema: Record<string, unknown> | undefined
  let domain = ''
  try {
    if (action.kind === 'scan' || action.kind === 'redact') text = action.text === '-' ? await deps.readStdin() : action.text
    else if (action.kind === 'validate') {
      text = action.file === '-' ? await deps.readStdin() : readFile(action.file)
      if (action.schema) {
        const parsed: unknown = JSON.parse(action.schema === '-' ? await deps.readStdin() : readFile(action.schema))
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new UsageError('--schema must be a JSON object')
        schema = parsed as Record<string, unknown>
      }
    } else if (action.kind === 'domain') domain = normalizeDomain(action.domain)
    if (action.kind !== 'domain' && !text.trim()) throw new UsageError('input is empty')
  } catch (e) {
    const msg = e instanceof SyntaxError ? `--schema is not valid JSON: ${e.message}` : e instanceof Error ? e.message : String(e)
    io.err(`${msg}\nRun agent-guard --help for usage.`)
    return EXIT.usage
  }

  try {
    switch (action.kind) {
      case 'scan': {
        const r = await scanPromptInjection(text, opts)
        if (args.json) io.out(JSON.stringify(r))
        else {
          io.out(`${r.verdict.toUpperCase()} (risk score ${r.risk_score}/100)`)
          for (const m of r.matches) io.out(`  ${m.rule} (severity ${m.severity}): ${JSON.stringify(m.excerpt)}`)
        }
        return r.verdict === 'allow' ? EXIT.allow : EXIT.flagged
      }
      case 'validate': {
        const r = await validateOutput(text, { ...opts, schema })
        if (args.json) io.out(JSON.stringify(r))
        else {
          io.out(r.verdict === 'pass' ? 'PASS' : 'FAIL')
          io.out(`  JSON: ${r.json.parseable ? 'parseable' : 'not parseable'}${r.json.fixes_applied.length ? ` (fixed: ${r.json.fixes_applied.join(', ')})` : ''}`)
          if (r.schema) {
            io.out(`  schema: ${r.schema.valid ? 'valid' : r.schema.coerced_valid ? 'valid after coercion' : 'invalid'}`)
            for (const err of r.schema.errors) io.out(`    ${err}`)
          }
          if (r.citations.total) io.out(`  citations: ${r.citations.total}`)
        }
        return r.verdict === 'pass' ? EXIT.allow : EXIT.flagged
      }
      case 'redact': {
        const r = await redactPII(text, opts)
        if (args.json) io.out(JSON.stringify(r))
        else {
          io.out(r.redacted)
          io.err(r.total ? `redacted ${r.total}: ${r.findings.map((f) => `${f.type} x${f.count}`).join(', ')}` : 'no PII found')
        }
        return EXIT.allow
      }
      case 'domain': {
        const r = await checkDomainTrust(domain, opts)
        if (args.json) io.out(JSON.stringify(r))
        else {
          io.out(`${r.verdict.toUpperCase()}: ${r.domain} trust score ${r.trust_score}/100${r.partial ? ' (some checks incomplete)' : ''}`)
          for (const f of r.flags) io.out(`  ${f}`)
        }
        return r.verdict === 'trusted' ? EXIT.allow : EXIT.flagged
      }
    }
  } catch (e) {
    if (e instanceof CaelaraError) {
      if (args.json) io.out(JSON.stringify({ error: e.code, status: e.status, message: e.message, ...(e.guidance ? { guidance: e.guidance } : {}) }))
      io.err(e.guidance ?? `agent-guard: ${e.message}`)
      if (e.isBilling) return EXIT.billing
      // A guard that cannot reach its checker fails closed.
      return e.code === 'bad_request' && e.status === 0 ? EXIT.usage : EXIT.flagged
    }
    throw e
  }
}
