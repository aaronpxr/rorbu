import { execFile } from 'node:child_process'
import { platform } from 'node:process'

/**
 * An app launched from Finder or the Dock inherits launchd's environment, not
 * the one a terminal gets — on this machine `launchctl getenv PATH` is unset,
 * so spawned commands see only /usr/bin:/bin:/usr/sbin:/sbin. Homebrew, pyenv,
 * nvm, elan and anything in ~/.local/bin simply vanish, and the agent reports
 * "command not found" for tools the user definitely has.
 *
 * Ask the login shell what PATH should be, once, at startup — and the locale
 * with it: without LANG/LC_* the agent's commands ran in the C locale, and git
 * printed paths with umlauts as octal escapes.
 */

const DEFAULT_MAC_PATH = '/usr/bin:/bin:/usr/sbin:/sbin'

function looksStunted(path: string | undefined): boolean {
  if (!path) return true
  const parts = path.split(':').filter(Boolean)
  return parts.length <= 5 && !parts.some((p) => p.includes('homebrew') || p.includes('/.local/'))
}

/** What is taken from the login shell besides PATH, when the app has none of its own. */
const LOCALE_VARS = ['LANG', 'LC_ALL', 'LC_CTYPE', 'LC_COLLATE', 'LC_MESSAGES', 'LC_NUMERIC', 'LC_TIME', 'LC_MONETARY']
const WANTED = ['PATH', ...LOCALE_VARS]
const MARK = '__RORBU_ENV__'

/** The shell command that prints each wanted variable on a marked line of its own. */
export const SHELL_ENV_COMMAND = WANTED.map((name) => `printf '\\n${MARK}${name}=%s\\n' "$${name}"`).join('; ')

/**
 * The marked lines out of everything the shell printed. A .zshrc that greets
 * with a banner, neofetch or a warning used to end up inside PATH, because all
 * of stdout was taken.
 */
export function parseShellEnv(stdout: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of stdout.split(/\r?\n/)) {
    const at = line.indexOf(MARK)
    if (at === -1) continue
    const rest = line.slice(at + MARK.length)
    const eq = rest.indexOf('=')
    if (eq <= 0) continue
    const name = rest.slice(0, eq)
    const value = rest.slice(eq + 1)
    if (WANTED.includes(name) && value) out[name] = value
  }
  return out
}

function askShell(shell: string): Promise<Record<string, string> | null> {
  return new Promise((resolve) => {
    // -i so .zshrc/.bashrc run too; PATH is set there at least as often as in the profile.
    const child = execFile(
      shell,
      ['-ilc', SHELL_ENV_COMMAND],
      { timeout: 5000, windowsHide: true, env: { ...process.env, TERM: 'dumb' } },
      (err, stdout) => {
        if (err || !stdout) return resolve(null)
        resolve(parseShellEnv(stdout))
      }
    )
    child.on('error', () => resolve(null))
  })
}

function hasLocale(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.LANG || env.LC_ALL || env.LC_CTYPE)
}

/**
 * The locale variables the shell knows and the app does not. Without any, on
 * macOS, a UTF-8 character type at least: that is what keeps git and friends
 * from escaping every non-ASCII byte.
 */
export function localeFrom(shellEnv: Record<string, string>, current: NodeJS.ProcessEnv, os: NodeJS.Platform = platform): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of LOCALE_VARS) {
    if (!current[name] && shellEnv[name]) out[name] = shellEnv[name]
  }
  if (os === 'darwin' && !hasLocale({ ...current, ...out })) out.LC_CTYPE = 'UTF-8'
  return out
}

let applied: string | null = null
let inFlight: Promise<string> | null = null

/**
 * Widens process.env.PATH to what a terminal would see.
 *
 * Safe to call twice, and safe to call from several places at once — the work
 * happens once and every later caller gets the same answer. Startup kicks this
 * off without waiting, so a slow `.zshrc` delays the first spawned command
 * rather than the app window; everything that spawns awaits it first.
 */
export function applyShellPath(): Promise<string> {
  if (applied) return Promise.resolve(applied)
  inFlight ??= resolvePath().finally(() => {
    inFlight = null
  })
  return inFlight
}

async function resolvePath(): Promise<string> {
  if (applied) return applied
  if (platform === 'win32') {
    applied = process.env.PATH ?? ''
    return applied
  }

  const current = process.env.PATH ?? DEFAULT_MAC_PATH
  const stunted = looksStunted(current)
  if (!stunted && hasLocale(process.env)) {
    applied = current
    return current
  }

  const shell = process.env.SHELL || '/bin/zsh'
  const fromShell = await askShell(shell)
  Object.assign(process.env, localeFrom(fromShell ?? {}, process.env))
  if (!stunted || !fromShell?.PATH) {
    applied = current
    return current
  }

  // Union, keeping the shell's ordering first — it is the one the user tuned.
  const seen = new Set<string>()
  const merged = [...fromShell.PATH.split(':'), ...current.split(':')]
    .map((p) => p.trim())
    .filter((p) => p && !seen.has(p) && (seen.add(p), true))
    .join(':')

  process.env.PATH = merged
  applied = merged
  return merged
}
