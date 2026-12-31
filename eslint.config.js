import eslint from '@eslint/js';
import tseslint from '@typescript-eslint/eslint-plugin';
import jsdoc from 'eslint-plugin-jsdoc';
import unicorn from 'eslint-plugin-unicorn';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

export default [
  {
    // .sandcastle/ holds the factory's own scripts. Agents working in the
    // sandbox must not edit them, so neither ESLint nor Prettier touches them.
    ignores: ['node_modules/', 'dist/', 'coverage/', '.sandcastle/'],
  },
  {
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.node },
    },
  },
  eslint.configs.recommended,
  ...tseslint.configs['flat/recommended'],
  jsdoc.configs['flat/recommended'],
  unicorn.configs.recommended,
  {
    rules: {
      // Stored events, the policy schema and the CLI's JSON output use null
      // for "no value". Changing those shapes needs the owner's approval
      // (AGENTS.md, "Ask first"), so null stays.
      'unicorn/no-null': 'off',
      // ChangeRef is the host adapter type's name in the OpenSpec design.
      'unicorn/name-replacements': ['error', { allowList: { ChangeRef: true } }],
      // jsdoc/check-alignment (from jsdoc.configs['flat/recommended']) requires
      // leading `*` prefixes on JSDoc comments, which conflicts with this rule.
      'unicorn/no-asterisk-prefix-in-documentation-comments': 'off',
    },
  },
  {
    // In TypeScript the signature carries the types, so JSDoc need not repeat
    // them.
    files: ['**/*.ts'],
    rules: {
      'jsdoc/require-param-type': 'off',
      'jsdoc/require-returns-type': 'off',
      'jsdoc/no-types': 'error',
    },
  },
  prettier,
];
