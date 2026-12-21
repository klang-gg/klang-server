import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import importX from 'eslint-plugin-import-x';
import tseslint from 'typescript-eslint';

/**
 * The monorepo's import boundaries, in two ways:
 *  - by package name (`@klang/...`), which is how they're crossed in practice;
 *  - by relative path, for whoever tries to sneak out with `../../apps/...`.
 *
 * `import-x/no-restricted-paths` isn't used because that rule needs to resolve each
 * import to a file, and that requires `eslint-import-resolver-typescript`, one more
 * package. `no-restricted-imports` does the same with no extra dependency.
 */
const NO_APPS_FROM_PACKAGES =
  'packages/protocol and packages/shared cannot import anything from apps/.';
const NO_BOT_API_IMPORTS =
  'packages/bot-api is pure: no apps/, no packages/db and nothing server-only (docs/12, 12.1).';
const NO_APPS_FROM_GATEWAY_CORE =
  'packages/gateway-core cannot import anything from apps/: both gateways use it (docs/01).';
const NO_CLIENT_IMPORTS =
  'packages/client is shared by the web and the phone: no apps/, no packages/db, nothing server-only (docs/19).';
const NO_DB_FROM_CLIENTS =
  'apps/web, apps/desktop, apps/mobile, apps/admin, apps/landing and apps/docs cannot import packages/db.';

const NO_DB_PATTERNS = [
  { group: ['@klang/db', '@klang/db/*'], message: NO_DB_FROM_CLIENTS },
  { group: ['**/packages/db/**'], message: NO_DB_FROM_CLIENTS },
];

/**
 * Translated sentences with markup go through `SafeTrans` (docs/09, translated sentences):
 * the plain `Trans` parses its interpolated values as tags, so a display name with
 * `<strong style="">` crashed React and an `<anchor href>` replaced a link.
 */
const NO_RAW_TRANS = {
  name: 'react-i18next',
  importNames: ['Trans', 'TransWithoutContext'],
  message:
    'Use SafeTrans (i18n/safe-trans.tsx): the plain Trans parses user names as markup (docs/09).',
};

