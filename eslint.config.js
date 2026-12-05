import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'

const DUCKDB_ONLY_IN_SQL_CONSOLE = {
  group: ['**/lib/db', '**/lib/db/*', '../db', '../db/*', '@duckdb/*', 'apache-arrow'],
  message:
    'DuckDB serves only the SQL Console (src/pages/SqlConsolePage.tsx, loaded via requestDatabase in useBgpAnalyzer). Compute in memory over BgpPacket[] instead.',
}

const DOMAIN_LOGIC_WITHOUT_REACT = {
  group: ['react', 'react-dom', 'react-router-dom', '**/context', '**/context/*', '**/hooks/*', '**/pages/*'],
  message: 'Domain logic stays free of React and app state; pass data in instead.',
}

export default tseslint.config(
  { ignores: ['dist', 'node_modules'] },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommended],
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': [
        'warn',
        { allowConstantExport: true },
      ],
      // Underscore-prefixed names mark intentionally unused parameters
      '@typescript-eslint/no-unused-vars': [
        'error',
        {
          argsIgnorePattern: '^_',
          varsIgnorePattern: '^_',
          caughtErrorsIgnorePattern: '^_',
        },
      ],
    },
  },
  {
    // The production CSP (vite.config.ts) is `script-src 'self'
    // 'wasm-unsafe-eval'` with `connect-src 'self'`: code compiled at run time
    // and anything fetched from another origin fail there, and only there — the
    // dev server ships no CSP. These are the ways that has happened or nearly
    // has; tests/e2e/offline.e2e.ts catches the rest against the real build.
    files: ['src/**/*.{ts,tsx}'],
    rules: {
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      'no-restricted-syntax': [
        'error',
        {
          // apache-arrow's builders compile code with `new Function`; the
          // loader assembles Arrow buffers with makeData instead
          // (src/lib/db/arrow-columns.ts).
          selector:
            'MemberExpression[property.name=/^(tableFromArrays|tableFromJSON|vectorFromArray|makeBuilder|builderThroughIterable|builderThroughAsyncIterable)$/], ImportSpecifier[imported.name=/^(tableFromArrays|tableFromJSON|vectorFromArray|makeBuilder|builderThroughIterable|builderThroughAsyncIterable)$/]',
          message:
            "apache-arrow's builders use `new Function`, which the production CSP forbids. Build buffers with makeData (src/lib/db/arrow-columns.ts).",
        },
        {
          // These DuckDB readers and statements fetch an extension from
          // extensions.duckdb.org on first use, which `connect-src 'self'`
          // blocks. Ingest through Arrow IPC (src/lib/db/loader.ts).
          selector:
            'Literal[value=/\\b(read_json|read_json_auto|read_ndjson|read_parquet|read_csv_auto|INSTALL|LOAD)\\s*[(a-z]/], TemplateElement[value.raw=/\\b(read_json|read_json_auto|read_ndjson|read_parquet|read_csv_auto|INSTALL|LOAD)\\s*[(a-z]/]',
          message:
            'This DuckDB feature downloads an extension, which the production CSP blocks. Load data through Arrow IPC (src/lib/db/loader.ts).',
        },
      ],
    },
  },
  // DuckDB serves the SQL Console and nothing else: it is started when the
  // console asks for the capture (requestDatabase in useBgpAnalyzer), and
  // filtering and findings run in memory so every other screen works when
  // DuckDB does not. Decoding, filtering and the alert rules are plain
  // functions over BgpPacket[], so `bun test` runs them without a DOM.
  // (Flat config replaces a rule per block, so each block lists every group
  // that applies to its files.)
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/lib/**', 'src/components/dashboard/*.ts', 'src/hooks/useBgpAnalyzer.ts', 'src/pages/SqlConsolePage.tsx'],
    rules: { 'no-restricted-imports': ['error', { patterns: [DUCKDB_ONLY_IN_SQL_CONSOLE] }] },
  },
  {
    files: ['src/lib/**/*.ts', 'src/components/dashboard/*.ts'],
    ignores: ['src/lib/db/**'],
    rules: { 'no-restricted-imports': ['error', { patterns: [DUCKDB_ONLY_IN_SQL_CONSOLE, DOMAIN_LOGIC_WITHOUT_REACT] }] },
  },
  {
    files: ['src/lib/db/**/*.ts'],
    rules: { 'no-restricted-imports': ['error', { patterns: [DOMAIN_LOGIC_WITHOUT_REACT] }] },
  },
  {
    // Tests run under Bun, not the browser
    files: ['tests/**/*.{ts,tsx}'],
    languageOptions: {
      globals: globals.node,
    },
  }
)
