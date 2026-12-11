/**
 * What an update check may do, as a pure function of the situation — kept apart
 * from `updater.ts`, which needs Electron's dialogs, so it can be tested.
 *
 * - Offline mode promises no network. The quiet check at startup went out
 *   anyway; now only a person asking explicitly gets one.
 * - The Windows portable build carries the same update feed as the installer,
 *   and electron-updater would download the NSIS installer for it — leaving a
 *   second, installed copy beside the portable one. A portable build only ever
 *   points at the releases page.
 */
export type UpdateRoute = 'skip' | 'releases-page' | 'check'

export interface UpdateSituation {
  /** A person asked, rather than the timer at startup. */
  interactive: boolean
  /** The build carries an update feed (`app-update.yml`). */
  hasFeed: boolean
  /** Running as the Windows portable executable. */
  portable: boolean
  offline: boolean
}

export function updateRoute(s: UpdateSituation): UpdateRoute {
  if (!s.interactive && s.offline) return 'skip'
  if (!s.hasFeed || s.portable) return s.interactive ? 'releases-page' : 'skip'
  return 'check'
}

/** electron-builder's portable launcher sets this to the path of the .exe. */
export function isPortable(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.PORTABLE_EXECUTABLE_FILE)
}
