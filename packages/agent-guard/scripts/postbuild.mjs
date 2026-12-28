// Mark the CommonJS build, make the CLI executable and keep the shebang first.
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
writeFileSync(new URL('../dist/cjs/package.json', import.meta.url), JSON.stringify({ type: 'commonjs' }) + '\n')
const f = new URL('../dist/esm/cli.js', import.meta.url)
if (!readFileSync(f, 'utf8').startsWith('#!/usr/bin/env node')) throw new Error('dist/esm/cli.js lost its shebang')
try { chmodSync(f, 0o755) } catch { /* not supported on this filesystem */ }
console.log('dist ready')
