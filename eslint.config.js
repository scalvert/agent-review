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
      // The sources are JavaScript without full types, so some JSDoc types
      // are still `any` (tsconfig turns noImplicitAny off for the same
      // reason). The move to TypeScript replaces them; turn this back on
      // there.
      'jsdoc/reject-any-type': 'off',
    },
  },
  {
    // In TypeScript the signature carries the types, so JSDoc need not repeat
    // them.
    files: ['**/*.ts'],
    rules: {
      'jsdoc/require-param-type': 'off',
      'jsdoc/require-returns-type': 'off',
    },
  },
  prettier,
];
