import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

const kernel = { regex: '^#acp-kernel|(?:^|/)vendor/', message: 'Import the kernel only in src/engine/.' };
const files = { regex: '^(?:node:)?fs(?:/|$)', message: 'Access files only in src/store.ts, src/config.ts and src/logs.ts.' };
const outbound = [
  { regex: '^(?:node:)?(?:https|net|tls|http2|undici)(?:/|$)' },
  { regex: '^(?:node:)?http$', importNames: ['default', 'request', 'get', 'Agent', 'globalAgent', 'ClientRequest'] },
];

export default defineConfig(
  // vendor/ is never edited here; .claude/ holds copied skill scripts.
  globalIgnores(['vendor/', 'dist/', 'prototypes/', '.claude/', '.hourglass/']),
  {
    files: ['**/*.ts'],
    extends: [js.configs.recommended, tseslint.configs.recommendedTypeChecked],
    languageOptions: { parserOptions: { projectService: true } },
  },
  {
    // node:test's test() returns a promise the runner itself tracks.
    files: ['tests/**/*.ts'],
    rules: {
      '@typescript-eslint/no-floating-promises': [
        'error',
        { allowForKnownSafeCalls: [{ from: 'package', name: ['test', 'describe', 'it'], package: 'node:test' }] },
      ],
    },
  },
  { files: ['**/*.js'], extends: [js.configs.recommended] },
  {
    files: ['src/**/*.{ts,js}'],
    rules: { 'no-restricted-syntax': ['error', { selector: 'ImportExpression', message: 'Use static imports in src/.' }] },
  },
  {
    files: ['src/**/*.{ts,js}'],
    ignores: ['src/upstream.ts', 'src/lifetime.ts', 'src/store.ts', 'src/config.ts', 'src/logs.ts'],
    rules: {
      'no-restricted-globals': ['error', { globals: ['fetch'], checkGlobalObject: true }],
      'no-restricted-imports': ['error', { patterns: [kernel, files, ...outbound] }],
    },
  },
  {
    files: ['src/engine/**/*.{ts,js}'],
    rules: { 'no-restricted-imports': ['error', { patterns: [files, ...outbound] }] },
  },
  {
    files: ['src/upstream.ts'],
    rules: { 'no-restricted-imports': ['error', { patterns: [kernel, files] }] },
  },
  {
    files: ['src/lifetime.ts'],
    rules: {
      'no-restricted-globals': ['error', { globals: ['fetch'], checkGlobalObject: true }],
      'no-restricted-imports': ['error', { patterns: [kernel, files, outbound[0]] }],
    },
  },
  {
    files: ['src/store.ts', 'src/config.ts', 'src/logs.ts'],
    rules: {
      'no-restricted-globals': ['error', { globals: ['fetch'], checkGlobalObject: true }],
      'no-restricted-imports': ['error', { patterns: [kernel, ...outbound] }],
    },
  },
);
