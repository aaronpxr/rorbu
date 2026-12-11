import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import { getLocales } from 'expo-localization'
import de from './locales/de.json'
import en from './locales/en.json'
import type { LanguagePref } from '../state/settings'

/**
 * German and English, following the system language unless the user picks
 * one. Numbers and dates go through `Intl` with the same locale (see
 * `formatBytes` and the date in Settings), not through translations.
 */

export const SUPPORTED = ['de', 'en'] as const
export type Language = (typeof SUPPORTED)[number]

export function systemLanguage(): Language {
  for (const locale of getLocales()) {
    const code = locale.languageCode?.toLowerCase()
    if (code === 'de' || code === 'en') return code
  }
  return 'en'
}

export function resolveLanguage(pref: LanguagePref): Language {
  return pref === 'system' ? systemLanguage() : pref
}

void i18n.use(initReactI18next).init({
  resources: { de: { translation: de }, en: { translation: en } },
  lng: systemLanguage(),
  fallbackLng: 'en',
  interpolation: { escapeValue: false },
  returnNull: false
})

export function applyLanguage(pref: LanguagePref): void {
  const lang = resolveLanguage(pref)
  if (i18n.language !== lang) void i18n.changeLanguage(lang)
}

export default i18n
