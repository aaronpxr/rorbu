import { COMPANION_API_VERSION, COMPANION_SERVICE_TYPE } from '@shared/companion'

/**
 * Announces the companion server on the local network as `_rorbu._tcp`, so a
 * paired phone finds the desktop again after its address changed. Only while
 * the server runs; the TXT record carries just enough to pick the right
 * desktop (the start of the pinned fingerprint) — never anything secret.
 */

export function txtRecord(fingerprint: string): { fp: string; v: string } {
  return { fp: fingerprint.slice(0, 16), v: String(COMPANION_API_VERSION) }
}

export interface Advertisement {
  stop(): Promise<void>
}

/**
 * Starts the announcement. A failure here — no multicast on this network, the
 * port taken by another responder — is logged and nothing more: the phone can
 * still connect to the addresses it was paired with.
 */
export async function advertise(name: string, port: number, fingerprint: string): Promise<Advertisement> {
  // Loaded on demand: with the companion off (the default) there is no
  // reason to have a multicast stack in the process at all.
  const { default: Bonjour } = await import('bonjour-service')
  const bonjour = new Bonjour({}, (err: Error) => console.warn('[companion] mDNS:', err?.message ?? err))
  const service = bonjour.publish({
    name,
    type: COMPANION_SERVICE_TYPE,
    protocol: 'tcp',
    port,
    txt: txtRecord(fingerprint)
  })
  service.on('error', (err: Error) => console.warn('[companion] mDNS:', err?.message ?? err))

  let stopped = false
  return {
    stop: () => {
      if (stopped) return Promise.resolve()
      stopped = true
      // Say goodbye so phones drop the entry now rather than when its TTL runs
      // out; but a network that has gone away must not hold up a quit.
      return new Promise<void>((resolve) => {
        let finished = false
        const done = (): void => {
          if (finished) return
          finished = true
          clearTimeout(timer)
          try {
            bonjour.destroy()
          } catch {
            /* already gone */
          }
          resolve()
        }
        const timer = setTimeout(done, 1000)
        try {
          bonjour.unpublishAll(done)
        } catch {
          done()
        }
      })
    }
  }
}