const appPackages = [
  '@klang/api',
  '@klang/gateway',
  '@klang/bot-gateway',
  '@klang/web',
  '@klang/desktop',
  '@klang/mobile',
  '@klang/admin',
  '@klang/landing',
  '@klang/docs',
  '@klang/image-proxy',
  '@klang/media-cdn',
  '@klang/status-bot',
];

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/out/**',
      '**/release/**',
      '**/.turbo/**',
      // The types Astro generates in the landing and the docs (`astro sync`).
      '**/.astro/**',
      // What wrangler leaves behind (dev and deploy --dry-run): generated bundles.
      '**/.wrangler/**',
      // The mobile app's generated native projects (CNG) and Expo's local state.
      'apps/mobile/ios/**',
      'apps/mobile/android/**',
      'apps/mobile/.expo/**',
      '**/coverage/**',
      'docs/**',
      // Standalone Node scripts (checking the version, generating the desktop icons):
      // they're in no tsconfig on purpose, because they aren't app code.
      '**/scripts/**',
      // The load test: standalone Node scripts and a k6 one, which imports `k6/*`
      // modules that only exist inside k6.
      'infra/load/**',
      // Measuring a message's path (docs/01): standalone Node scripts, like the ones above.
      'infra/latency/**',
    ],
  },

  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,

  {
    plugins: { 'import-x': importX },
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      'import-x/no-duplicates': 'error',
      'import-x/order': [
        'error',
        {
          groups: ['builtin', 'external', 'internal', 'parent', 'sibling', 'index'],
          'newlines-between': 'always',
          alphabetize: { order: 'asc', caseInsensitive: true },
        },
      ],
      '@typescript-eslint/consistent-type-imports': [
        'error',
        { prefer: 'type-imports', fixStyle: 'inline-type-imports' },
      ],
      // `any` only with a comment justifying it (project constraints).
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      // Translated texts carry non-breaking spaces on purpose: French puts a thin space
      // before ":" and inside guillemets, and "4,99 €" doesn't break. In code, no.
      'no-irregular-whitespace': [
        'error',
        { skipStrings: true, skipTemplates: true, skipJSXText: true },
      ],
    },
  },

  {
    files: ['packages/shared/**/*.ts', 'packages/protocol/**/*.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            ...appPackages.map((name) => ({
              group: [name, `${name}/*`],
              message: NO_APPS_FROM_PACKAGES,
            })),
            { group: ['**/apps/**'], message: NO_APPS_FROM_PACKAGES },
          ],
        },
      ],
    },
  },

  // `packages/bot-api` (Klang 0.0.25) is pure, like `shared` and `protocol`, and the web may use
  // it (the install link's permission bits): no `apps/`, no database, nothing server-only, and
  // `discord-api-types` (a dev dependency) only as types, so none of it reaches the runtime.
  {
    files: ['packages/bot-api/src/**/*.ts'],
    ignores: ['packages/bot-api/src/**/*.test.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            ...appPackages.map((name) => ({
              group: [name, `${name}/*`],
              message: NO_BOT_API_IMPORTS,
            })),
            { group: ['**/apps/**'], message: NO_BOT_API_IMPORTS },
            ...NO_DB_PATTERNS.map((pattern) => ({ ...pattern, message: NO_BOT_API_IMPORTS })),
            {
              group: ['@klang/shared/env', '@klang/shared/server-only'],
              message: NO_BOT_API_IMPORTS,
            },
            {
              group: ['discord-api-types', 'discord-api-types/*'],
              allowTypeImports: true,
              message: 'discord-api-types is a dev dependency: import type only (docs/12, 12.1).',
            },
          ],
        },
      ],
    },
  },

  // `packages/gateway-core` (Klang 0.0.25) is shared by the people's gateway and the bots' one:
  // a server package (it may use `packages/db`), but it never reaches into `apps/`.
  {
    files: ['packages/gateway-core/src/**/*.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            ...appPackages.map((name) => ({
              group: [name, `${name}/*`],
              message: NO_APPS_FROM_GATEWAY_CORE,
            })),
            { group: ['**/apps/**'], message: NO_APPS_FROM_GATEWAY_CORE },
          ],
        },
      ],
    },
  },

  // `packages/client` (0.0.32, docs/19) is the client's logic shared by the web and the phone:
  // no `apps/`, no database and nothing server-only. No DOM either, but that's its tsconfig's
  // job (no `DOM` lib): what the browser gives comes through its adapter (platform.ts).
  {
    files: ['packages/client/src/**/*.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            ...appPackages.map((name) => ({
              group: [name, `${name}/*`],
              message: NO_CLIENT_IMPORTS,
            })),
            { group: ['**/apps/**'], message: NO_CLIENT_IMPORTS },
            ...NO_DB_PATTERNS.map((pattern) => ({ ...pattern, message: NO_CLIENT_IMPORTS })),
            {
              group: ['@klang/shared/env', '@klang/shared/server-only'],
              message: NO_CLIENT_IMPORTS,
            },
          ],
        },
      ],
    },
  },

  // User content (docs/09): no HTML is rendered as is. Today there isn't a
  // single `dangerouslySetInnerHTML` (messages are split into React nodes), and the rule
  // makes the first one ever needed go through the common sanitizer, with its
  // `eslint-disable` justified, instead of slipping through a review.
  {
    files: ['apps/**/*.tsx', 'packages/ui/**/*.tsx'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
          message: 'No dangerouslySetInnerHTML without the common sanitizer (docs/09).',
        },
      ],
    },
  },

  {
    files: [
      'apps/web/**/*.{ts,tsx}',
      'apps/desktop/**/*.ts',
      'apps/mobile/**/*.{ts,tsx}',
      'apps/admin/**/*.{ts,tsx}',
      'apps/landing/**/*.ts',
      'apps/docs/**/*.ts',
      // The image proxy's Worker (0.0.25) runs on Cloudflare: no database there either.
      'apps/image-proxy/**/*.ts',
      // The compatible CDN's Worker (0.0.27), on Cloudflare too.
      'apps/media-cdn/**/*.ts',
    ],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        { patterns: NO_DB_PATTERNS, paths: [NO_RAW_TRANS] },
      ],
    },
  },

  // The one place allowed to use the plain `Trans`: the wrapper that escapes its values.
  {
    files: ['apps/web/src/i18n/safe-trans.tsx', 'apps/admin/src/i18n/safe-trans.tsx'],
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', { patterns: NO_DB_PATTERNS }],
    },
  },

  // Entry points and scripts: here, writing to the console is the behavior.
  {
    files: ['**/src/seed.ts', '**/src/migrate.ts', '**/src/index.ts'],
    rules: { 'no-console': 'off' },
  },

  // Config files: outside the TypeScript program, with no type-aware rules.
  {
    files: ['**/*.config.{js,ts,mjs}', 'eslint.config.js'],
    extends: [tseslint.configs.disableTypeChecked],
  },

  // Metro's config in the mobile app: CommonJS run by Node, as Expo expects it.
  {
    files: ['apps/mobile/metro.config.js'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: { require: 'readonly', module: 'writable', __dirname: 'readonly' },
    },
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },

  // The scripts the web serves as they are, uncompiled (`public/apariencia.js`, which runs
  // before the app): plain old browser JavaScript, with no types or modules.
  {
    files: ['apps/*/public/**/*.js'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: {
      sourceType: 'script',
      globals: { window: 'readonly', document: 'readonly' },
    },
    rules: { 'no-var': 'off' },
  },

  prettier,
);
