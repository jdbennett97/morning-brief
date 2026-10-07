import js from '@eslint/js';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';

export default defineConfig([
  globalIgnores(['data/', 'out/', 'test/fixtures/']),
  js.configs.recommended,
  { languageOptions: { globals: globals.nodeBuiltin } },
  { files: ['site/**/*.js'], languageOptions: { globals: globals.browser } },
]);
