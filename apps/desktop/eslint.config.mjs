import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/**', 'release/**', 'node_modules/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-restricted-globals': ['error', { name: 'fetch', message: 'Only the main process talks to the API.' }],
      eqeqeq: ['error', 'smart'],
    },
  },
  {
    // the main process is the only place allowed to make HTTP calls
    files: ['src/main/**/*.ts'],
    rules: { 'no-restricted-globals': 'off' },
  },
);
