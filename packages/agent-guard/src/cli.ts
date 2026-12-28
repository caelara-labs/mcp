#!/usr/bin/env node
// agent-guard: prompt-injection scan, output validation, PII redaction and domain trust from the shell.
//   npx -y @caelaralabs/agent-guard --scan "text to check"
import { run } from './run.js'

const io = {
  out: (s: string) => process.stdout.write(s.endsWith('\n') ? s : s + '\n'),
  err: (s: string) => process.stderr.write(s.endsWith('\n') ? s : s + '\n'),
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of process.stdin) chunks.push(typeof c === 'string' ? Buffer.from(c) : c)
  return Buffer.concat(chunks).toString('utf8')
}

run(process.argv.slice(2), process.env, io, { readStdin })
  .then((code) => {
    process.exitCode = code
  })
  .catch((e) => {
    process.stderr.write(`agent-guard: ${e instanceof Error ? e.message : String(e)}\n`)
    process.exitCode = 1
  })
