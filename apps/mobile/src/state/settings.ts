import { File, Paths } from 'expo-file-system'
import { create } from 'zustand'

/** Preferences that are not secret, in a small JSON file. */

export type LanguagePref = 'system' | 'de' | 'en'
export type ThemePref = 'system' | 'light' | 'dark'

export interface Settings {
  language: LanguagePref
  theme: ThemePref
  /** The on-device model last loaded, so it can be loaded again on start. */
  localModelId: string | null
}

const DEFAULTS: Settings = { language: 'system', theme: 'system', localModelId: null }

export const useSettings = create<Settings>(() => DEFAULTS)

function file(): File {
  return new File(Paths.document, 'settings.json')
}

export function loadSettings(): Settings {
  try {
    const f = file()
    if (!f.exists) return DEFAULTS
    const parsed = JSON.parse(f.textSync()) as Partial<Settings>
    const merged = { ...DEFAULTS, ...parsed }
    useSettings.setState(merged)
    return merged
  } catch {
    return DEFAULTS
  }
}

export function setSetting<K extends keyof Settings>(key: K, value: Settings[K]): void {
  useSettings.setState({ [key]: value } as Pick<Settings, K>)
  file()
    .write(JSON.stringify(useSettings.getState()))
    .catch((e: unknown) => console.warn('settings not saved', e))
}
