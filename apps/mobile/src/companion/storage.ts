import * as SecureStore from 'expo-secure-store'
import type { CompanionScope } from '@shared/companion'

/**
 * The paired desktop, in the Keychain / Android Keystore. The token is a
 * bearer credential for the desktop's chats and its code agent, so it never
 * goes to AsyncStorage or a plain file.
 *
 * `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`: readable in the background (the event
 * stream reconnects while the phone is locked), never in a backup or on a new
 * phone — a restored backup has to pair again, which is the point.
 */

export interface StoredDesktop {
  deviceId: string
  token: string
  fingerprint: string
  name: string
  hosts: string[]
  port: number
  scopes: CompanionScope[]
  pairedAt: number
  /** The address that answered last time; tried first. */
  lastHost: string | null
}

const KEY = 'rorbu.desktop.v1'
const OPTIONS: SecureStore.SecureStoreOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY }

export async function loadDesktop(): Promise<StoredDesktop | null> {
  const raw = await SecureStore.getItemAsync(KEY, OPTIONS)
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as StoredDesktop
    return typeof value.token === 'string' && typeof value.fingerprint === 'string' ? value : null
  } catch {
    return null
  }
}

export async function saveDesktop(desktop: StoredDesktop): Promise<void> {
  await SecureStore.setItemAsync(KEY, JSON.stringify(desktop), OPTIONS)
}

export async function forgetDesktop(): Promise<void> {
  await SecureStore.deleteItemAsync(KEY, OPTIONS)
}
