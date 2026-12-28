// The agent's own wallet: one Base key and one Solana key, made on this machine and kept in ~/.oen/wallet.json.
// Non-custodial: the keys are written to that file and used in this process. No function here returns, logs or sends one.
//   - an existing file is never overwritten, even when it cannot be read;
//   - the file is 0600 in a 0700 folder on POSIX systems. Windows does not enforce those modes: the file sits in the user profile.
//   - both keys are in the formats ordinary wallets import, so the holder can move them without this program.
// @caelaralabs/mcp ships a byte-identical copy of this file (test/shared-files.test.mjs there).
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign as edSign } from 'node:crypto'
import { chmodSync, constants, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { TypedDataSigner } from './x402.js'

export const BASE = 'eip155:8453', SOLANA = 'solana:mainnet'
const HEX_KEY = /^0x[0-9a-f]{64}$/, EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex')

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
export function b58encode(b: Uint8Array): string {
  let n = BigInt('0x' + (Buffer.from(b).toString('hex') || '0')), s = ''
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n }
  for (const x of b) { if (x !== 0) break; s = '1' + s }
  return s
}
export function b58decode(s: string): Buffer {
  let n = 0n
  for (const ch of s) { const i = B58.indexOf(ch); if (i < 0) throw new Error('not base58'); n = n * 58n + BigInt(i) }
  const hex = n === 0n ? '' : n.toString(16), zeros = /^1*/.exec(s)![0].length
  return Buffer.concat([Buffer.alloc(zeros), Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex')])
}

const P = 2n ** 255n - 19n
const power = (b: bigint, e: bigint) => { let r = 1n; for (b %= P; e > 0n; e >>= 1n, b = (b * b) % P) if (e & 1n) r = (r * b) % P; return r }
/** True when 32 bytes are a point on ed25519. A program-derived address is the first hash that is not one. */
function onCurve(bytes: Buffer): boolean {
  const y = BigInt('0x' + Buffer.from(bytes).reverse().toString('hex')) & (2n ** 255n - 1n), yy = (y * y) % P
  const d = (P - 121665n) * power(121666n, P - 2n)
  const xx = ((yy + P - 1n) * power(d * yy + 1n, P - 2n)) % P
  return xx === 0n || power(xx, (P - 1n) / 2n) === 1n
}
/** The standard account that holds a mint for an owner. Public nodes read this one account, but refuse to list an owner's accounts. */
export function tokenAccount(owner: string, mint: string): string {
  const program = b58decode('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL')
  const seeds = [b58decode(owner), b58decode('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'), b58decode(mint)]
  for (let bump = 255; bump >= 0; bump--) {
    const h = createHash('sha256').update(Buffer.concat([...seeds, Buffer.of(bump), program, Buffer.from('ProgramDerivedAddress')])).digest()
    if (!onCurve(h)) return b58encode(h)
  }
  throw new Error('no token account address')
}

export interface EvmTx { to: string; data?: string; value: bigint; nonce: number; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }
export interface Wallet {
  file: string
  created_at: string
  base: string
  solana: string
  /** EIP-712 signer for x402 payments (src/x402.ts). */
  signer: TypedDataSigner
  /** Signs the network's fixed ownership text for one of this wallet's own addresses, and refuses any other text. */
  proveOwnership(message: string, name: string): Promise<string>
  /** Signs one transaction on Base. */
  signBase(tx: EvmTx): Promise<string>
}

export const walletPath = (home: string = homedir()) => join(home, '.oen', 'wallet.json')

// The only text this wallet signs as a message. The server sends it, so it is checked word for word: a Solana key would
// otherwise sign any bytes it was given, and those bytes could be a transaction.
const PROOF = /^Open Edge Network: I control this payment address\.\nName: ([a-z0-9.-]{3,64})\nNetwork: (eip155:8453|solana:mainnet)\nAddress: ([0-9A-Za-z]{32,44})\nOperator: [0-9a-f]{64}\nSigning this moves no funds\.$/

const accounts = async () => (await import('viem/accounts')) as unknown as {
  generatePrivateKey(): `0x${string}`
  privateKeyToAccount(k: string): { address: string; signTypedData(a: unknown): Promise<string>; signMessage(a: { message: string }): Promise<string>; signTransaction(a: unknown): Promise<string> }
}

function open(file: string): Wallet {
  const broken = (why: string) => new Error(`${file} ${why}. It was left as it is: move it away or restore it, then start again.`)
  let j: any
  try { j = JSON.parse(readFileSync(file, 'utf8')) } catch { throw broken('is not readable JSON') }
  const base = j?.base?.address, solana = j?.solana?.address, evmKey = j?.base?.private_key, solKey = j?.solana?.private_key
  if (j?.version !== 1 || !EVM_ADDRESS.test(base) || !HEX_KEY.test(evmKey) || typeof solana !== 'string' || typeof solKey !== 'string') throw broken('is not a wallet file this version knows')
  let secret: Buffer
  try { secret = b58decode(solKey) } catch { throw broken('holds an unreadable Solana key') }
  if (secret.length !== 64 || b58encode(secret.subarray(32)) !== solana) throw broken('holds a Solana key that does not match its address')
  const account = async () => {
    const a = (await accounts()).privateKeyToAccount(evmKey)
    if (a.address.toLowerCase() !== base.toLowerCase()) throw broken('holds a Base key that does not match its address')
    return a
  }
  return {
    file, created_at: String(j.created_at ?? ''), base, solana,
    signer: { address: base, signTypedData: async (a) => (await account()).signTypedData(a) },
    async proveOwnership(message, name) {
      const m = PROOF.exec(message)
      if (!m || m[1] !== name || m[3] !== (m[2] === BASE ? base : solana)) throw new Error('The network asked this wallet to sign something other than its ownership text, so nothing was signed.')
      if (m[2] === BASE) return (await account()).signMessage({ message })
      const key = createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, secret.subarray(0, 32)]), format: 'der', type: 'pkcs8' })
      return b58encode(edSign(null, Buffer.from(message), key))
    },
    signBase: async (tx) => (await account()).signTransaction({ type: 'eip1559', chainId: 8453, ...tx }),
  }
}

