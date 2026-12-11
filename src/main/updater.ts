import { app, dialog, shell } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { settings } from './store/settings'
import { isPortable, updateRoute } from './updatePolicy'

/**
 * Update checks.
 *
 * A `.dmg` or an NSIS installer has no way of hearing about a new version on
 * its own, so an install stays on whatever version it was given until someone
 * thinks to look. That matters more than usual here: the runtime installer
 * depends on how llama.cpp names its release assets, and upstream renames them
 * from time to time — the difference between a fix and a permanently broken
 * Install button on someone else's machine.
 *
 * The feed comes from `publish` in electron-builder.yml, which electron-updater
 * bakes into the build as `app-update.yml`. Without one there is nothing to
 * check, and this says so plainly rather than failing in the background: see
 * "Publishing updates" in the README for the two lines that switch it on.
 */

/** True when the build actually carries an update feed. */
function hasFeed(): boolean {
  if (!app.isPackaged) return false
  // electron-builder writes this next to the app resources at package time.
  for (const candidate of [
    join(process.resourcesPath ?? '', 'app-update.yml'),
    join(import.meta.dirname, '..', 'app-update.yml')
  ]) {
    if (candidate && existsSync(candidate)) return true
  }
  return false
}

/** The releases page to send someone to when there is no feed to check. */
function releasesUrl(): string | null {
  try {
    const pkg = JSON.parse(readFileSync(join(app.getAppPath(), 'package.json'), 'utf8')) as {
      repository?: string | { url?: string }
    }
    const raw = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url
    if (!raw) return null
    const cleaned = raw.replace(/^git\+/, '').replace(/\.git$/, '')
    return /^https:\/\/github\.com\//.test(cleaned) ? `${cleaned}/releases` : null
  } catch {
    return null
  }
}

let checking = false

/**
 * @param interactive true when a person asked, which is the only case that
 * deserves a dialog saying "you are up to date".
 */
export async function checkForUpdates(interactive = false): Promise<void> {
  if (checking) return
  const route = updateRoute({
    interactive,
    hasFeed: hasFeed(),
    portable: isPortable(),
    offline: settings.get().privacy.offlineMode
  })
  if (route === 'skip') return
  if (route === 'releases-page') {
    const url = releasesUrl()
    const detail = isPortable()
      ? 'The portable version does not update itself. Download the new version from the releases page and replace this file.'
      : 'This build was packaged without an update feed. See “Publishing updates” in the README.'
    const result = await dialog.showMessageBox({
      type: 'info',
      message: 'Rorbu can’t update itself',
      detail: url ? `${detail}\n\n${url}` : detail,
      buttons: url ? ['Open releases', 'Close'] : ['Close'],
      defaultId: 0,
      cancelId: url ? 1 : 0
    })
    if (url && result.response === 0) void shell.openExternal(url)
    return
  }

  checking = true
  try {
    // Imported lazily: a development run never reaches this, and the module
    // reads the feed config at import time.
    const { autoUpdater } = await import('electron-updater')
    autoUpdater.autoDownload = false
    autoUpdater.autoInstallOnAppQuit = true

    const result = await autoUpdater.checkForUpdates()
    const version = result?.updateInfo?.version
    // electron-updater's own verdict, which compares versions properly. A
    // string comparison offered any build that was not exactly the feed's
    // version — a newer test build included — the feed's older one.
    if (!result?.isUpdateAvailable || !version) {
      if (interactive) {
        await dialog.showMessageBox({
          type: 'info',
          message: 'Rorbu is up to date',
          detail: `Version ${app.getVersion()}.`,
          buttons: ['Close']
        })
      }
      return
    }

    // Nothing downloads without being asked: a model workstation is not the
    // place to start a background transfer nobody sanctioned.
    const choice = await dialog.showMessageBox({
      type: 'info',
      message: `Rorbu ${version} is available`,
      detail: `You have ${app.getVersion()}. Download it now?`,
      buttons: ['Download', 'Later'],
      defaultId: 0,
      cancelId: 1
    })
    if (choice.response !== 0) return

    await autoUpdater.downloadUpdate()
    const install = await dialog.showMessageBox({
      type: 'info',
      message: `Rorbu ${version} is ready`,
      detail: 'Rorbu has to restart to finish. Running downloads and runs will be stopped.',
      buttons: ['Restart now', 'When I quit'],
      defaultId: 1,
      cancelId: 1
    })
    if (install.response === 0) autoUpdater.quitAndInstall()
  } catch (err) {
    console.error('[updater]', (err as Error).message)
    if (interactive) {
      await dialog.showMessageBox({
        type: 'warning',
        message: 'Checking for updates failed',
        detail: (err as Error).message,
        buttons: ['Close']
      })
    }
  } finally {
    checking = false
  }
}
