import Zeroconf from 'react-native-zeroconf'
import { COMPANION_SERVICE_TYPE } from '@shared/companion'
import type { DiscoveredService } from './discovery'

/**
 * A short mDNS scan for `_rorbu._tcp`. Short on purpose: discovery only runs
 * when the stored addresses stopped answering, and a scan left running keeps
 * the Wi-Fi radio out of power save.
 *
 * Errors (Local Network permission denied, multicast blocked on a guest Wi-Fi)
 * are swallowed: discovery is a convenience on top of the stored addresses,
 * never the only way to connect.
 */
export function scanForDesktops(onService: (service: DiscoveredService) => void, durationMs = 8000): () => void {
  let zeroconf: Zeroconf | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  const stop = () => {
    if (timer) clearTimeout(timer)
    timer = null
    if (!zeroconf) return
    try {
      zeroconf.stop()
      zeroconf.removeDeviceListeners()
    } catch {
      // already stopped
    }
    zeroconf = null
  }
  try {
    zeroconf = new Zeroconf()
    zeroconf.on('resolved', (s) => onService({ name: s.name, port: s.port, ipv4: s.ipv4 ?? [], ipv6: s.ipv6 ?? [], txt: s.txt ?? {} }))
    zeroconf.on('error', () => undefined)
    zeroconf.scan({ type: COMPANION_SERVICE_TYPE, protocol: 'tcp', domain: 'local.' })
    timer = setTimeout(stop, durationMs)
  } catch {
    stop()
  }
  return stop
}
