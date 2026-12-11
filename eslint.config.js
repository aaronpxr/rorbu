import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'
import { builtinModules } from 'node:module'

const PORTS = 'comes in through a port in packages/core/src/ports.ts'

/** What the shared core may not import, from a file `depth` folders below packages/core/src. */
function coreImportRules(depth) {
  const builtins = builtinModules.filter((m) => !m.startsWith('_')).map((m) => m.replace(/[/\\]/g, '\\$&'))
  return [
    {
      regex: `^(node:|(${builtins.join('|')})(/|$))`,
      message: `Node's built-ins are not there on the phone; this ${PORTS}.`
    },
    {
      regex: '^(electron|react-native|expo)(-|/|$)|^@(expo|react-native)/',
      message: `The core runs on every platform; this ${PORTS}.`
    },
    {
      regex: '^@(shared|core)?/',
      message: 'Inside the core, import other core files by relative path; the aliases belong to the apps.'
    },
    {
      regex: `^(\\.\\./){${depth + 1},}`,
      message: 'The core imports only itself: desktop code (src/) and the apps depend on it, not the other way round.'
    },
    {
      // Third-party packages. The core has none: a file under packages/ resolves
      // its imports from whichever app bundles it, so a package would have to
      // be in both apps' package.json at the same version.
      regex: `^(?!\\.|node:|(${builtins.join('|')})(/|$)|(electron|react-native|expo)(-|/|$)|@(expo|react-native|shared|core)/|@/)`,
      message: 'The core has no dependencies of its own; see packages/core/README.md.'
    }
  ]
}

/** Globals one platform has and the others do not. */
const CORE_RESTRICTED_GLOBALS = [
  ...['process', 'Buffer', 'global', '__dirname', '__filename', 'require', 'module', 'setImmediate', 'clearImmediate'].map(
    (name) => ({ name, message: `A Node global; this ${PORTS}.` })
  ),
  ...['window', 'document', 'navigator', 'location', 'localStorage', 'sessionStorage'].map((name) => ({
    name,
    message: `A browser global, absent in Node and React Native; this ${PORTS}.`
  })),
  {
    name: 'crypto',
    message: 'Hermes has no global crypto; use Platform.randomUUID() or Platform.sha256() from ports.ts.'
  }
]

/**
 * The style across the codebase was already consistent — which meant it was
 * discipline rather than automation. This is the automation, kept narrow: rules
 * that catch mistakes, not rules that argue about formatting.
 *
 * `react-hooks` earns its place on its own. In an app whose own agent writes
 * React, a missing dependency in a `useEffect` is the failure mode that is
 * hardest to see by reading.
 */
export default tseslint.config(
  {
    // apps/* bring their own ESLint config and dependencies (apps/mobile:
    // Expo's config); linting them with the desktop's rules and without
    // their node_modules would only produce resolver noise.
    ignores: ['out/**', 'dist/**', 'node_modules/**', 'build/**', '*.tsbuildinfo', '.design/**', 'apps/**']
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  {
    languageOptions: {
      parserOptions: { ecmaVersion: 2023, sourceType: 'module' }
    },
    rules: {
      // The codebase leans on `void` to mark a deliberately unawaited promise,
      // which is exactly what this rule is for.
      '@typescript-eslint/no-floating-promises': 'off',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }
      ],
      'no-console': 'off',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'prefer-const': 'error',
      'no-var': 'error'
    }
  },

  {
    files: ['src/main/**/*.ts', 'src/preload/**/*.ts', 'scripts/**/*.{ts,mjs,cjs}'],
    languageOptions: { globals: { ...globals.node } }
  },

  {
    files: ['src/renderer/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    languageOptions: { globals: { ...globals.browser } },
    rules: {
      ...reactHooks.configs.recommended.rules,
      // A stale closure over store state is the bug this catches, and it is the
      // one that survives review.
      'react-hooks/exhaustive-deps': 'warn',
      // Version 7's recommended set carries the React Compiler's checks. Rorbu
      // does not run the compiler, so the ones that guard against real bugs
      // (refs and impure calls during render, mutation after render) stay on;
      // two are about what the compiler could optimise and are off:
      //
      // - set-state-in-effect flags every effect that resets local state when
      //   a prop changes (a dialog opening, another chat, another repo) before
      //   it fetches. Each of the thirteen places it found in October 2026 was
      //   that, or an object URL that needs its cleanup — one extra render on
      //   a change, not a bug, and rewriting them all as keyed remounts would
      //   move focus and scroll handling around for nothing.
      // - preserve-manual-memoization reports where the compiler would give up
      //   on a useMemo. Without the compiler the useMemo simply runs as written.
      'react-hooks/set-state-in-effect': 'off',
      'react-hooks/preserve-manual-memoization': 'off'
    }
  },

  {
    files: ['packages/core/**/*.ts'],
    languageOptions: { globals: {} }
  },

  // The shared core runs in Node, in Electron's renderer and in React Native
  // (Hermes). It imports only itself; everything platform-shaped comes in
  // through ports.ts. One block per folder depth, because whether `../..`
  // leaves packages/core/src depends on where the importing file sits — and a
  // later block's options replace an earlier one's rather than adding to them.
  ...[0, 1, 2, 3].map((depth) => ({
    files: [`packages/core/src/${'*/'.repeat(depth)}*.ts`],
    rules: {
      'no-restricted-imports': ['error', { patterns: coreImportRules(depth) }],
      'no-restricted-globals': ['error', ...CORE_RESTRICTED_GLOBALS],
      'no-restricted-properties': [
        'error',
        { object: 'globalThis', property: 'crypto', message: CORE_RESTRICTED_GLOBALS.at(-1).message }
      ],
      'no-restricted-syntax': [
        'error',
        { selector: "TSQualifiedName[left.name='NodeJS']", message: `A type from Node's typings; this ${PORTS}.` }
      ]
    }
  })),

  {
    // The e2e hook is loaded by Electron's main process as CommonJS on purpose:
    // it has to run before the app's own ESM entry point.
    files: ['**/*.cjs'],
    languageOptions: { globals: { ...globals.node } },
    rules: {
      '@typescript-eslint/no-require-imports': 'off'
    }
  }
)
