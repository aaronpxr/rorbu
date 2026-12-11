import { BrowserWindow, nativeTheme, type BrowserWindowConstructorOptions } from 'electron'
import { platform } from 'node:process'
import { settings } from './store/settings'

/**
 * Theme and window chrome, owned by the main process.
 *
 * The theme used to be pinned with `nativeTheme.themeSource = 'dark'`, so a
 * light desktop got a dark window and nothing could change it. Now the
 * Appearance setting drives `themeSource`, which is also what Chromium reports
 * to the page as `prefers-color-scheme` and what the native parts (menus,
 * scrollbars, the <select> popup) are drawn in.
 *
 * On Windows and Linux the window buttons were drawn by the page: 22 px targets
 * instead of the 46×32 the system uses, no Snap Layouts on hover over Maximise,
 * and a different look from every other window. The Window Controls Overlay
 * puts the system's own buttons over the page's title bar instead; the page
 * keeps the space free (`env(titlebar-area-width)`).
 */

/**
 * The title bar's colours, so the system buttons sit on the same background as
 * the page's title bar. These are `--panel` and `--muted` from tokens.css; the
 * self-test keeps the two in step.
 */
export const WINDOW_COLORS = {
  dark: { background: '#161826', titlebar: '#1b1d2b', symbols: '#9397ab' },
  light: { background: '#f7f7fa', titlebar: '#eef0f5', symbols: '#4c5165' }
} as const

/** `--titlebar-h` in tokens.css, less its 1 px bottom border. */
const TITLEBAR_HEIGHT = 37

function scheme(): (typeof WINDOW_COLORS)['dark' | 'light'] {
  return nativeTheme.shouldUseDarkColors ? WINDOW_COLORS.dark : WINDOW_COLORS.light
}

/** The overlay is sized in window pixels, the page's title bar in zoomed CSS pixels. */
function overlayHeight(): number {
  const scale = settings.get().appearance.uiScale
  return Math.round(TITLEBAR_HEIGHT * Math.min(2, Math.max(0.6, scale || 1)))
}

/** The options a new window needs for its frame, title bar and first paint. */
export function windowChrome(): Partial<BrowserWindowConstructorOptions> {
  nativeTheme.themeSource = settings.get().appearance.theme
  const colors = scheme()
  if (platform === 'darwin') {
    // macOS keeps its native traffic lights inset into the page.
    return {
      frame: false,
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 14, y: 11 },
      backgroundColor: colors.background
    }
  }
  return {
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: colors.titlebar, symbolColor: colors.symbols, height: overlayHeight() },
    backgroundColor: colors.background
  }
}

/** Follows the setting and the OS: theme source, overlay colours and height. */
export function applyAppearance(): void {
  const wanted = settings.get().appearance.theme
  if (nativeTheme.themeSource !== wanted) nativeTheme.themeSource = wanted
  const colors = scheme()
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue
    win.setBackgroundColor(colors.background)
    if (platform === 'darwin') continue
    try {
      win.setTitleBarOverlay({ color: colors.titlebar, symbolColor: colors.symbols, height: overlayHeight() })
    } catch {
      // A window without an overlay (none today) has nothing to recolour.
    }
  }
}

let watching = false

export function watchAppearance(): void {
  if (watching) return
  watching = true
  nativeTheme.themeSource = settings.get().appearance.theme
  // `updated` fires both for our own themeSource change and when the OS flips
  // between light and dark while the setting is "system".
  nativeTheme.on('updated', applyAppearance)
  settings.on('changed', applyAppearance)
}
