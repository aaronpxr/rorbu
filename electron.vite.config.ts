import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

// The shared core (packages/core/src) is plain TypeScript that the phone app
// compiles too. `@shared` predates it and still names its shared/ folder, so
// the files that import the IPC and companion contracts did not have to change.
const coreAliases = {
  '@shared': resolve('packages/core/src/shared'),
  '@core': resolve('packages/core/src')
}

// Dependencies of main and preload stay external (electron-vite's default
// `build.externalizeDeps`, which replaced the deprecated plugin).
//
// Source maps are written but not referenced ('hidden'): the files in out/
// carry no sourceMappingURL, and electron-builder.yml leaves *.map out of the
// package. Kept beside a release build, they turn a minified stack trace from
// a user's report back into file and line.
export default defineConfig({
  main: {
    build: {
      sourcemap: 'hidden',
      rolldownOptions: { input: { index: resolve('src/main/index.ts') } }
    },
    resolve: { alias: coreAliases }
  },
  preload: {
    build: {
      sourcemap: 'hidden',
      rolldownOptions: {
        input: { index: resolve('src/preload/index.ts') },
        output: { format: 'cjs', entryFileNames: '[name].cjs' }
      }
    },
    resolve: { alias: coreAliases }
  },
  renderer: {
    root: resolve('src/renderer'),
    plugins: [react()],
    resolve: {
      alias: { '@': resolve('src/renderer'), ...coreAliases }
    },
    build: {
      // The renderer shipped unminified: 993 kB of JavaScript parsed on every
      // window open, about 380 kB of it library code that minifies well.
      minify: true,
      sourcemap: 'hidden',
      rolldownOptions: { input: { index: resolve('src/renderer/index.html') } }
    }
  }
})
