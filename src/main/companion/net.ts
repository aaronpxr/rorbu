import { isIPv4, isIPv6 } from 'node:net'
import type { NetworkInterfaceInfo } from 'node:os'

/**
 * Which addresses the companion server talks to, and which of its own it
 * offers. Kept free of Electron and of the server so the rules can be tested
 * directly — they are what keeps the API off the internet even on a machine
 * with a public address.
 */

/** `::ffff:192.168.1.5` → `192.168.1.5`; `fe80::1%en0` → `fe80::1`. */
export function normaliseAddress(address: string | undefined | null): string {
  let a = (address ?? '').trim().toLowerCase()
  const zone = a.indexOf('%')
  if (zone !== -1) a = a.slice(0, zone)
  if (a.startsWith('::ffff:') && isIPv4(a.slice(7))) a = a.slice(7)
  return a
}

function v4Octets(a: string): number[] | null {
  if (!isIPv4(a)) return null
  return a.split('.').map(Number)
}

/** The first 16 bits of an IPv6 address; 0 for anything starting `::`. */
function v6FirstHextet(a: string): number {
  if (a.startsWith('::')) return 0
  return parseInt(a.split(':')[0], 16)
}

type AddressClass = 'loopback' | 'private' | 'cgnat' | 'link-local' | 'ula' | 'other'

export function classify(address: string | undefined | null): AddressClass {
  const a = normaliseAddress(address)
  const o = v4Octets(a)
  if (o) {
    if (o[0] === 127) return 'loopback'
    if (o[0] === 10) return 'private'
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return 'private'
    if (o[0] === 192 && o[1] === 168) return 'private'
    if (o[0] === 169 && o[1] === 254) return 'link-local'
    // 100.64.0.0/10: carrier-grade NAT, and the range Tailscale hands out.
    if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return 'cgnat'
    return 'other'
  }
  if (isIPv6(a)) {
    if (a === '::1') return 'loopback'
    const first = v6FirstHextet(a)
    if ((first & 0xffc0) === 0xfe80) return 'link-local'
    // fc00::/7, unique local — Tailscale's IPv6 range is in here too.
    if ((first & 0xfe00) === 0xfc00) return 'ula'
  }
  return 'other'
}

/**
 * True for a peer the companion server may talk to: this machine, the local
 * network (private and link-local ranges) and CGNAT/Tailscale. Anything else
 * — a public address, garbage — is cut off before the TLS handshake.
 */
export function isAllowedPeer(address: string | undefined | null): boolean {
  return classify(address) !== 'other'
}

/**
 * Interfaces a phone is unlikely to reach us through: container bridges,
 * VM host-only adapters, VPN tunnels other than the ones in CGNAT space.
 */
const VIRTUAL = /^(docker|br-|veth|virbr|vmnet|vboxnet|vethernet|utun|tun|tap|zt|ham|wg|lxc|cni|flannel|podman)|virtualbox|vmware|hyper-v|wsl|loopback/i

const RANK: Record<string, number> = { private: 0, cgnat: 2, ula: 3, 'link-local': 4 }

function rankOf(address: string, iface: string): number {
  const cls = classify(address)
  let rank = RANK[cls] ?? 9
  // Home routers hand out 192.168/16; 10/8 and 172.16/12 are as often a VPN or a container.
  if (cls === 'private' && !address.startsWith('192.168.')) rank += 1
  // A tunnel with a CGNAT address is Tailscale (utunN on macOS), which is
  // exactly the tunnel worth offering.
  if (cls !== 'cgnat' && VIRTUAL.test(iface)) rank += 10
  return rank
}

/**
 * The addresses to put in the pairing offer, most likely first: the real
 * network adapter's private address before a container bridge's, IPv4 before
 * IPv6. IPv6 link-local addresses are left out — they need a zone id a phone
 * cannot know — and so is anything the peer filter would refuse anyway.
 */
export function lanHosts(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): string[] {
  const found: { address: string; rank: number; order: number }[] = []
  let order = 0
  for (const [name, infos] of Object.entries(interfaces)) {
    for (const info of infos ?? []) {
      if (info.internal) continue
      const address = normaliseAddress(info.address)
      const cls = classify(address)
      if (cls === 'other' || cls === 'loopback') continue
      if (info.family === 'IPv6' && cls === 'link-local') continue
      found.push({ address, rank: rankOf(address, name), order: order++ })
    }
  }
  found.sort((a, b) => a.rank - b.rank || a.order - b.order)
  return [...new Set(found.map((f) => f.address))]
}
