import { execFile } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { platform } from 'node:process'
import { applyShellPath } from '../shellEnv'

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.venv', 'venv', '__pycache__', 'target'])

/** Is there a file with this extension within a few levels of the root? */
function hasExtension(root: string, ext: string, depth = 3): boolean {
  let entries: string[]
  try {
    entries = readdirSync(root)
  } catch {
    return false
  }
  const dirs: string[] = []
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry) || entry.startsWith('.')) continue
    const full = join(root, entry)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) dirs.push(full)
    else if (entry.endsWith(ext)) return true
  }
  return depth > 0 && dirs.some((d) => hasExtension(d, ext, depth - 1))
}

/**
 * The planner reads the project and confidently plans around whatever
 * toolchain the files imply — a lakefile means `lake build`, a Cargo.toml means
 * `cargo test`. If that toolchain is not actually installed, the first step
 * dies on "command not found" and the run is wasted. Check first, and tell the
 * planner what it really has.
 */

interface Probe {
  command: string
  /** Why the project seems to need it. */
  because: string
}

interface ToolStatus extends Probe {
  available: boolean
  version?: string
}

const VERSION_FLAG: Record<string, string[]> = {
  node: ['-v'],
  npm: ['-v'],
  pnpm: ['-v'],
  yarn: ['-v'],
  bun: ['-v'],
  python3: ['--version'],
  cargo: ['--version'],
  go: ['version'],
  git: ['--version'],
  lake: ['--version'],
  lean: ['--version'],
  make: ['--version'],
  gradle: ['--version'],
  mvn: ['--version'],
  ruby: ['--version'],
  dotnet: ['--version'],
  swift: ['--version']
}

/**
 * How to ask a tool for its version.
 *
 * On Windows npm, yarn, pnpm and gradle are `.cmd` shims, and Node refuses to
 * start a `.cmd` without a shell (since the 2024 batch-file fix), so every one
 * of them came back with no version (checkup A18). Through cmd.exe they run;
 * the command and its flags are fixed strings from the tables here, never
 * anything a project or a model wrote.
 */
export function versionInvocation(
  command: string,
  args: string[],
  os: NodeJS.Platform = platform
): { file: string; args: string[]; shell: boolean } {
  return { file: command, args, shell: os === 'win32' }
}

function run(cmd: string, args: string[], timeout = 4000): Promise<string | null> {
  const invocation = versionInvocation(cmd, args)
  return new Promise((resolve) => {
    const child = execFile(invocation.file, invocation.args, { timeout, windowsHide: true, shell: invocation.shell }, (err, stdout, stderr) => {
      if (err) return resolve(null)
      resolve(`${stdout}${stderr}`.trim().split('\n')[0] ?? '')
    })
    child.on('error', () => resolve(null))
  })
}

async function isAvailable(command: string): Promise<boolean> {
  const probe = platform === 'win32' ? 'where' : 'which'
  return new Promise((resolve) => {
    const child = execFile(probe, [command], { timeout: 3000, windowsHide: true }, (err) => resolve(!err))
    child.on('error', () => resolve(false))
  })
}

/** Maps what is in the directory to the commands a plan would reach for. */
function probesFor(root: string): Probe[] {
  const has = (name: string): boolean => existsSync(join(root, name))
  const probes: Probe[] = []

  if (has('lakefile.lean') || has('lakefile.toml') || has('lean-toolchain')) {
    probes.push({ command: 'lake', because: 'the project has a lakefile' })
    probes.push({ command: 'lean', because: 'the project contains Lean sources' })
  }
  if (has('package.json')) {
    probes.push({ command: 'node', because: 'the project has a package.json' })
    if (has('pnpm-lock.yaml')) probes.push({ command: 'pnpm', because: 'there is a pnpm lockfile' })
    else if (has('yarn.lock')) probes.push({ command: 'yarn', because: 'there is a yarn lockfile' })
    else if (has('bun.lockb')) probes.push({ command: 'bun', because: 'there is a bun lockfile' })
    else probes.push({ command: 'npm', because: 'the project has a package.json' })
  }
  const looksPython =
    has('pyproject.toml') || has('requirements.txt') || has('setup.py') || hasExtension(root, '.py')
  if (looksPython) {
    probes.push({ command: 'python3', because: 'the project contains Python' })
    // Plans reach for bare `python` all the time, and on macOS it usually is not there.
    probes.push({ command: 'python', because: 'plans often use `python` rather than `python3`' })
  }
  if (has('Cargo.toml')) probes.push({ command: 'cargo', because: 'the project has a Cargo.toml' })
  if (has('go.mod')) probes.push({ command: 'go', because: 'the project has a go.mod' })
  if (has('Makefile') || has('makefile')) probes.push({ command: 'make', because: 'the project has a Makefile' })
  if (has('Gemfile')) probes.push({ command: 'ruby', because: 'the project has a Gemfile' })
  if (has('pom.xml')) probes.push({ command: 'mvn', because: 'the project has a pom.xml' })
  if (has('build.gradle') || has('build.gradle.kts')) {
    probes.push({ command: 'gradle', because: 'the project has a Gradle build' })
  }
  if (has('Package.swift')) probes.push({ command: 'swift', because: 'the project has a Package.swift' })
  if (has('.git')) probes.push({ command: 'git', because: 'the project is a git repository' })

  return probes
}

export interface Preflight {
  tools: ToolStatus[]
  missing: ToolStatus[]
  /** Ready to drop into the planning prompt. */
  summary: string
}

/**
 * @param ready Settles once PATH is what a terminal would see. `which` is only
 * as good as the PATH it searches, and on a Finder launch the login shell's
 * answer may still be on its way — a tool reported missing then stayed
 * "NOT installed" in every plan for the rest of the session.
 */
export async function preflight(root: string, ready: () => Promise<unknown> = applyShellPath): Promise<Preflight> {
  await ready()
  const probes = probesFor(root)
  const tools = await Promise.all(
    probes.map(async (p): Promise<ToolStatus> => {
      const available = await isAvailable(p.command)
      if (!available) return { ...p, available }
      const version = VERSION_FLAG[p.command]
        ? ((await run(p.command, VERSION_FLAG[p.command])) ?? undefined)
        : undefined
      return { ...p, available, version }
    })
  )

  // Test runners live inside the interpreter, so `which` cannot see them.
  const python = tools.find((t) => t.command === 'python3' && t.available)
  if (python) {
    const pytest = await run('python3', ['-m', 'pytest', '--version'], 6000)
    tools.push({
      command: 'python3 -m pytest',
      because: 'the project contains Python',
      available: pytest !== null,
      version: pytest ?? undefined
    })
  }

  const missing = tools.filter((t) => !t.available)
  const present = tools.filter((t) => t.available)

  const lines: string[] = []
  if (present.length) {
    lines.push('Installed and usable:')
    for (const t of present) lines.push(`- ${t.command}${t.version ? ` (${t.version})` : ''}`)
  }
  if (missing.length) {
    lines.push('')
    lines.push('NOT installed on this machine — do not plan any step that needs these:')
    for (const t of missing) lines.push(`- ${t.command} — ${t.because}, but the command does not exist here`)
    lines.push('')
    lines.push(
      'If the task cannot be done without a missing tool, say so in a step rather than planning a command that will fail.'
    )
  }

  return { tools, missing, summary: lines.join('\n') }
}
