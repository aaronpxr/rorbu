import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, X509Certificate, type KeyObject } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The companion server's TLS certificate: self-signed, EC P-256, made once and
 * kept, because the phone pins its fingerprint at pairing time — a new
 * certificate would unpair every device.
 *
 * Node can sign but has no API to build a certificate, so the few DER
 * structures an X.509 v3 certificate needs are written out here. That is about
 * eighty lines against a dependency tree of ASN.1 libraries; the result is
 * checked with Node's own `X509Certificate` every time it is loaded.
 */

export interface CompanionCertificate {
  key: string
  cert: string
  /** SHA-256 over the DER, lowercase hex without colons. */
  fingerprint: string
}

/** Long enough that it never expires under a paired phone; the pin is what is trusted, not the dates. */
const VALID_YEARS = 20
const COMMON_NAME = 'Rorbu companion'

/* ------------------------------------------------------------------ DER */

function length(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n])
  const bytes: number[] = []
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff)
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function tlv(tag: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), length(body.length), body])
}

const sequence = (...parts: Buffer[]): Buffer => tlv(0x30, Buffer.concat(parts))
const set = (...parts: Buffer[]): Buffer => tlv(0x31, Buffer.concat(parts))
const explicit = (n: number, body: Buffer): Buffer => tlv(0xa0 + n, body)
const octetString = (body: Buffer): Buffer => tlv(0x04, body)
const bitString = (body: Buffer, unusedBits = 0): Buffer => tlv(0x03, Buffer.concat([Buffer.from([unusedBits]), body]))
const utf8String = (s: string): Buffer => tlv(0x0c, Buffer.from(s, 'utf8'))
const boolTrue = (): Buffer => tlv(0x01, Buffer.from([0xff]))

function oid(dotted: string): Buffer {
  const [a, b, ...rest] = dotted.split('.').map(Number)
  const out = [40 * a + b]
  for (const n of rest) {
    const chunk = [n & 0x7f]
    for (let v = Math.floor(n / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift((v & 0x7f) | 0x80)
    out.push(...chunk)
  }
  return tlv(0x06, Buffer.from(out))
}

/** A non-negative INTEGER from big-endian bytes. */
function integer(bytes: Buffer): Buffer {
  let start = 0
  while (start < bytes.length - 1 && bytes[start] === 0) start++
  const trimmed = bytes.subarray(start)
  return tlv(0x02, trimmed[0] & 0x80 ? Buffer.concat([Buffer.from([0]), trimmed]) : trimmed)
}

/** UTCTime until 2049, GeneralizedTime from 2050 on, as RFC 5280 asks. */
function time(d: Date): Buffer {
  const iso = d.toISOString().replace(/[-:T]/g, '').slice(0, 14) // YYYYMMDDHHMMSS
  return d.getUTCFullYear() < 2050
    ? tlv(0x17, Buffer.from(`${iso.slice(2)}Z`, 'ascii'))
    : tlv(0x18, Buffer.from(`${iso}Z`, 'ascii'))
}

const ECDSA_WITH_SHA256 = '1.2.840.10045.4.3.2'

function extension(id: string, critical: boolean, value: Buffer): Buffer {
  return sequence(oid(id), ...(critical ? [boolTrue()] : []), octetString(value))
}

/** A fresh self-signed certificate for `key`. Exported for the self-test. */
export function buildCertificate(privateKey: KeyObject, publicKey: KeyObject, now = new Date()): Buffer {
  const serial = randomBytes(16)
  serial[0] &= 0x7f
  serial[0] |= 0x01 // positive and never zero
  const name = sequence(set(sequence(oid('2.5.4.3'), utf8String(COMMON_NAME))))
  const notBefore = new Date(now.getTime() - 24 * 60 * 60_000)
  const notAfter = new Date(now)
  notAfter.setUTCFullYear(notAfter.getUTCFullYear() + VALID_YEARS)
  const algorithm = sequence(oid(ECDSA_WITH_SHA256))

  const extensions = sequence(
    // basicConstraints: not a CA
    extension('2.5.29.19', true, sequence()),
    // keyUsage: digitalSignature
    extension('2.5.29.15', true, bitString(Buffer.from([0x80]), 7)),
    // extKeyUsage: serverAuth
    extension('2.5.29.37', false, sequence(oid('1.3.6.1.5.5.7.3.1')))
  )

  const tbs = sequence(
    explicit(0, integer(Buffer.from([2]))), // v3
    integer(serial),
    algorithm,
    name,
    sequence(time(notBefore), time(notAfter)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    explicit(3, extensions)
  )
  const signature = sign('sha256', tbs, privateKey) // DER-encoded ECDSA-Sig-Value
  return sequence(tbs, algorithm, bitString(signature))
}

function pem(label: string, der: Buffer): string {
  const body = der.toString('base64').replace(/.{1,64}/g, '$&\n')
  return `-----BEGIN ${label}-----\n${body}-----END ${label}-----\n`
}

export function fingerprintOf(cert: X509Certificate): string {
  return createHash('sha256').update(cert.raw).digest('hex')
}

function writePrivate(path: string, data: string): void {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, data, { mode: 0o600 })
  // `mode` only applies to a file that did not exist yet.
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
}

/**
 * The certificate in `dir`, made on first use. One that cannot be read, does
 * not match its key, or has expired is replaced — paired phones then refuse
 * the new fingerprint, which is the point of pinning.
 */
export function loadOrCreateCertificate(dir: string, now = new Date()): CompanionCertificate {
  mkdirSync(dir, { recursive: true })
  const keyFile = join(dir, 'key.pem')
  const certFile = join(dir, 'cert.pem')

  if (existsSync(keyFile) && existsSync(certFile)) {
    try {
      const key = readFileSync(keyFile, 'utf8')
      const cert = readFileSync(certFile, 'utf8')
      const x509 = new X509Certificate(cert)
      const fresh = new Date(x509.validTo).getTime() > now.getTime() + 24 * 60 * 60_000
      if (fresh && x509.checkPrivateKey(createPrivateKey(key))) {
        return { key, cert, fingerprint: fingerprintOf(x509) }
      }
      console.warn('[companion] the certificate is expired or does not match its key; making a new one')
    } catch (err) {
      console.warn('[companion] the certificate could not be read; making a new one:', (err as Error).message)
    }
  }

  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const der = buildCertificate(privateKey, publicKey, now)
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const cert = pem('CERTIFICATE', der)
  writePrivate(keyFile, key)
  writeFileSync(certFile, cert)
  return { key, cert, fingerprint: fingerprintOf(new X509Certificate(der)) }
}