/** The wallet on this machine, or null when there is none. Throws when the file is there and cannot be used. */
export const readWallet = (home: string = homedir()): Wallet | null => (existsSync(walletPath(home)) ? open(walletPath(home)) : null)

/** The wallet on this machine; made first when there is none. No network call. */
export async function ensureWallet(home: string = homedir(), now: () => number = Date.now): Promise<{ wallet: Wallet; created: boolean }> {
  const had = readWallet(home)
  if (had) return { wallet: had, created: false }
  const file = walletPath(home), { generatePrivateKey, privateKeyToAccount } = await accounts()
  const evm = generatePrivateKey(), jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' })
  const pub = Buffer.from(jwk.x!, 'base64url'), secret = Buffer.concat([Buffer.from(jwk.d!, 'base64url'), pub])
  const body = {
    version: 1, created_at: new Date(now()).toISOString(),
    warning: 'These are private keys. Whoever holds this file controls the addresses in it. There is no copy anywhere else: back it up yourself.',
    base: { network: BASE, address: privateKeyToAccount(evm).address, private_key: evm },
    solana: { network: SOLANA, address: b58encode(pub), private_key: b58encode(secret) },
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  // Written whole under another name, then put in place only if nothing is there: two servers starting together end up with
  // one wallet, and neither reads half a file.
  const draft = `${file}.${randomBytes(6).toString('hex')}`
  writeFileSync(draft, JSON.stringify(body, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
  try { chmodSync(draft, 0o600) } catch { /* not supported on this file system */ }
  let created = true
  try {
    try { linkSync(draft, file) } catch (e) {
      if ((e as { code?: string }).code === 'EEXIST') throw e
      copyFileSync(draft, file, constants.COPYFILE_EXCL) // a file system without hard links
    }
  } catch (e) {
    if ((e as { code?: string }).code !== 'EEXIST') throw e
    created = false
  } finally { unlinkSync(draft) }
  return { wallet: open(file), created }
}
