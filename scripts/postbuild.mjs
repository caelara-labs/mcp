// Make the CLI executable and keep the shebang first.
import { chmodSync, copyFileSync, readFileSync } from 'node:fs'
const f = new URL('../dist/cli.js', import.meta.url)
if (!readFileSync(f, 'utf8').startsWith('#!/usr/bin/env node')) throw new Error('dist/cli.js lost its shebang')
try { chmodSync(f, 0o755) } catch { /* not supported on this filesystem */ }
// The M2M loop is plain JavaScript (a byte-identical copy of the reference starter); ship it beside the CLI.
copyFileSync(new URL('../src/m2m-loop.mjs', import.meta.url), new URL('../dist/m2m-loop.mjs', import.meta.url))
console.log('dist ready')
