// Minimal ESLint setup for the backend (Node.js, CommonJS): ESLint's recommended rules only.
const js = require('@eslint/js');
const globals = require('globals');

module.exports = [
  { ignores: ['node_modules/**', 'vendor/**', 'coverage/**', 'runner/node_modules/**'] },
  js.configs.recommended,
  {
    files: ['**/*.js', '**/*.cjs'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'commonjs', globals: { ...globals.node } }
  },
  {
    files: ['**/*.mjs'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: { ...globals.node } }
  },
  {
    // Code that runs inside a browser page (Playwright evaluate callbacks, the validation runner's page scripts).
    files: ['runner/**/*.cjs', 'src/services/**/*.js', 'test/**/*.js', 'scripts/**/*.cjs'],
    languageOptions: { globals: { ...globals.browser, ...globals.node } }
  }
];
