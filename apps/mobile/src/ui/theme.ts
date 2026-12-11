import { useColorScheme } from 'react-native'
import { useSettings } from '../state/settings'

/**
 * Colour and size tokens. Light/dark follow the system unless the user picks
 * one in Settings. Sizes are in points and scale with Dynamic Type / font
 * scale through `Text` itself; nothing here fixes a text height.
 */

export interface Palette {
  bg: string
  surface: string
  surfaceAlt: string
  border: string
  text: string
  textMuted: string
  accent: string
  accentText: string
  danger: string
  warning: string
  success: string
  codeBg: string
  userBubble: string
}

const light: Palette = {
  bg: '#f7f7f8',
  surface: '#ffffff',
  surfaceAlt: '#eef0f3',
  border: '#d9dce1',
  text: '#16181d',
  textMuted: '#5c6370',
  accent: '#3456d6',
  accentText: '#ffffff',
  danger: '#c62828',
  warning: '#9a6200',
  success: '#2e7d32',
  codeBg: '#eef0f3',
  userBubble: '#e3e9ff'
}

const dark: Palette = {
  bg: '#0f1115',
  surface: '#171a20',
  surfaceAlt: '#20242c',
  border: '#2c313b',
  text: '#eceef2',
  textMuted: '#9aa3b2',
  accent: '#7d97ff',
  accentText: '#0f1115',
  danger: '#ff6b6b',
  warning: '#f2b84b',
  success: '#6fcf7a',
  codeBg: '#20242c',
  userBubble: '#24305a'
}

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24 }
/** Apple HIG and Material both ask for ≥ 44 pt / 48 dp touch targets. */
export const HIT = 48
/** iOS zooms into inputs with text under 16 px; never go below. */
export const INPUT_FONT = 17
export const radius = { sm: 6, md: 10, lg: 16 }

export function useTheme(): { c: Palette; dark: boolean } {
  const system = useColorScheme()
  const pref = useSettings((s) => s.theme)
  const isDark = pref === 'system' ? system === 'dark' : pref === 'dark'
  return { c: isDark ? dark : light, dark: isDark }
}
