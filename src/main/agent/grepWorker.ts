import { Worker } from 'node:worker_threads'

/**
 * The grep tool's matching, off the main process (checkup L1).
 *
 * The pattern is the model's. A catastrophically backtracking one — `(a+)+$`
 * against a long run of `a` — runs for minutes inside a single `re.test`, and
 * the deadline that grep checked between lines never got a look in: the main
 * process, and with it every window, froze. A regex cannot be interrupted from
 * inside JavaScript, but a worker can be terminated from outside it.
 *
 * The worker is inline source rather than a file of its own, so it needs no
 * entry in the build and runs the same under the bundler and the self-test.
 */

export interface GrepFile {
  /** What the hit line shows: the project-relative path. */
  rel: string
  path: string
  /** Staged text, which wins over the disk. */
  text?: string
}

export interface GrepJob {
  pattern: string
  files: GrepFile[]
  limit: number
  /** How much of one line the pattern ever sees. */
  maxLine: number
}

const SOURCE = `
const { parentPort, workerData } = require('node:worker_threads')
const { readFileSync } = require('node:fs')
const { pattern, files, limit, maxLine } = workerData
const re = new RegExp(pattern, 'i')
let found = 0
for (const file of files) {
  if (found >= limit) break
  let text = file.text
  if (text === undefined) {
    let bytes
    try { bytes = readFileSync(file.path) } catch { continue }
    if (bytes.includes(0)) continue
    text = bytes.toString('utf8')
  } else if (text.includes('\\0')) continue
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const lines = text.split('\\n')
  const hits = []
  for (let i = 0; i < lines.length && found < limit; i++) {
    let line = lines[i]
    if (line.endsWith('\\r')) line = line.slice(0, -1)
    if (re.test(line.length > maxLine ? line.slice(0, maxLine) : line)) {
      hits.push(file.rel + ':' + (i + 1) + ': ' + line.trim().slice(0, 200))
      found++
    }
  }
  if (hits.length) parentPort.postMessage({ hits })
}
parentPort.postMessage({ done: true })
`

/**
 * Runs `job` in a worker for at most `budgetMs`. Hits arrive file by file, so a
 * search that runs out of time still returns what it found before.
 */
export function grepInWorker(
  job: GrepJob,
  opts: { budgetMs: number; signal?: AbortSignal }
): Promise<{ hits: string[]; ranOut: boolean }> {
  return new Promise((resolvePromise, reject) => {
    const hits: string[] = []
    let settled = false
    const worker = new Worker(SOURCE, { eval: true, workerData: job })

    const finish = (ranOut: boolean, error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
      void worker.terminate()
      if (error) reject(error)
      else resolvePromise({ hits: hits.slice(0, job.limit), ranOut })
    }
    const onAbort = (): void => finish(false, Object.assign(new Error('cancelled'), { name: 'AbortError' }))
    const timer = setTimeout(() => finish(true), opts.budgetMs)

    worker.on('message', (message: { hits?: string[]; done?: boolean }) => {
      if (message.hits) hits.push(...message.hits)
      if (message.done) finish(false)
    })
    worker.on('error', (err) => finish(false, err))
    worker.on('exit', () => finish(false))
    if (opts.signal?.aborted) onAbort()
    else opts.signal?.addEventListener('abort', onAbort, { once: true })
  })
}
