// Metro sees only the app's own folder by default. The companion contract and
// the rest of the code the desktop shares live in the shared core
// (`packages/core/src`, e.g. `shared/companion.ts`) and are imported as they
// are, so a renamed field is a type error here rather than a silent
// `undefined` on the phone. Watching just that folder (not the whole repo)
// keeps Metro from crawling the desktop's node_modules.
//
// `@shared/*` and `@core/*` themselves are resolved from the `paths` in
// tsconfig.json, which Expo's Metro config honours by default
// (`experiments.tsconfigPaths`).
const path = require('node:path')
const { getDefaultConfig } = require('expo/metro-config')

const config = getDefaultConfig(__dirname)

config.watchFolders = [...(config.watchFolders ?? []), path.resolve(__dirname, '../../packages/core/src')]

// Files in the core resolve their own imports from this app's node_modules,
// never from the desktop's. They import nothing but each other, and the
// desktop's ESLint config holds them to that.
config.resolver.nodeModulesPaths = [path.resolve(__dirname, 'node_modules')]

module.exports = config
