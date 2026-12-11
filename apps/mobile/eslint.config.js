// Expo's recommended flat config (React, hooks, import rules), plus the same
// mistake-catching rules the desktop uses (see ../../eslint.config.js).
const { defineConfig } = require('eslint/config')
const expoConfig = require('eslint-config-expo/flat')

module.exports = defineConfig([
  expoConfig,
  {
    ignores: ['node_modules/**', 'android/**', 'ios/**', '.expo/**', 'dist/**']
  },
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' }]
    }
  },
  {
    rules: {
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'prefer-const': 'error',
      'no-var': 'error',
      'react-hooks/exhaustive-deps': 'warn',
      // i18next's documented API is `i18n.use(...)` on the default export.
      'import/no-named-as-default-member': 'off'
    }
  },
  {
    // `@shared/*`, `@core/*` and `@modules/*` come from tsconfig paths, which
    // the import plugin's resolver reads; the shared core lives outside this
    // package (../../packages/core).
    settings: {
      'import/resolver': { typescript: { project: './tsconfig.json' } }
    }
  },
  {
    files: ['scripts/**/*.mjs', 'metro.config.js', 'eslint.config.js', 'modules/**/app.plugin.js'],
    languageOptions: { globals: { process: 'readonly', require: 'readonly', module: 'writable', __dirname: 'readonly' } }
  }
])
