// Content identifiers the app can check without a library: CIDv1, base32 (lowercase, `b` prefix), `raw` codec, sha2-256. That is
// what Pinata gives a small JSON document (`bafkrei…`). Every other form is refused rather than trusted, because a CID the browser
// cannot verify says nothing about the bytes a gateway returns for it.

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'
/** CID version 1, multicodec `raw` (0x55), multihash sha2-256 (0x12) of 32 bytes (0x20). */
const PREFIX = [0x01, 0x55, 0x12, 0x20]

function base32Encode(bytes: Uint8Array): string {
  let out = ''
  let bits = 0
  let value = 0
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31]
  return out
}

function base32Decode(text: string): Uint8Array | undefined {
  const out: number[] = []
  let bits = 0
  let value = 0
  for (const char of text) {
    const index = ALPHABET.indexOf(char)
    if (index < 0) return undefined
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  // The unused trailing bits must be zero, or two strings would name one CID.
  if (bits > 0 && (value & ((1 << bits) - 1)) !== 0) return undefined
  return Uint8Array.from(out)
}

/** The CIDv1 (raw, sha2-256) of `bytes`: what a gateway must serve for it. */
export async function rawCid(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
  return `b${base32Encode(Uint8Array.from([...PREFIX, ...digest]))}`
}

/** Whether `cid` is a CID this module can verify (it does not check any bytes). */
export function isVerifiableCid(cid: string): boolean {
  if (!cid.startsWith('b')) return false
  const decoded = base32Decode(cid.slice(1))
  return decoded !== undefined && decoded.length === PREFIX.length + 32 && PREFIX.every((byte, i) => decoded[i] === byte)
}

/** Throws unless `bytes` are exactly what `cid` names. A CID of another form is refused, never taken on trust. */
export async function assertBytesMatchCid(cid: string, bytes: Uint8Array): Promise<void> {
  if (!isVerifiableCid(cid)) {
    throw new Error(`The poll's metadata CID (${cid.slice(0, 24)}…) is not a raw sha2-256 CIDv1 (bafkrei…), so its content cannot be checked and is not shown.`)
  }
  if ((await rawCid(bytes)) !== cid) {
    throw new Error('The IPFS gateway returned content that does not match the poll\'s CID, so it is not shown.')
  }
}
