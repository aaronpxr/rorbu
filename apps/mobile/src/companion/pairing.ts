import { COMPANION_API_VERSION, type PairRequest, type PairResponse, type PairingOffer } from '@shared/companion'
import { CompanionApiError, CompanionClient, originFor } from './client'
import { TransportError, isTransportError, type Transport } from './transport'

/**
 * Reading the pairing QR code and trading its one-time code for a device token.
 */

export type OfferProblem =
  /** Not JSON, or JSON that is not a pairing offer (another app's QR code). */
  | 'not_rorbu'
  /** A Rorbu offer from a newer or older desktop than this app speaks. */
  | 'version'
  /** The code's time is up; the desktop shows a fresh one. */
  | 'expired'
  /** Looks like an offer but a field is missing or malformed. */
  | 'invalid'

export type OfferResult = { ok: true; offer: PairingOffer } | { ok: false; problem: OfferProblem }

const FINGERPRINT = /^[0-9a-f]{64}$/

/**
 * Checks a scanned QR payload. The checks that matter for safety: the
 * fingerprint must be a full SHA-256 (it is the only thing the TLS connection
 * is anchored to), and an expired code is refused here rather than sent,
 * because sending it only teaches the user that pairing "sometimes fails".
 *
 * `skewMs` forgives a phone clock that runs a little ahead of the desktop's.
 */
export function parseOffer(raw: string, now: number, skewMs = 30_000): OfferResult {
  let value: unknown
  try {
    value = JSON.parse(raw.trim())
  } catch {
    return { ok: false, problem: 'not_rorbu' }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, problem: 'not_rorbu' }
  const o = value as Record<string, unknown>
  if (!('v' in o) || !('fp' in o) || !('code' in o)) return { ok: false, problem: 'not_rorbu' }
  if (o.v !== COMPANION_API_VERSION) return { ok: false, problem: 'version' }

  const hosts = Array.isArray(o.hosts) ? o.hosts.filter((h): h is string => typeof h === 'string' && h.trim() !== '') : []
  const fp = typeof o.fp === 'string' ? o.fp.toLowerCase().replace(/:/g, '') : ''
  if (
    typeof o.name !== 'string' ||
    hosts.length === 0 ||
    typeof o.port !== 'number' ||
    !Number.isInteger(o.port) ||
    o.port < 1 ||
    o.port > 65535 ||
    !FINGERPRINT.test(fp) ||
    typeof o.code !== 'string' ||
    o.code === '' ||
    typeof o.expires !== 'number'
  ) {
    return { ok: false, problem: 'invalid' }
  }
  if (o.expires + skewMs <= now) return { ok: false, problem: 'expired' }

  return {
    ok: true,
    offer: {
      v: COMPANION_API_VERSION,
      name: o.name,
      hosts: hosts.map((h) => h.trim()),
      port: o.port,
      fp,
      code: o.code,
      expires: o.expires
    }
  }
}

export interface PairOutcome {
  host: string
  response: PairResponse
}

export type PairFailure =
  /** No host answered at all: other network, firewall, desktop asleep. */
  | { kind: 'unreachable' }
  /** A host answered with a different certificate than the QR code names. */
  | { kind: 'pin_mismatch' }
  /** The desktop answered and said no. */
  | { kind: 'refused'; error: CompanionApiError }

export class PairingError extends Error {
  readonly failure: PairFailure
  constructor(failure: PairFailure) {
    super(failure.kind === 'refused' ? failure.error.message : failure.kind)
    this.name = 'PairingError'
    this.failure = failure
  }
}

/**
 * Tries the offer's hosts in order. A host that does not answer, or answers
 * with the wrong certificate, is skipped: the desktop lists every interface it
 * has (Wi-Fi, Ethernet, a VPN, Docker's bridge), and only some of them are
 * reachable from the phone — the wrong certificate on one of them is somebody
 * else's machine on a reused address, which is exactly what the pin is for.
 *
 * A host that answers with an HTTP error ends the search: that was the
 * desktop, it has seen the code, and asking it again on another address would
 * only burn the one-time code.
 */
export async function pairWithOffer(transport: Transport, offer: PairingOffer, request: Omit<PairRequest, 'code'>): Promise<PairOutcome> {
  let sawMismatch = false
  for (const host of offer.hosts) {
    const client = new CompanionClient(transport, () => ({ origin: originFor(host, offer.port), fingerprint: offer.fp, token: null }))
    try {
      const response = await client.call('POST /pair', { ...request, code: offer.code })
      return { host, response }
    } catch (e) {
      if (e instanceof CompanionApiError) throw new PairingError({ kind: 'refused', error: e })
      if (isTransportError(e, 'pin_mismatch')) {
        sawMismatch = true
        continue
      }
      if (e instanceof TransportError) continue
      throw e
    }
  }
  throw new PairingError(sawMismatch ? { kind: 'pin_mismatch' } : { kind: 'unreachable' })
}
