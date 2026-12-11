import { AppState, Platform } from 'react-native'
import * as Device from 'expo-device'
import type { CompanionEvent, PairingOffer } from '@shared/companion'
import { useCompanion, updateData } from '../state/companion'
import { EventBus } from './bus'
import { CompanionClient, isApiError, originFor, type Endpoint } from './client'
import { mergeDiscovered } from './discovery'
import { EventStream, type StreamStatus } from './events'
import { pairWithOffer } from './pairing'
import { pinnedTransport } from './pinnedTransport'
import { reachDesktop } from './reach'
import { applyEvent, emptyData, setOpenChat, sortChats } from './reducer'
import { forgetDesktop, loadDesktop, saveDesktop, type StoredDesktop } from './storage'
import { scanForDesktops } from './zeroconf'

/**
 * The phone's side of the companion link: finds the desktop, keeps the event
 * stream open, feeds the store, and re-syncs after a `reset`. Screens call
 * into it; nothing else talks to the network.
 */

export const bus = new EventBus()

const transport = pinnedTransport
let stream: EventStream | null = null
let retryTimer: ReturnType<typeof setTimeout> | null = null
let connecting: Promise<void> | null = null

function desktop(): StoredDesktop | null {
  return useCompanion.getState().desktop
}

function endpoint(): Endpoint {
  const d = desktop()
  const host = useCompanion.getState().host ?? d?.lastHost ?? d?.hosts[0]
  if (!d || !host) throw new Error('Not paired')
  return { origin: originFor(host, d.port), fingerprint: d.fingerprint, token: d.token }
}

export const client = new CompanionClient(transport, endpoint)

export function deviceName(): string {
  return Device.deviceName ?? Device.modelName ?? (Platform.OS === 'ios' ? 'iPhone' : 'Android')
}

/** Reads the stored pairing and connects if there is one. Call once at startup. */
export async function initSession(): Promise<void> {
  const stored = await loadDesktop()
  useCompanion.setState({ ready: true, desktop: stored, link: stored ? 'searching' : 'none' })
  if (stored) void connect()
  AppState.addEventListener('change', (state) => {
    // Coming back to the front is the moment the user looks; do not make them
    // wait out a backoff that started while the phone was in a pocket.
    // On iOS the socket of a suspended app is usually dead while the stream
    // still looks open (nothing fails until the idle timeout); reconnecting
    // costs one request and resumes by Last-Event-ID without losing events.
    if (state === 'active' && desktop()) {
      if (stream && useCompanion.getState().link !== 'offline') stream.reconnectNow()
      else void connect()
    }
  })
}

export async function pair(offer: PairingOffer): Promise<void> {
  const { host, response } = await pairWithOffer(transport, offer, {
    deviceName: deviceName(),
    platform: Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'other'
  })
  const stored: StoredDesktop = {
    deviceId: response.deviceId,
    token: response.token,
    fingerprint: offer.fp,
    name: response.desktop.name || offer.name,
    hosts: [host, ...offer.hosts.filter((h) => h !== host)],
    port: offer.port,
    scopes: response.scopes,
    pairedAt: Date.now(),
    lastHost: host
  }
  await saveDesktop(stored)
  stopStream()
  useCompanion.setState({ desktop: stored, host, link: 'searching', data: emptyData, models: null })
  await connect()
}

/**
 * Unpairs: asks the desktop to revoke this phone's token (`DELETE /pair`),
 * then forgets the desktop here whatever the answer. A desktop that cannot be
 * reached keeps listing the phone until it is removed there; the result says
 * whether that is needed.
 */
export async function unpair(): Promise<{ revoked: boolean }> {
  stopStream()
  let revoked = false
  try {
    if (desktop()) {
      await client.unpair()
      revoked = true
    }
  } catch (e) {
    // Already removed on the desktop counts as done.
    revoked = isApiError(e, 'unauthorized')
  }
  await forgetDesktop()
  useCompanion.setState({ desktop: null, host: null, link: 'none', data: emptyData, models: null })
  return { revoked }
}

function stopStream(): void {
  if (retryTimer) clearTimeout(retryTimer)
  retryTimer = null
  stream?.stop()
  stream = null
}

