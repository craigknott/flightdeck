import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import deterministicRules from './eslint/deterministic-rules.js';
import noComments from './eslint/no-comments.js';
import pluginRules from './eslint/plugin-rules.js';

export default defineConfig([
  globalIgnores([
    '**/node_modules',
    '**/dist',
    'firmware/wall',
    'firmware/backups',
    'data',
    'coverage',
    'contact-sheets',
    'playwright-report',
    'test-results',
  ]),
  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  {
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'error' },
    languageOptions: {
      globals: globals.node,
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    plugins: {
      local: {
        rules: {
          'no-comments': noComments,
          'no-host-process-control': deterministicRules.noHostProcessControl,
          'no-wait-for-timeout': deterministicRules.noWaitForTimeout,
          'require-waitfor-timeout': deterministicRules.requireWaitforTimeout,
        },
      },
    },
    rules: {
      'local/no-comments': 'error',
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/restrict-template-expressions': [
        'error',
        { allowNumber: true, allowBoolean: true },
      ],
      '@typescript-eslint/require-await': 'off',
      eqeqeq: ['error', 'smart'],
    },
  },
  {
    files: ['**/*.js', '**/*.mjs'],
    extends: [tseslint.configs.disableTypeChecked],
  },
  {
    files: ['plugins/*/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: pluginRules,
  },
  {
    files: ['packages/host/src/**/*.ts'],
    ignores: ['packages/host/src/sockets.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'CallExpression[callee.type="MemberExpression"][callee.property.name=/^(destroy|end|closeAllConnections|closeIdleConnections)$/]',
          message:
            'Close or end a socket or stream with destroySocket or endSocket from sockets.ts, so that a failure is recorded and never thrown.',
        },
      ],
    },
  },
  {
    files: ['packages/host/src/**/*.ts'],
    ignores: ['packages/host/src/cli.ts', 'packages/host/src/home-ctl.ts', 'packages/host/src/home-entry.ts'],
    rules: {
      'local/no-host-process-control': 'error',
    },
  },
  {
    files: ['e2e/**/*.ts'],
    rules: {
      'local/no-wait-for-timeout': 'error',
    },
  },
  {
    files: ['**/*.test.ts', '**/*.spec.ts'],
    rules: {
      'local/require-waitfor-timeout': 'error',
    },
  },
  {
    files: ['packages/dashboard/src/**'],
    languageOptions: { globals: globals.browser },
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'CallExpression[callee.name=/^(setWalls|setPairByNumber|setWaitingWalls|setWallsStart)$/]:not(VariableDeclarator[id.name=/^(applyWallsList|clearSessionState)$/] CallExpression):not(FunctionDeclaration[id.name=/^(applyWallsList|clearSessionState)$/] CallExpression)',
          message:
            'Update wall list state only inside applyWallsList (which validates readWallsUpdate and order freshness) or clearSessionState.',
        },
      ],
    },
  },
  {
    files: ['packages/dashboard/src/**'],
    ignores: ['packages/dashboard/src/App.tsx'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'CallExpression[callee.name=/^(setWalls|setPairByNumber|setWaitingWalls|setWallsStart)$/]',
          message: 'Update wall list state only inside applyWallsList or clearSessionState in App.tsx.',
        },
      ],
    },
  },
]);
