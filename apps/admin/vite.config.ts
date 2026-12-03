import { fileURLToPath } from 'node:url';

import {
  adminCsp,
  cspToString,
  headersFile,
  runtimeConfigTag,
  SELF_PLACEHOLDER_HOSTS,
  selfRuntimeConfig,
} from '@klang/shared';
import { loadEnv, selfWebEnvSchema, webEnvSchema } from '@klang/shared/env';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv as readDotEnvFiles, type Plugin } from 'vite';

// The .env lives at the monorepo root, as for the web.
const envDir = fileURLToPath(new URL('../../', import.meta.url));

/**
 * The build's security headers, as in the web (docs/09): the CSP in `<meta>` and in
 * `_headers`. The panel does less than the web —no voice, no GIFs, no wasm— and its policy
 * is shorter. Only in the build: in development Vite needs inline scripts and `eval`.
 *
 * For any domain (a self build without `VITE_API_URL`, 0.0.30, docs/14;
 * packages/shared/src/self-runtime.ts), the policy carries the placeholder hosts the kit's
 * container swaps when it starts, and `index.html` the runtime config the panel reads before it
 * starts (where the API and the web are), as in the web.
 */
function securityHeaders(env: Record<string, string>, anyDomain: boolean): Plugin {
  if (!anyDomain && !env['R2_PUBLIC_BASE_URL']) {
    throw new Error('The panel build needs R2_PUBLIC_BASE_URL for its policy (docs/09).');
  }
  const policy = anyDomain
    ? adminCsp({
        api: `https://${SELF_PLACEHOLDER_HOSTS.app}`,
        attachments: `https://${SELF_PLACEHOLDER_HOSTS.files}`,
      })
    : adminCsp({
        api: env['VITE_API_URL'] ?? '',
        attachments: env['R2_PUBLIC_BASE_URL'] ?? '',
        sentryDsn: env['VITE_SENTRY_DSN'] || undefined,
      });
  return {
    name: 'klang:security-headers',
    apply: 'build',
    // After the `charset` and before any script: the `<meta>` covers what follows it.
    transformIndexHtml: (html) => {
      const withPolicy = html.replace(
        /<meta charset="UTF-8" \/>/,
        (charset) =>
          `${charset}\n    <meta http-equiv="Content-Security-Policy" content="${cspToString(policy, { meta: true })}" />`,
      );
      return anyDomain
        ? withPolicy.replace('</head>', `    ${runtimeConfigTag(selfRuntimeConfig())}\n  </head>`)
        : withPolicy;
    },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: '_headers',
        source: headersFile(
          policy,
          'camera=(), microphone=(), display-capture=(), geolocation=(), payment=(), usb=()',
        ),
      });
    },
  };
}

/**
 * The staff panel (fase 6): a separate app, on its own origin (and in production on its
 * own subdomain), so that a failure in everyone's app doesn't reach here.
 */
export default defineConfig(({ mode, command }) => {
  // As in the web (apps/web/vite.config.ts): the .env's `NODE_ENV=development` is the API's
  // and the gateway's, and in a build Vite would take it as a "development build".
  if (command === 'build' && mode === 'production') process.env['VITE_USER_NODE_ENV'] = '';

  // The edition, as the web reads it: a self build without an API URL is for any domain.
  const edition = readDotEnvFiles(mode, envDir, ['KLANG_EDITION'])['KLANG_EDITION'] ?? 'cloud';
  const viteEnv = { ...process.env, ...readDotEnvFiles(mode, envDir, 'VITE_') };
  const anyDomain = edition === 'self' && !viteEnv['VITE_API_URL'];
  loadEnv(anyDomain ? selfWebEnvSchema : webEnvSchema, viteEnv);

  const security =
    command === 'build'
      ? [securityHeaders(readDotEnvFiles(mode, envDir, ['VITE_', 'R2_PUBLIC_BASE_URL']), anyDomain)]
      : [];

  return {
    envDir,
    define: { __KLANG_ANY_DOMAIN__: JSON.stringify(anyDomain) },
    plugins: [react(), tailwindcss(), ...security],
    server: { port: 5174, strictPort: true },
    // Source maps for Sentry (docs/10, step 10), without the comment that announces them: they aren't published.
    build: { sourcemap: 'hidden' },
  };
});
