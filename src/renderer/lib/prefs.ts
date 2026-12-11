import { useEffect, useState } from 'react'

/**
 * Small per-window conveniences — how wide a panel is, whether it is folded —
 * kept in localStorage. Not settings: losing them costs one drag, so a private
 * window or blocked storage (where every access can throw) just starts from the
 * default.
 */
export function readPref<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw === null ? fallback : (JSON.parse(raw) as T)
  } catch {
    return fallback
  }
}

export function writePref(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Nothing to do: the value simply does not survive a reload.
  }
}

export function usePref<T>(key: string, fallback: T): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(() => readPref(key, fallback))
  useEffect(() => writePref(key, value), [key, value])
  return [value, setValue]
}
