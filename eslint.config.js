import js from '@eslint/js';
import babelParser from '@babel/eslint-parser';
import eslintConfigPrettier from 'eslint-config-prettier';
import globals from 'globals';

export default [
  {
    ignores: ['dist/**', 'node_modules/**', 'coverage/**', '.devin/**', 'public/**'],
  },
  js.configs.recommended,
  {
    files: ['**/*.js', '**/*.mjs', '**/*.cjs'],
    languageOptions: {
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ['**/*.ts'],
    languageOptions: {
      parser: babelParser,
      parserOptions: {
        requireConfigFile: false,
        ecmaVersion: 'latest',
        sourceType: 'module',
        babelOptions: {
          babelrc: false,
          configFile: false,
          presets: ['@babel/preset-typescript'],
        },
      },
      globals: {
        ...globals.node,
      },
    },
    rules: {
      // typescript-eslint's parser does not support TypeScript 7 yet; TypeScript
      // itself resolves globals/imports, so avoid false positives from Babel's
      // type-only AST nodes.
      'no-undef': 'off',
      'no-unused-vars': 'off',
      // Terminal escape handling and ANSI sanitizers intentionally match control characters.
      'no-control-regex': 'off',
      // `catch {}` is used deliberately for best-effort cleanup paths.
      'no-empty': ['error', { allowEmptyCatch: true }],
      // Existing patterns intentionally escape characters for clarity across string contexts.
      'no-useless-escape': 'off',
    },
  },
  eslintConfigPrettier,
];
