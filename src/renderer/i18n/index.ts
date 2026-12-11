import i18n from 'i18next'
import { initReactI18next, useTranslation } from 'react-i18next'
import { useMemo } from 'react'
import type { CatalogBlurb, LanguageSetting } from '@shared/types'
import { resources, NAMESPACES } from './resources'
import { resolveLanguage, type Language } from './language'
import * as f from './format'

/**
 * One language at a time, for the whole renderer.
 *
 * The interface had grown up half English and half German — sometimes both in
 * one dialog — with plurals glued together by hand (`message${n === 1 ? '' :
 * 's'}`), which no German sentence survives. Every string now lives in
 * `locales/{en,de}`, plurals go through i18next's `_one`/`_other`, and numbers
 * and dates through `Intl`.
 *
 * The resources are bundled, not fetched: they are small, and a window that
 * paints in English for a frame before switching to German is worse than the
 * few kilobytes.
 */
void i18n.use(initReactI18next).init({
  resources,
  lng: resolveLanguage('system', navigator.languages),
  fallbackLng: 'en',
  supportedLngs: ['en', 'de'],
  ns: NAMESPACES,
  defaultNS: 'common',
  initAsync: false,
  // React escapes on its own; escaping here as well printed `&amp;` in labels.
  interpolation: { escapeValue: false },
  returnNull: false
})
document.documentElement.lang = i18n.language

/**
 * The locale `Intl` formats with: the OS's own regional variant of the chosen
 * language when it has one (en-GB writes 28/10/2026, en-US 10/28/2026), the
 * bare language otherwise.
 */
export function intlLocale(language: string, preferred: readonly string[] = navigator.languages): string {
  return preferred.find((tag) => tag.toLowerCase().split(/[-_]/)[0] === language) ?? language
}

/** Applies the setting: the strings, `<html lang>` and the formats all follow. */
export function applyLanguage(setting: LanguageSetting | undefined): Language {
  const language = resolveLanguage(setting, navigator.languages)
  if (i18n.language !== language) void i18n.changeLanguage(language)
  // Screen readers pick their voice from this, and hyphenation and spell
  // checking follow it too; a German page announced as English is read out in
  // an English accent, word by word.
  document.documentElement.lang = language
  return language
}

export type Formatters = ReturnType<typeof bindFormat>

/** The formatters, bound to one locale so call sites stay as short as before. */
export function bindFormat(locale: string) {
  return {
    locale,
    decimal: (n: number, digits = 0) => f.decimal(n, locale, digits),
    count: (n: number) => f.count(n, locale),
    bytes: (n: number, digits?: number) => f.bytes(n, locale, digits),
    gb: (n: number, digits?: number) => f.gb(n, locale, digits),
    compact: (n: number) => f.compactNumber(n, locale),
    tokens: (n: number) => f.tokens(n, locale),
    duration: (ms: number) => f.duration(ms, locale),
    relative: (ts: number) => f.relativeTime(ts, locale),
    clock: (ts: number) => f.clockTime(ts, locale),
    eta: (seconds: number): string => {
      const parts = f.etaParts(seconds)
      if (!parts) return '—'
      if (parts.h) return i18n.t('common:eta.hours', { h: parts.h, m: parts.m })
      if (parts.m) return i18n.t('common:eta.minutes', { m: parts.m, s: parts.s })
      return i18n.t('common:eta.seconds', { s: parts.s })
    }
  }
}

/** Formatters for the language on screen, for code outside React (the store, toasts). */
export function fmt(): Formatters {
  return bindFormat(intlLocale(i18n.language))
}

/** Formatters that re-render with the language. */
export function useFormat(): Formatters {
  const { i18n: instance } = useTranslation()
  const language = instance.language
  return useMemo(() => bindFormat(intlLocale(language)), [language])
}

export { i18n }
export const t = i18n.t.bind(i18n)

/**
 * A catalogue model's one-line description in the language on screen. The
 * main process sends a key and the numbers (`CatalogBlurb`); it used to send
 * English text with the download count formatted in its own locale.
 */
export function useBlurb(): (blurb: CatalogBlurb) => string {
  const { t } = useTranslation('models')
  const format = useFormat()
  return (blurb) => {
    if (blurb.key === 'gguf') {
      return blurb.downloads
        ? t('blurb.ggufDownloads', { params: blurb.params, downloads: format.count(blurb.downloads) })
        : t('blurb.gguf', { params: blurb.params })
    }
    // Read as an object: curated ids have dots in them ("qwen3-1.7b"), which
    // i18next would take for nesting in a key.
    const curated = t('blurb.curated', { returnObjects: true }) as Record<string, string>
    return curated[blurb.id] ?? ''
  }
}