export function connect(): Promise<void> {
  connecting ??= doConnect().finally(() => {
    connecting = null
  })
  return connecting
}

async function doConnect(): Promise<void> {
  const d = desktop()
  if (!d) return
  if (retryTimer) clearTimeout(retryTimer)
  retryTimer = null
  useCompanion.setState({ link: 'searching' })

  let result = await reachDesktop(transport, d, d.lastHost)
  if (!result.ok && result.reason === 'unreachable') {
    // The stored addresses are dead; maybe the desktop moved. Ask the network.
    const moved = await discover(d)
    if (moved) result = await reachDesktop(transport, moved, moved.hosts[0])
  }
  if (!result.ok) {
    if (result.reason === 'unauthorized') return void useCompanion.setState({ link: 'unauthorized' })
    if (result.reason === 'pin_mismatch') return void useCompanion.setState({ link: 'pin_mismatch' })
    useCompanion.setState({ link: 'offline' })
    retryTimer = setTimeout(() => void connect(), 20_000)
    return
  }

  const current = desktop()
  if (current && current.lastHost !== result.host) {
    const updated = { ...current, lastHost: result.host }
    await saveDesktop(updated)
    useCompanion.setState({ desktop: updated })
  }
  useCompanion.setState({ host: result.host })
  const info = result.info
  updateData((data) => ({ ...data, desktop: info, engine: info.engine }))

  if (!stream) {
    stream = new EventStream({ transport, endpoint, onEvent, onReset: () => void resync(), onStatus })
    stream.start()
  } else if (stream.state.state !== 'open' && stream.state.state !== 'connecting') {
    // Same stream object, so its resume position survives a change of address.
    stream.reconnectNow()
  }
  await resync()
}

/** Runs one mDNS scan; saves and returns the desktop if it turned up at a new address. */
function discover(d: StoredDesktop): Promise<StoredDesktop | null> {
  return new Promise((resolve) => {
    let settled = false
    const stop = scanForDesktops((service) => {
      if (settled) return
      const merged = mergeDiscovered(service, d)
      if (!merged) return
      settled = true
      stop()
      const updated: StoredDesktop = { ...d, hosts: merged.hosts, port: merged.port }
      void saveDesktop(updated).then(() => {
        useCompanion.setState({ desktop: updated })
        resolve(updated)
      })
    }, 6000)
    setTimeout(() => {
      if (!settled) {
        settled = true
        resolve(null)
      }
    }, 6500)
  })
}

function onEvent(event: CompanionEvent): void {
  updateData((data) => applyEvent(data, event))
  bus.emit(event)
}

function onStatus(status: StreamStatus): void {
  switch (status.state) {
    case 'open':
      useCompanion.setState({ link: 'open' })
      break
    case 'waiting':
      useCompanion.setState({ link: 'reconnecting' })
      // Several failures in a row: the address may have changed under us.
      if (status.attempt === 3) void connect()
      break
    case 'stopped':
      if (status.reason === 'unauthorized') useCompanion.setState({ link: 'unauthorized' })
      if (status.reason === 'pin_mismatch') useCompanion.setState({ link: 'pin_mismatch' })
      break
  }
}

/** Reloads everything the event stream would otherwise have told us. */
export async function resync(): Promise<void> {
  const scopes = desktop()?.scopes ?? []
  try {
    const tasks: Promise<unknown>[] = []
    if (scopes.includes('chat')) {
      tasks.push(
        client.listChats().then(({ chats }) => updateData((data) => ({ ...data, chats: sortChats(chats), stale: false }))),
        ...Object.keys(useCompanion.getState().data.open).map((id) => openChat(id))
      )
    }
    if (scopes.includes('agent')) tasks.push(client.agent().then((agent) => updateData((data) => ({ ...data, agent }))))
    if (scopes.includes('models')) tasks.push(refreshModels())
    await Promise.all(tasks)
  } catch (e) {
    console.warn('companion resync failed', e)
  }
}

export async function openChat(id: string): Promise<void> {
  const chat = await client.getChat(id)
  updateData((data) => setOpenChat(data, chat))
}

export async function refreshModels(): Promise<void> {
  const models = await client.listModels()
  useCompanion.setState({ models })
}
