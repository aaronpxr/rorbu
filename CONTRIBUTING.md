# Contributing to Rorbu

## Setting up

You need Node.js 24 (`.nvmrc`; `nvm use` picks it up) and npm 11.

```bash
npm ci
npm run dev
```

`npm ci`, not `npm install`: it installs exactly what `package-lock.json` says, which is
what CI and the release build use.

## Before you push

```bash
npm test                                   # lint, typecheck, self-test
npm run e2e                                # the real app against a fake model server
```

On Linux, `npm run e2e` needs a display: `xvfb-run --auto-servernum npm run e2e`. As root
(a container) the script passes `--no-sandbox` to Electron by itself. On Ubuntu 24.04 and
later, Electron's sandbox needs unprivileged user namespaces:
`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`.

If you changed anything about packaging (`electron-builder.yml`, dependencies, the build
config), also run

```bash
npm run pack && npm run smoke
```

which packs the app for your platform and starts the package: fuses, asar contents, and
that the packaged main process comes up.

CI runs all of it on macOS, Windows and Linux. You can only run your own platform
locally; read the CI results for the others before asking for a review.

## What a change comes with

- **A test**, when it changes behaviour. The self-test lives in `scripts/selftest.ts`:
  add an `async function testSomething(dir)` next to the related tests, call it from
  `main()`, and check with `check('what should hold', condition, detail)`. A good test
  fails without your change; try it.
- **Comments that say why.** The codebase explains decisions and the failure that led to
  them, not what the next line does.
- **Platform awareness.** Paths, shells (`cmd.exe` on Windows), line endings, file
  locking and process trees differ. If something can only be right on one platform, say
  so in the code.
- **A CHANGELOG.md entry** under the coming version, for anything a user would notice.

## Commits

One topic per commit. The subject names the issue it addresses, if any (`#12: …`),
and the body explains the problem and the fix.

## Dependencies

Add one only when it earns its place; every runtime dependency ships to every user and
has to be listed in the licence notices (`scripts/run-notices.mjs` does that
automatically from the source and the lockfile). The renderer's libraries are
devDependencies because Vite bundles them.

Dependabot proposes updates weekly. Electron major versions are updated by hand.

## Security issues

Not in public issues — see [SECURITY.md](SECURITY.md).
