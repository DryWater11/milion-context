import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import tseslint from 'typescript-eslint';

const kernel = { regex: '^#acp-kernel|(?:^|/)vendor/', message: 'Import the kernel only in src/engine/.' };
const files = { regex: '^(?:node:)?fs(?:/|$)', message: 'Access files only in src/store.ts, src/sessions.ts, src/config.ts, src/connect.ts, src/control.ts and src/logs.ts.' };
const staticImports = { selector: 'ImportExpression', message: 'Use static imports in src/.' };
const outbound = [
  { regex: '^(?:node:)?(?:https|net|tls|http2|undici)(?:/|$)' },
  { regex: '^(?:node:)?http$', importNames: ['default', 'request', 'get', 'Agent', 'globalAgent', 'ClientRequest'] },
];

export default defineConfig(
  // vendor/ is never edited here; .claude/ holds copied skill scripts.
  globalIgnores(['vendor/', 'dist/', 'prototypes/', '.claude/', '.hourglass/']),
  {
    files: ['**/*.ts', 'src/ui/**/*.js'],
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
  { files: ['**/*.js'], ignores: ['src/ui/**'], extends: [js.configs.recommended] },
  {
    files: ['src/**/*.{ts,js}'],
    rules: { 'no-restricted-syntax': ['error', staticImports] },
  },
  {
    files: ['src/**/*.{ts,js}'],
    ignores: ['src/connect.ts'],
    rules: {
      'no-restricted-syntax': ['error', staticImports,
        { selector: String.raw`Literal[value=/settings\.(local\.)?json/], TemplateElement[value.raw=/settings\.(local\.)?json/]`,
          message: 'Only src/connect.ts may name Claude Code settings files.' },
      ],
    },
  },
  {
    files: ['src/**/*.{ts,js}'],
    ignores: ['src/upstream.ts', 'src/lifetime.ts', 'src/control.ts', 'src/store.ts', 'src/sessions.ts', 'src/config.ts', 'src/logs.ts', 'src/connect.ts'],
    rules: {
      'no-restricted-globals': ['error', { globals: ['fetch'], checkGlobalObject: true }],
      'no-restricted-imports': ['error', { patterns: [kernel, files, ...outbound] }],
    },
  },
  {
    files: ['src/ui/**/*.js'],
    rules: {
      'no-undef': 'off', // checkJs knows the DOM globals.
      'no-restricted-globals': 'off',
      'no-restricted-imports': ['error', { patterns: [
        { regex: '^(?!\\./[a-zA-Z0-9_/-]+\\.js$)', message: 'Import only local UI modules.' },
      ] }],
      'no-restricted-properties': ['error',
        { property: 'innerHTML' }, { property: 'outerHTML' }, { property: 'insertAdjacentHTML' },
        { object: 'document', property: 'write' },
      ],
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
    files: ['src/control.ts', 'src/store.ts', 'src/sessions.ts', 'src/config.ts', 'src/logs.ts', 'src/connect.ts'],
    rules: {
      'no-restricted-globals': ['error', { globals: ['fetch'], checkGlobalObject: true }],
      'no-restricted-imports': ['error', { patterns: [kernel, ...outbound] }],
    },
  },
);
