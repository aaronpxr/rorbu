import { useEffect, useState } from 'react'
import type { ThemeSetting } from '@shared/types'
import type { ThemeName } from './accent'

/** `system` defers to the OS; the main process mirrors the same choice into `nativeTheme`. */
export function resolveTheme(setting: ThemeSetting | undefined, systemDark: boolean): ThemeName {
  if (setting === 'light' || setting === 'dark') return setting
  return systemDark ? 'dark' : 'light'
}

/** The scheme on screen, following the OS live while the setting is "system". */
export function useTheme(setting: ThemeSetting | undefined): ThemeName {
  const [systemDark, setSystemDark] = useState(() => matchMedia('(prefers-color-scheme: dark)').matches)
  useEffect(() => {
    const query = matchMedia('(prefers-color-scheme: dark)')
    const onChange = (): void => setSystemDark(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return resolveTheme(setting, systemDark)
}
