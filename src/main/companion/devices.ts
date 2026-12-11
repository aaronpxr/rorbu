import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { CompanionScope, PairedDevice, PairRequest } from '@shared/companion'
import { JsonFile } from '../store/jsonStore'
import { hashesMatch, hashToken, newDeviceToken } from './auth'

/** A paired device as it is stored: the public fields and the hash of its token. */
interface StoredDevice extends PairedDevice {
  tokenHash: string
}

interface DeviceFile {
  version: 1
  devices: StoredDevice[]
}

export const ALL_SCOPES: CompanionScope[] = ['chat', 'agent', 'models']

/** `lastSeenAt` moves on every request; the file only needs to know it roughly. */
const SEEN_WRITE_MS = 60_000

function publicView(d: StoredDevice): PairedDevice {
  const { tokenHash: _tokenHash, ...rest } = d
  return { ...rest, scopes: [...rest.scopes] }
}

/**
 * The paired devices, in `userData/companion/devices.json`. Only a SHA-256 of
 * each token is kept: a copy of the file lets nobody in.
 */
export class DeviceStore {
  private file: JsonFile<DeviceFile>

  constructor(dir: string) {
    this.file = new JsonFile<DeviceFile>(join(dir, 'devices.json'), () => ({ version: 1, devices: [] }))
  }

  private all(): StoredDevice[] {
    const data = this.file.read()
    return Array.isArray(data?.devices) ? data.devices.filter((d) => d && typeof d.tokenHash === 'string') : []
  }

  private save(devices: StoredDevice[]): void {
    this.file.write({ version: 1, devices })
  }

  list(): PairedDevice[] {
    return this.all().map(publicView)
  }

  get(id: string): PairedDevice | null {
    const d = this.all().find((x) => x.id === id)
    return d ? publicView(d) : null
  }

  /** A new device and its token; the token is not kept and cannot be shown again. */
  add(input: { name: string; platform: PairRequest['platform'] }, now: number, scopes = ALL_SCOPES): { device: PairedDevice; token: string } {
    const token = newDeviceToken()
    const device: StoredDevice = {
      id: randomUUID(),
      name: input.name,
      platform: input.platform,
      scopes: [...scopes],
      pairedAt: now,
      lastSeenAt: null,
      lastAddress: null,
      tokenHash: hashToken(token)
    }
    this.save([...this.all(), device])
    return { device: publicView(device), token }
  }

  /**
   * The device a token belongs to. Every stored hash is compared, each in
   * constant time, so how long this takes says nothing about how close a
   * guess came.
   */
  byToken(token: string): PairedDevice | null {
    const hash = hashToken(token)
    let found: StoredDevice | null = null
    for (const d of this.all()) if (hashesMatch(hash, d.tokenHash) && !found) found = d
    return found ? publicView(found) : null
  }

  /** Notes a request; written to disk at most once a minute per device unless the address changed. */
  seen(id: string, address: string, now: number): void {
    const devices = this.all()
    const d = devices.find((x) => x.id === id)
    if (!d) return
    const stale = d.lastSeenAt === null || now - d.lastSeenAt >= SEEN_WRITE_MS || d.lastAddress !== address
    if (!stale) return
    d.lastSeenAt = now
    d.lastAddress = address
    this.save(devices)
  }

  remove(id: string): boolean {
    const devices = this.all()
    const next = devices.filter((d) => d.id !== id)
    if (next.length === devices.length) return false
    this.save(next)
    return true
  }

  flush(): void {
    this.file.writeNow()
  }
}
