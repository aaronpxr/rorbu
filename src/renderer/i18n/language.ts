import type { LanguageSetting } from '@shared/types'

/** The languages the interface is written in. Everything else falls back to the first. */
export const LANGUAGES = ['en', 'de'] as const
export type Language = (typeof LANGUAGES)[number]

/**
 * Which language to show.
 *
 * `system` walks the OS preference list in order and takes the first language
 * the app has — someone with `fr-CH, de-CH, en` gets German, not the English
 * fallback, because German is the first one on their list that exists here.
 */
export function resolveLanguage(setting: LanguageSetting | undefined, preferred: readonly string[]): Language {
  if (setting === 'en' || setting === 'de') return setting
  for (const tag of preferred) {
    const base = tag.toLowerCase().split(/[-_]/)[0]
    const hit = LANGUAGES.find((l) => l === base)
    if (hit) return hit
  }
  return 'en'
}

/** Each language named in itself, so the switcher is readable whatever is on screen. */
export const LANGUAGE_NAMES: Record<Language, string> = {
  en: 'English',
  de: 'Deutsch'
}
