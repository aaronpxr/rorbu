import { test } from 'node:test'
import assert from 'node:assert/strict'
import de from './locales/de.json'
import en from './locales/en.json'
import nativeDe from './native/de.json'
import nativeEn from './native/en.json'

function keys(value: unknown, prefix = ''): string[] {
  if (value === null || typeof value !== 'object') return [prefix]
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => keys(v, prefix ? `${prefix}.${k}` : k))
}

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1]).sort()
}

test('German and English have the same keys', () => {
  assert.deepEqual(keys(de).sort(), keys(en).sort())
  assert.deepEqual(Object.keys(nativeDe).sort(), Object.keys(nativeEn).sort())
})

test('every translation uses the same placeholders as the English text', () => {
  const lookup = (obj: unknown, path: string) => path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], obj)
  for (const key of keys(en)) {
    assert.deepEqual(placeholders(String(lookup(de, key))), placeholders(String(lookup(en, key))), key)
  }
})
