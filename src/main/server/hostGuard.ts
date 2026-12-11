import { timingSafeEqual } from 'node:crypto'

/**
 * The checks that stand between the local server and a web page.
 *
 * Kept free of Electron and of the settings store so they can be tested
 * directly — they are the reason the server is safe to leave running, and they
 * were the one part of it with no test at all.
 */

export function isLoopback(host: string): boolean {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost'
}

/**
 * The hostname a request claims to have been sent to, minus any port.
 * `[::1]:1234` and `127.0.0.1:1234` both have to come out as the bare address.
 */
export function hostnameOf(header: string | undefined): string {
  const value = (header ?? '').trim().toLowerCase()
  if (!value) return ''
  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    return close === -1 ? value.slice(1) : value.slice(1, close)
  }
  // A bare IPv6 literal has several colons and no port; only strip a port when
  // there is exactly one colon to strip.
  const first = value.indexOf(':')
  if (first === -1) return value
  if (first !== value.lastIndexOf(':')) return value
  return value.slice(0, first)
}

/**
 * True when a request may proceed on the strength of its Host header.
 *
 * Rebinding a hostname the attacker controls onto 127.0.0.1 makes their page
 * same-origin with this server, and a same-origin GET carries no Origin header
 * at all — so an Origin check alone would never see it. While we are bound to
 * loopback, only a loopback Host is a request we sent to ourselves; anything
 * else is a name that resolved here from outside.
 */
export function hostHeaderAllowed(boundHost: string, hostHeader: string | undefined): boolean {
  if (!isLoopback(boundHost)) return true
  const claimed = hostnameOf(hostHeader)
  return !claimed || isLoopback(claimed)
}

/** Constant-time bearer comparison. An empty key means the server asks for none. */
export function bearerMatches(authorization: string | undefined, key: string): boolean {
  const wanted = key.trim()
  if (!wanted) return true
  const expected = Buffer.from(`Bearer ${wanted}`, 'utf8')
  const actual = Buffer.from(authorization ?? '', 'utf8')
  // The length is not the secret; the bytes are, so compare those in constant time.
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}
