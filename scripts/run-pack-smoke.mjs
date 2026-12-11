/**
 * Checks the packaged app the way a user gets it, not the dev build.
 *
 * Run after `electron-builder --dir` (`npm run pack`). It finds the unpacked app
 * in the output folder — `release/<version>` as electron-builder.yml sets it,
 * or the first argument — and checks three things
 * nothing else covers:
 *
 * - the Electron fuses are the ones electron-builder.yml asks for — they are
 *   flipped in the binary at pack time, so the source cannot show a mistake;
 * - the asar holds the app and none of the PDF ballast (R9), and the pdfjs
 *   that ships still reads a PDF without it;
 * - the binary actually starts: with the local server switched on in a fresh
 *   profile, its /health has to answer, which needs the main process to have
 *   loaded every module from inside the asar. And with a remote-debugging
 *   switch it has to refuse to start.
 *
 * The fuses leave no way to inject a test hook into the packaged app (that is
 * their point), which is why the start is judged from the outside.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const { getCurrentFuseWire, FuseV1Options } = require('@electron/fuses')
// What a fuse byte reads as; the package does not export its enum for this.
const FuseState = { DISABLE: 48, ENABLE: 49 }
const asar = require('@electron/asar')

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const outDir = resolve(process.argv[2] ?? join('release', version))
let failures = 0
const check = (name, ok, detail) => {
  console.log(`${ok ? '  ok  ' : '  FAIL'} ${name}${ok || !detail ? '' : ` — ${detail}`}`)
  if (!ok) failures++
}

/**
 * The unpacked app electron-builder left in `outDir`, per platform.
 *
 * A release build leaves one per architecture (`mac` and `mac-arm64`,
 * `win-unpacked` and `win-arm64-unpacked`); the one this machine runs natively
 * comes first, because the other may not start here at all.
 */
function findApp() {
  const dirs = existsSync(outDir) ? readdirSync(outDir, { withFileTypes: true }).filter((d) => d.isDirectory()) : []
  const native = (name) => (process.arch === 'x64' ? !/arm64|armv7l|ia32/.test(name) : name.includes(process.arch))
  dirs.sort((a, b) => Number(native(b.name)) - Number(native(a.name)))
  for (const d of dirs) {
    const dir = join(outDir, d.name)
    if (process.platform === 'darwin') {
      const app = join(dir, 'Rorbu.app')
      if (existsSync(app)) {
        return { fuseTarget: app, exe: join(app, 'Contents/MacOS/Rorbu'), resources: join(app, 'Contents/Resources') }
      }
    } else if (d.name.endsWith('-unpacked')) {
      const exe = join(dir, process.platform === 'win32' ? 'Rorbu.exe' : 'rorbu')
      if (existsSync(exe)) return { fuseTarget: exe, exe, resources: join(dir, 'resources') }
    }
  }
  return null
}

function freePort() {
  return new Promise((ok, fail) => {
    const srv = createServer()
    srv.once('error', fail)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => ok(port))
    })
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** A one-page PDF with one line of Helvetica, and a correct xref table. */
function onePagePdf(line) {
  const stream = `BT /F1 18 Tf 72 720 Td (${line}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((body, i) => {
    const at = pdf.length
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`
    return at
  })
  const xref = pdf.length
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(pdf, 'latin1')
}

function launch(exe, args) {
  // Chromium refuses to start as root with its sandbox on (containers, some CI
  // images). Everywhere else the sandbox stays on, as it would for a user.
  if (process.getuid?.() === 0) args = [...args, '--no-sandbox']
  const child = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const log = []
  const keep = (b) => {
    log.push(String(b))
    if (log.length > 200) log.shift()
  }
  child.stdout.on('data', keep)
  child.stderr.on('data', keep)
  const exited = new Promise((r) => child.once('exit', (code, signal) => r({ code, signal })))
  return { child, exited, log }
}

async function stop({ child, exited }) {
  if (child.exitCode !== null || child.signalCode !== null) return exited
  child.kill()
  const done = await Promise.race([exited, sleep(10_000).then(() => null)])
  if (done) return done
  child.kill('SIGKILL')
  return exited
}

const app = findApp()
if (!app) {
  console.error(`No packaged app under ${outDir}. Run electron-builder --dir first.`)
  process.exit(1)
}
console.log(`Packaged app: ${app.exe}\n`)

console.log('Fuses')
const wire = await getCurrentFuseWire(app.fuseTarget)
const want = {
  RunAsNode: FuseState.DISABLE,
  EnableCookieEncryption: FuseState.ENABLE,
  EnableNodeOptionsEnvironmentVariable: FuseState.DISABLE,
  EnableNodeCliInspectArguments: FuseState.DISABLE,
  EnableEmbeddedAsarIntegrityValidation: FuseState.ENABLE,
  OnlyLoadAppFromAsar: FuseState.ENABLE
}
for (const [name, state] of Object.entries(want)) {
  const got = wire[FuseV1Options[name]]
  check(`${name} is ${state === FuseState.ENABLE ? 'on' : 'off'}`, got === state, `fuse reads ${got}`)
}

