import { COMPANION_API_VERSION } from '@shared/companion'

/**
 * mDNS as a convenience: the paired desktop announces `_rorbu._tcp` with the
 * first 16 hex characters of its certificate fingerprint in TXT `fp`. When the
 * laptop moves to another Wi-Fi or the router hands out a new address, the
 * phone recognises it by that prefix and updates the stored addresses.
 *
 * The prefix only *finds* the desktop; it is not trusted for anything. Every
 * connection still pins the full fingerprint, so a device on the network that
 * copies the TXT record gets a TLS failure, not the token.
 */

/** What react-native-zeroconf reports for a resolved service (the fields we use). */
export interface DiscoveredService {
  name: string
  port: number
  ipv4: string[]
  ipv6: string[]
  txt: Record<string, string>
}

export interface KnownDesktop {
  fingerprint: string
  hosts: string[]
  port: number
}

export const FP_PREFIX_LENGTH = 16

/** True when this announcement is the desktop we are paired with. */
export function isOurDesktop(service: DiscoveredService, desktop: KnownDesktop): boolean {
  const fp = (service.txt.fp ?? '').toLowerCase()
  if (fp.length < FP_PREFIX_LENGTH || !desktop.fingerprint.startsWith(fp.slice(0, FP_PREFIX_LENGTH))) return false
  // `v` is optional in practice (an old desktop might not send it); when it is
  // there and names another API version, the address is useless to us.
  if (service.txt.v !== undefined && service.txt.v !== String(COMPANION_API_VERSION)) return false
  return service.port > 0 && service.port < 65536
}

/** Link-local IPv6 needs a zone index the phone cannot know; usable addresses only. */
function usable(address: string): boolean {
  if (address.includes(':')) return !/^fe80:/i.test(address)
  return !address.startsWith('169.254.')
}

/**
 * The updated address list: what discovery just saw comes first (IPv4 before
 * IPv6, since IPv4 is what most home routers actually route between Wi-Fi
 * clients), then the old addresses, so a stale-but-right address is still
 * tried if discovery was only half right. Returns null when nothing changed.
 */
export function mergeDiscovered(service: DiscoveredService, desktop: KnownDesktop): KnownDesktop | null {
  if (!isOurDesktop(service, desktop)) return null
  const found = [...service.ipv4, ...service.ipv6].filter(usable)
  if (found.length === 0) return null
  const hosts = [...new Set([...found, ...desktop.hosts])].slice(0, 8)
  const changed = service.port !== desktop.port || hosts.length !== desktop.hosts.length || hosts.some((h, i) => h !== desktop.hosts[i])
  return changed ? { ...desktop, hosts, port: service.port } : null
}
