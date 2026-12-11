import { create } from 'zustand'
import type { ModelListResponse } from '@shared/companion'
import { emptyData, type CompanionData } from '../companion/reducer'
import type { StoredDesktop } from '../companion/storage'

/**
 * What the screens read about the desktop. Written only by `session.ts`, so
 * there is one place that decides how the link and the data change.
 */

export type LinkState =
  /** Not paired. */
  | 'none'
  /** Looking for the desktop on its stored addresses (or by mDNS). */
  | 'searching'
  | 'open'
  /** Lost it; trying again by itself. */
  | 'reconnecting'
  /** No address answers; waiting for the network or the desktop to come back. */
  | 'offline'
  /** The desktop revoked this phone. Needs pairing again. */
  | 'unauthorized'
  /** Someone answered on the desktop's address with another certificate. */
  | 'pin_mismatch'

export interface CompanionStore {
  /** Storage has been read (until then the app does not know whether it is paired). */
  ready: boolean
  desktop: StoredDesktop | null
  host: string | null
  link: LinkState
  data: CompanionData
  models: ModelListResponse | null
}

export const useCompanion = create<CompanionStore>(() => ({
  ready: false,
  desktop: null,
  host: null,
  link: 'none',
  data: emptyData,
  models: null
}))

export function updateData(change: (data: CompanionData) => CompanionData): void {
  useCompanion.setState((s) => ({ data: change(s.data) }))
}