console.log('\nWhat the asar holds')
const archive = join(app.resources, 'app.asar')
const entries = asar.listPackage(archive, {}).map((p) => p.replaceAll('\\', '/'))
check('the main bundle is inside', entries.includes('/out/main/index.js'), `${entries.length} entries`)
check('the renderer is inside', entries.includes('/out/renderer/index.html'))
check('the PDF reader is inside', entries.includes('/node_modules/pdfjs-dist/legacy/build/pdf.mjs'))
check('and the worker it loads', entries.includes('/node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs'))
// pdfjs needs nothing else to read text; the canvas binding (32 MB, native,
// would need signing) and the browser builds were ballast. See R9.
const ballast = entries.filter((p) => /\/@napi-rs\/|\/pdfjs-dist\/(build|web|image_decoders|types|cmaps|standard_fonts|wasm|iccs)\/|\.map$/.test(p))
check('no PDF ballast or source maps', ballast.length === 0, ballast.slice(0, 5).join(', '))
// The other half of R9: with exactly the files that ship — unpacked from the
// asar, away from this checkout's node_modules, so no canvas binding either —
// pdfjs still has to read a PDF. A new major that loads something the
// exclusions above take out shows up here, not in a user's chat. Plain Node
// runs it; Electron 44's main process is Node 24 as well.
const pdfDir = mkdtempSync(join(tmpdir(), 'rorbu-smoke-pdf-'))
try {
  asar.extractAll(archive, pdfDir)
  const { getDocument } = await import(pathToFileURL(join(pdfDir, 'node_modules/pdfjs-dist/legacy/build/pdf.mjs')).href)
  const task = getDocument({ data: new Uint8Array(onePagePdf('Read from the package')), useSystemFonts: true })
  try {
    const page = await (await task.promise).getPage(1)
    const text = (await page.getTextContent()).items.map((i) => i.str ?? '').join(' ')
    check('the shipped pdfjs reads a PDF on its own', text.includes('Read from the package'), text)
  } finally {
    await task.destroy()
  }
} catch (err) {
  check('the shipped pdfjs reads a PDF on its own', false, err?.message ?? String(err))
} finally {
  rmSync(pdfDir, { recursive: true, force: true })
}
check('the licence notices ship beside it', existsSync(join(app.resources, 'THIRD_PARTY_NOTICES.txt')) && existsSync(join(app.resources, 'LICENSE.txt')))
// A native module would land here, and would have to be signed for macOS.
check('nothing is unpacked beside the asar', !existsSync(join(app.resources, 'app.asar.unpacked')), 'app.asar.unpacked exists')

console.log('\nIt starts')
const userData = mkdtempSync(join(tmpdir(), 'rorbu-smoke-'))
try {
  const port = await freePort()
  // The local server is the one thing the packaged app does on its own that
  // can be observed from outside, and it only answers once the main process
  // has loaded and run.
  writeFileSync(join(userData, 'settings.json'), JSON.stringify({ server: { enabled: true, port } }), 'utf8')
  const run = launch(app.exe, [`--user-data-dir=${userData}`])
  let health = null
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline && run.child.exitCode === null && run.child.signalCode === null) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) })
      health = await res.json()
      break
    } catch {
      await sleep(500)
    }
  }
  check('the packaged app answers on its local server', health?.status === 'ok', `${JSON.stringify(health)}\n${run.log.join('').slice(-2000)}`)
  const exit = await stop(run)
  check('and quits when asked', exit.code !== null || exit.signal !== 'SIGKILL', JSON.stringify(exit))

  // R2: a debugger attached to the shipped app could drive the whole preload
  // API, so the packaged build exits on the switch instead of honouring it.
  const debug = launch(app.exe, [`--user-data-dir=${userData}`, '--remote-debugging-port=0'])
  const refused = await Promise.race([debug.exited, sleep(30_000).then(() => null)])
  check('it refuses to start with a remote-debugging port', refused !== null && refused.code !== 0, JSON.stringify(refused))
  if (!refused) await stop(debug)
} finally {
  // A Chromium child can hold a file in the profile for a moment after exit.
  for (let i = 0; i < 5; i++) {
    try {
      rmSync(userData, { recursive: true, force: true })
      break
    } catch {
      await sleep(1000)
    }
  }
}

console.log(failures === 0 ? '\nThe packaged app passed.' : `\n${failures} packaged-app check(s) failed.`)
process.exit(failures === 0 ? 0 : 1)
