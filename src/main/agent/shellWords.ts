/**
 * Splits a command line into the simple commands a shell would run, with their
 * words unquoted the way the shell unquotes them.
 *
 * The command guard used to run regular expressions over the raw text, and
 * every rule had a way around it and a way to misfire: `rm -R ~` and `r\m -rf ~`
 * got past the delete rule, while `grep -n halt src/engine.ts` and
 * `grep -rn sudoers` were blocked as machine-wreckers. Rules over words — the
 * program, then its arguments — are both harder to slip past and quieter.
 *
 * This is not a shell. Anything it cannot see through — command substitution,
 * process substitution, an unclosed quote — marks the result `opaque`, and the
 * guard treats an opaque command as one it cannot vouch for.
 */

export type Dialect = 'posix' | 'cmd'

export interface Redirect {
  op: string
  target: string
}

export interface SimpleCommand {
  argv: string[]
  redirects: Redirect[]
  /** The operator joining this command to the next one: `;`, `&&`, `||`, `|`, `&`, or '' for the last. */
  next: string
}

export interface ParsedCommand {
  commands: SimpleCommand[]
  /** Something the words alone do not show: `$(…)`, backticks, `<(…)`, an unclosed quote. */
  opaque: boolean
}

export function parseShell(input: string, dialect: Dialect = 'posix'): ParsedCommand {
  return dialect === 'cmd' ? parseCmd(input) : parsePosix(input)
}

function parsePosix(input: string): ParsedCommand {
  const commands: SimpleCommand[] = []
  let opaque = false
  let argv: string[] = []
  let redirects: Redirect[] = []
  let word = ''
  let inWord = false
  let pendingRedirect: string | null = null

  const endWord = (): void => {
    if (!inWord) return
    if (pendingRedirect !== null) {
      redirects.push({ op: pendingRedirect, target: word })
      pendingRedirect = null
    } else {
      argv.push(word)
    }
    word = ''
    inWord = false
  }
  const endCommand = (next: string): void => {
    endWord()
    if (argv.length || redirects.length) commands.push({ argv, redirects, next })
    else if (commands.length && next) commands[commands.length - 1].next = next
    argv = []
    redirects = []
  }

  let i = 0
  while (i < input.length) {
    const c = input[i]
    const two = input.slice(i, i + 2)

    if (c === "'") {
      const end = input.indexOf("'", i + 1)
      if (end === -1) {
        opaque = true
        word += input.slice(i + 1)
        inWord = true
        break
      }
      word += input.slice(i + 1, end)
      inWord = true
      i = end + 1
      continue
    }
    if (c === '"') {
      let j = i + 1
      let closed = false
      while (j < input.length) {
        const d = input[j]
        if (d === '\\' && j + 1 < input.length && '$`"\\\n'.includes(input[j + 1])) {
          word += input[j + 1]
          j += 2
          continue
        }
        if (d === '"') {
          closed = true
          break
        }
        if (d === '`' || (d === '$' && input[j + 1] === '(')) opaque = true
        word += d
        j++
      }
      if (!closed) opaque = true
      inWord = true
      i = j + 1
      continue
    }
    if (c === '\\') {
      if (i + 1 < input.length && input[i + 1] !== '\n') {
        word += input[i + 1]
        inWord = true
      }
      i += 2
      continue
    }
    if (c === '`' || two === '$(' || two === '<(' || two === '>(') {
      opaque = true
      word += c
      inWord = true
      i++
      continue
    }
    if (c === '#' && !inWord) {
      // A comment runs to the end of the line.
      const nl = input.indexOf('\n', i)
      i = nl === -1 ? input.length : nl
      continue
    }
    if (c === ' ' || c === '\t') {
      endWord()
      i++
      continue
    }
    if (two === '&&' || two === '||') {
      endCommand(two)
      i += 2
      continue
    }
    if (two === '|&') {
      endCommand('|')
      i += 2
      continue
    }
    if (c === ';' || c === '\n' || c === '\r') {
      endCommand(';')
      i++
      continue
    }
    if (c === '|' || c === '&') {
      if (c === '&' && input[i + 1] === '>') {
        // `&>file`: both streams to a file.
        endWord()
        const op = input[i + 2] === '>' ? '&>>' : '&>'
        pendingRedirect = op
        i += op.length
        continue
      }
      endCommand(c)
      i++
      continue
    }
    if (c === '>' || c === '<') {
      // A word of digits right before is the file descriptor: `2>`.
      let op = ''
      if (inWord && /^\d+$/.test(word)) {
        op = word
        word = ''
        inWord = false
      } else endWord()
      op += c
      let j = i + 1
      if (input[j] === c || (c === '>' && input[j] === '|')) op += input[j++]
      if (input[j] === '&') op += input[j++]
      pendingRedirect = op
      i = j
      continue
    }
    word += c
    inWord = true
    i++
  }
  endCommand('')
  if (pendingRedirect !== null) opaque = true
  return { commands, opaque }
}

/** cmd.exe: double quotes only, `^` escapes, `&` separates, `%VAR%` stays as written. */
function parseCmd(input: string): ParsedCommand {
  const commands: SimpleCommand[] = []
  let opaque = false
  let argv: string[] = []
  let redirects: Redirect[] = []
  let word = ''
  let inWord = false
  let pendingRedirect: string | null = null

  const endWord = (): void => {
    if (!inWord) return
    if (pendingRedirect !== null) {
      redirects.push({ op: pendingRedirect, target: word })
      pendingRedirect = null
    } else argv.push(word)
    word = ''
    inWord = false
  }
  const endCommand = (next: string): void => {
    endWord()
    if (argv.length || redirects.length) commands.push({ argv, redirects, next })
    argv = []
    redirects = []
  }

  let i = 0
  while (i < input.length) {
    const c = input[i]
    const two = input.slice(i, i + 2)
    if (c === '"') {
      const end = input.indexOf('"', i + 1)
      if (end === -1) {
        opaque = true
        word += input.slice(i + 1)
        inWord = true
        break
      }
      word += input.slice(i + 1, end)
      inWord = true
      i = end + 1
      continue
    }
    if (c === '^') {
      if (i + 1 < input.length) {
        word += input[i + 1]
        inWord = true
      }
      i += 2
      continue
    }
    if (c === ' ' || c === '\t') {
      endWord()
      i++
      continue
    }
    if (two === '&&' || two === '||') {
      endCommand(two)
      i += 2
      continue
    }
    if (c === '&' || c === '|' || c === '\n' || c === '\r') {
      endCommand(c === '\n' || c === '\r' ? ';' : c)
      i++
      continue
    }
    if (c === '>' || c === '<') {
      let op = ''
      if (inWord && /^\d$/.test(word)) {
        op = word
        word = ''
        inWord = false
      } else endWord()
      op += c
      let j = i + 1
      if (input[j] === c) op += input[j++]
      if (input[j] === '&') op += input[j++]
      pendingRedirect = op
      i = j
      continue
    }
    word += c
    inWord = true
    i++
  }
  endCommand('')
  if (pendingRedirect !== null) opaque = true
  return { commands, opaque }
}

/** The program a word names: `/usr/bin/RM` and `C:\Windows\cmd.EXE` become `rm` and `cmd`. */
export function programName(word: string | undefined): string {
  const base = (word ?? '').split(/[\\/]/).pop() ?? ''
  return base.toLowerCase().replace(/\.(exe|cmd|bat|com)$/, '')
}
