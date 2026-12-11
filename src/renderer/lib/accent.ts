/**
 * The accent is not one colour but a family, and the picker only ever set the
 * base one — so choosing a different accent recoloured about a tenth of the
 * accent surfaces and left the rest the original violet. The code colours
 * (`--accent-alt`, `-dim`, `-string`) and the glow stayed violet even after the
 * first fix, and a light window needs the whole family turned the other way
 * round: dark text on a pale tint instead of pale text on a dark one.
 *
 * Every derived token keeps the base hue and sets saturation as a ratio of the
 * base (so a desaturated accent stays desaturated — adding saturation to a grey
 * turns it red, because grey carries no hue to be saturated towards) and
 * lightness as an absolute. The values are read off the shipped palette, so the
 * default accent resolves to the hand-picked tokens in tokens.css.
 *
 * Lightness alone does not make text readable: yellow at 46 % is far lighter to
 * the eye than violet at 46 %. Tokens that carry text therefore also have a
 * minimum contrast against the theme's surface, and are pushed away from it
 * until they reach it.
 */
export type ThemeName = 'dark' | 'light'

interface Hsl {
  h: number
  s: number
  l: number
}

interface Derived {
  /** Saturation as a ratio of the base accent's. */
  s: number
  /** Lightness, 0–100. */
  l: number
  /** WCAG contrast this token must reach against the theme's surface. */
  min?: number
}

const DERIVED: Record<ThemeName, Record<string, Derived>> = {
  dark: {
    '--accent-text': { s: 1.789, l: 83, min: 4.5 },
    '--accent-bright': { s: 1.848, l: 90, min: 4.5 },
    // Was 59 % — 3.4:1 as text on a card. 66 % is 4.8:1.
    '--accent-mid': { s: 0.744, l: 66, min: 4.5 },
    '--accent-border': { s: 0.566, l: 45 },
    '--accent-surface': { s: 0.507, l: 20 },
    '--accent-alt': { s: 1.1, l: 71, min: 4.5 },
    '--accent-dim': { s: 0.638, l: 65, min: 4.5 },
    '--accent-string': { s: 0.845, l: 74.5, min: 4.5 }
  },
  light: {
    // Markers and dots: a graphic, so 3:1 is the bar.
    '--accent': { s: 0.981, l: 62, min: 3 },
    '--accent-text': { s: 0.894, l: 46, min: 4.5 },
    '--accent-bright': { s: 0.9, l: 36, min: 7 },
    '--accent-mid': { s: 0.75, l: 52, min: 4.5 },
    '--accent-border': { s: 0.597, l: 72 },
    '--accent-surface': { s: 0.917, l: 94 },
    '--accent-alt': { s: 0.905, l: 48, min: 4.5 },
    '--accent-dim': { s: 0.621, l: 53, min: 4.5 },
    '--accent-string': { s: 0.799, l: 40, min: 4.5 }
  }
}

/** The surface accent text sits on most often: cards in dark, the side panels in light. */
export const ACCENT_REFERENCE: Record<ThemeName, string> = {
  dark: '#232532',
  light: '#eef0f5'
}

export function hexToHsl(hex: string): Hsl | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim())
  if (!m) return null
  const int = parseInt(m[1], 16)
  const r = ((int >> 16) & 255) / 255
  const g = ((int >> 8) & 255) / 255
  const b = (int & 255) / 255

  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  if (max === min) return { h: 0, s: 0, l: l * 100 }

  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  const h =
    max === r ? ((g - b) / d + (g < b ? 6 : 0)) : max === g ? (b - r) / d + 2 : (r - g) / d + 4
  return { h: (h / 6) * 360, s: s * 100, l: l * 100 }
}

export function hslToHex({ h, s, l }: Hsl): string {
  const sat = Math.min(100, Math.max(0, s)) / 100
  const lig = Math.min(100, Math.max(0, l)) / 100
  const k = (n: number): number => (n + h / 30) % 12
  const a = sat * Math.min(lig, 1 - lig)
  const f = (n: number): number => lig - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  const to = (v: number): string =>
    Math.round(v * 255)
      .toString(16)
      .padStart(2, '0')
  return `#${to(f(0))}${to(f(8))}${to(f(4))}`
}

/** WCAG 2 relative luminance of a #rrggbb colour. */
export function luminance(hex: string): number {
  const int = parseInt(hex.replace('#', ''), 16)
  const channel = (v: number): number => {
    const c = v / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel((int >> 16) & 255) + 0.7152 * channel((int >> 8) & 255) + 0.0722 * channel(int & 255)
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

function rgbOf(hex: string): string {
  const int = parseInt(hex.replace('#', ''), 16)
  return `${(int >> 16) & 255}, ${(int >> 8) & 255}, ${int & 255}`
}

/** The base accent plus every token derived from it, for one theme, ready to set on :root. */
export function accentPalette(accent: string, theme: ThemeName = 'dark'): Record<string, string> {
  const base = hexToHsl(accent)
  if (!base) return {}
  const reference = ACCENT_REFERENCE[theme]
  // Away from the background: lighter on dark, darker on light.
  const step = theme === 'dark' ? 1 : -1
  const out: Record<string, string> = { '--accent': accent }
  for (const [token, derived] of Object.entries(DERIVED[theme])) {
    let l = derived.l
    let hex = hslToHex({ h: base.h, s: base.s * derived.s, l })
    while (derived.min && contrast(hex, reference) < derived.min && l > 0 && l < 100) {
      l += step
      hex = hslToHex({ h: base.h, s: base.s * derived.s, l })
    }
    out[token] = hex
  }
  const glow = rgbOf(out['--accent'])
  out['--glow'] = theme === 'dark' ? `0 0 18px rgba(${glow}, 0.22)` : `0 0 14px rgba(${glow}, 0.18)`
  out['--glow-faint'] = `rgba(${glow}, ${theme === 'dark' ? 0.12 : 0.14})`
  return out
}
