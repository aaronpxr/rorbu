import type { InfoResponse } from '@shared/companion'
import { CompanionApiError, CompanionClient, originFor } from './client'
import { TransportError, isTransportError, type Transport } from './transport'

export type ReachResult =
  | { ok: true; host: string; info: InfoResponse }
  | { ok: false; reason: 'unreachable' | 'pin_mismatch' | 'unauthorized' }

/**
 * Finds the stored address that answers, with `GET /info` — the cheap call the
 * contract names for this. `preferred` (the host that worked last time) goes
 * first, so the common case costs one request.
 *
 * A 401 ends the search: the desktop is there and has revoked this phone.
 */
export async function reachDesktop(
  transport: Transport,
  desktop: { hosts: string[]; port: number; fingerprint: string; token: string },
  preferred: string | null
): Promise<ReachResult> {
  const order = preferred && desktop.hosts.includes(preferred) ? [preferred, ...desktop.hosts.filter((h) => h !== preferred)] : desktop.hosts
  let mismatch = false
  for (const host of order) {
    const client = new CompanionClient(transport, () => ({
      origin: originFor(host, desktop.port),
      fingerprint: desktop.fingerprint,
      token: desktop.token
    }))
    try {
      const info = await client.info()
      return { ok: true, host, info }
    } catch (e) {
      if (e instanceof CompanionApiError && (e.code === 'unauthorized' || e.code === 'forbidden')) {
        return { ok: false, reason: 'unauthorized' }
      }
      if (isTransportError(e, 'pin_mismatch')) mismatch = true
      else if (!(e instanceof TransportError) && !(e instanceof CompanionApiError)) throw e
    }
  }
  return { ok: false, reason: mismatch ? 'pin_mismatch' : 'unreachable' }
}
