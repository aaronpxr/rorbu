# Rorbu core

The code the desktop app and the phone app share: plain TypeScript with no
Node, Electron, React Native or Expo imports and no dependencies of its own.
It is the first step towards running the services (chat, stores, downloader)
through the ports in `src/ports.ts`, so that the phone app can use them too.

```
src/
  shared/       types, IPC channels, the companion contract (companion.ts),
                defaults, formatting, the external-link rule
  engine/       OpenAI-compatible streaming client, structured output,
                context-window arithmetic, an InferenceBackend over the client
  models/       fit estimation, vision projector rules, GgufMeta, quant names
  catalog/      the curated model list and the shard/quantisation rules
  rag/          chunking and similarity, embedding in batches
  design/       parsing the design agent's replies
  agent/        the diff engine
  chat/         how an attachment reads in the prompt
  errors.ts     errors with a status, readable messages, the IPC error encoding
  ports.ts      what the core needs from a platform: storage, file system,
                inference, HTTP, platform services
```

## Using it

There is no package to install and no build step: each app compiles these
files as part of its own sources.

| | How it finds the core |
| --- | --- |
| Desktop | `@core/*` → `packages/core/src/*`, and `@shared/*` → `packages/core/src/shared/*`, in `tsconfig.node.json`, `tsconfig.web.json`, `electron.vite.config.ts` and the esbuild runs in `scripts/` |
| Phone | the same two aliases in `apps/mobile/tsconfig.json` (Metro reads them from there); `metro.config.js` watches `packages/core/src`; `scripts/run-tests.mjs` passes them to esbuild |

`@shared/*` is older than the core and still names its `shared/` folder, so
the files that only use the contracts did not have to change.

## Rules

Enforced by ESLint (`eslint.config.js` at the root):

- **Imports:** only other core files, by relative path. No Node built-ins
  (`node:*`, `fs`, `path`, `crypto`, …), no `electron`, `react-native` or
  `expo*`, no `@shared/`/`@core/` aliases, nothing from `src/` or `apps/`, and
  no third-party packages: a file here resolves its imports from whichever app
  bundles it, so a package would have to be in both apps' `package.json`.
- **Globals:** no `process`, `Buffer`, `__dirname`, `setImmediate`, no
  `NodeJS.*` types, no `window`/`document`/`localStorage`, and no `crypto`
  (Hermes has none; ids and hashes come from `Platform` in `ports.ts`).
  `fetch`, `AbortController`/`AbortSignal`, `TextDecoder` and `setTimeout` are
  fine: Node, Electron and React Native all have them. Never `.unref()` a timer.

`npx tsc -p packages/core` type-checks the core on its own, without Node's
typings (CI runs it beside `npm run typecheck`); an editor uses the same
settings for these files.

Not yet checked on a phone: `engine/openaiClient.ts` uses `AbortSignal.any`,
`AbortSignal.timeout` and a streaming `res.body`, which React Native gets only
from `expo/fetch` and polyfills. The phone app does not import it yet; whoever
makes it the first to should go through the `HttpClient` port.

What still needs Node stays in `src/main` until it can take a port instead —
the GGUF reader (`src/main/models/gguf.ts`), the stores, the downloader, the
chat and design services, and `resolveExportPath`
(`src/main/design/exportPath.ts`), which resolves real paths.
