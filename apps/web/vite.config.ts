import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  cspToString,
  headersFile,
  runtimeConfigTag,
  SELF_PLACEHOLDER_HOSTS,
  selfRuntimeConfig,
  webCsp,
  type WebOrigins,
} from '@klang/shared';
import { loadEnv, selfWebEnvSchema, webEnvSchema } from '@klang/shared/env';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv as readDotEnvFiles, type Plugin } from 'vite';

import { EMOJIBASE_LOCALES } from './src/i18n/emojis.js';

// The .env lives at the monorepo root, not inside apps/web.
const envDir = fileURLToPath(new URL('../../', import.meta.url));

/**
 * The emoji data (names and keywords), served from the app itself at
 * `/emojibase/<language>/*.json` instead of from a third-party CDN: we neither depend on it
 * being up nor tell anyone who opens the picker. Those of the app's languages
 * (src/i18n/emojis.ts), which is what the picker asks for: each one only downloads its own.
 */
function emojiData(): Plugin {
  const root = dirname(createRequire(import.meta.url).resolve('emojibase-data/package.json'));
  const files = [...new Set(Object.values(EMOJIBASE_LOCALES))].flatMap((language) => [
    `${language}/data.json`,
    `${language}/messages.json`,
  ]);
  return {
    name: 'klang:emoji-data',
    configureServer(server) {
      server.middlewares.use('/emojibase', (req, res, next) => {
        const filePath = (req.url ?? '').split('?')[0]?.replace(/^\//, '') ?? '';
        if (!files.includes(filePath)) {
          next();
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(readFileSync(join(root, filePath)));
      });
    },
    generateBundle() {
      for (const file of files) {
        this.emitFile({
          type: 'asset',
          fileName: `emojibase/${file}`,
          source: readFileSync(join(root, file)),
        });
      }
    },
  };
}

/**
 * The build's security headers (docs/09): the CSP as a `<meta>` in `index.html` and,
 * with everything else, in `_headers` for Cloudflare Workers (docs/10).
 *
 * Only in the build: in development Vite injects inline scripts and reloads with `eval`.
 * The origins come from the same `.env` the API and the gateway use (`LIVEKIT_URL`,
 * `R2_PUBLIC_BASE_URL`), so there's no second copy to drift out of sync; they're read
 * here, at build time. Only the attachments' public base and the LiveKit URL (to prewarm
 * voice) reach the bundle, through `define`, and they're already public.
 */
function securityHeaders(origins: WebOrigins): Plugin {
  const policy = webCsp(origins);
  return {
    name: 'klang:security-headers',
    apply: 'build',
    // Right after the `charset` (which has to be in the first 1024 bytes) and before any
    // script: a CSP `<meta>` only covers what comes after it.
    transformIndexHtml: (html) =>
      html.replace(
        /<meta charset="UTF-8" \/>/,
        (charset) =>
          `${charset}\n    <meta http-equiv="Content-Security-Policy" content="${cspToString(policy, { meta: true })}" />`,
      ),
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: '_headers',
        source: headersFile(
          policy,
          // Voice, camera and screen belong to the app; nothing else.
          'camera=(self), microphone=(self), display-capture=(self), geolocation=(), payment=(), usb=()',
        ),
      });
    },
  };
}

/**
 * The edition this build is for (0.0.30, docs/14): the same `KLANG_EDITION` the API reads. Unset,
 * Klang Cloud's, as every build before it; anything else that isn't `cloud` or `self` stops the build.
 */
function buildEdition(value: string | undefined): 'cloud' | 'self' {
  if (value === undefined || value === '' || value === 'cloud') return 'cloud';
  if (value === 'self') return 'self';
  throw new Error(`KLANG_EDITION is cloud or self, not ${value} (docs/14).`);
}

/**
 * A self build for any domain (0.0.30, docs/14; packages/shared/src/self-runtime.ts): the
 * self-hosting kit's image. The CSP carries placeholder hosts the container swaps when it
 * starts, and `index.html` the block of runtime config the app reads before it starts.
 */
function anyDomainOrigins(): WebOrigins {
  const app = `https://${SELF_PLACEHOLDER_HOSTS.app}`;
  const files = `https://${SELF_PLACEHOLDER_HOSTS.files}`;
  return {
    api: app,
    gateway: `wss://${SELF_PLACEHOLDER_HOSTS.app}`,
    attachments: files,
    uploads: files,
    livekit: `wss://${SELF_PLACEHOLDER_HOSTS.voice}`,
    // The kit serves the image proxy from the API (`/api/image-proxy`, docs/14).
    imageProxy: `${app}/api/image-proxy`,
    stripe: false,
  };
}

function runtimeConfig(): Plugin {
  return {
    name: 'klang:runtime-config',
    apply: 'build',
    transformIndexHtml: (html) =>
      html.replace(
        '</head>',
        `    ${runtimeConfigTag(selfRuntimeConfig())}
  </head>`,
      ),
  };
}

/** What the CSP needs to know about the deployment. Without it, the build fails. */
function buildOrigins(env: Record<string, string>, edition: 'cloud' | 'self'): WebOrigins {
  const missing = ['LIVEKIT_URL', 'R2_PUBLIC_BASE_URL', 'R2_ENDPOINT'].filter((name) => !env[name]);
  if (missing.length > 0) {
    throw new Error(
      `The web build needs ${missing.join(' and ')} for its content security policy (docs/09).`,
    );
  }
  return {
    api: env['VITE_API_URL'] ?? '',
    gateway: env['VITE_GATEWAY_URL'] ?? '',
    attachments: env['R2_PUBLIC_BASE_URL'] ?? '',
    uploads: env['R2_ENDPOINT'] ?? '',
    livekit: env['LIVEKIT_URL'] ?? '',
    sentryDsn: env['VITE_SENTRY_DSN'] || undefined,
    // The image proxy (0.0.25, docs/09): with it, `img-src` stops opening `https:`. The same
    // variable the API reads; a build without it keeps `https:`, for an API without the proxy.
    imageProxy: env['IMAGE_PROXY_URL'] || undefined,
    // Stripe only where plans are sold (docs/14): a self-hosted install loads nothing of it.
    stripe: edition === 'cloud',
  };
}

export default defineConfig(({ mode, command }) => {
  // The .env's `NODE_ENV=development` is for the API and the gateway, but Vite reads it too,
  // and in a build it takes it as "make a development build": the bundle came out with
  // development React (600 KB more and twice the work when painting). Empty, Vite ignores
  // it silently and its `loadEnv` doesn't pick it up from the .env again. Whoever really
  // wants a development build still gets one with `NODE_ENV=development vite build`.
  if (command === 'build' && mode === 'production') process.env['VITE_USER_NODE_ENV'] = '';

  const edition = buildEdition(readDotEnvFiles(mode, envDir, ['KLANG_EDITION'])['KLANG_EDITION']);
  const viteEnv = { ...process.env, ...readDotEnvFiles(mode, envDir, 'VITE_') };
  // A self build without an API URL is for any domain (above): the API is the page's origin.
  const anyDomain = edition === 'self' && !viteEnv['VITE_API_URL'];
  // Same contract as in api and gateway: if a variable is missing, the process dies
  // naming it instead of starting with `undefined` inside the bundle.
  loadEnv(anyDomain ? selfWebEnvSchema : webEnvSchema, viteEnv);

  const securityPlugins =
    command === 'build'
      ? [
          securityHeaders(
            anyDomain
              ? anyDomainOrigins()
              : buildOrigins(
                  readDotEnvFiles(mode, envDir, [
                    'VITE_',
                    'LIVEKIT_URL',
                    'R2_PUBLIC_BASE_URL',
                    'R2_ENDPOINT',
                    'IMAGE_PROXY_URL',
                  ]),
                  edition,
                ),
          ),
          ...(anyDomain ? [runtimeConfig()] : []),
        ]
      : [];

  // The storage's public base, to build a server emoji's URL from its id (docs/02,
  // server emojis). It's the same one the build's CSP already asks for, so there's
  // no new variable; in development it comes from the .env.
  // For any domain, neither goes in the bundle: they come from the runtime config.
  const cdn = anyDomain
    ? ''
    : (readDotEnvFiles(mode, envDir, ['R2_PUBLIC_BASE_URL'])['R2_PUBLIC_BASE_URL'] ?? '');
  // The voice server, to prewarm the connection when hovering a voice channel
  // (lib/voice.ts). It's already public: it goes in the CSP's `connect-src`.
  const livekit = anyDomain
    ? ''
    : (readDotEnvFiles(mode, envDir, ['LIVEKIT_URL'])['LIVEKIT_URL'] ?? '');
  // Klang's version, a single one for everything (docs/13, versions): the root
  // package.json's. It's shown in Settings.
  const version = (
    JSON.parse(readFileSync(join(envDir, 'package.json'), 'utf8')) as { version: string }
  ).version;
  // The landing, for the download-the-app button (in production, klang.gg).
  const landing =
    readDotEnvFiles(mode, envDir, ['LANDING_ORIGIN'])['LANDING_ORIGIN'] ?? 'https://klang.gg';

  return {
    envDir,
    define: {
      __KLANG_CDN__: JSON.stringify(cdn),
      __KLANG_LIVEKIT__: JSON.stringify(livekit),
      __KLANG_VERSION__: JSON.stringify(version),
      __KLANG_LANDING__: JSON.stringify(landing),
      __KLANG_EDITION__: JSON.stringify(edition),
      __KLANG_ANY_DOMAIN__: JSON.stringify(anyDomain),
    },
    plugins: [react(), tailwindcss(), emojiData(), ...securityPlugins],
    server: { port: 5173, strictPort: true },
    // The 3D pass (@klang/ui, on purchase) arrives with `import()`: in development, Vite
    // discovered its dependencies late and reloaded the page.
    optimizeDeps: { include: ['@klang/ui > three', '@klang/ui > @dimforge/rapier3d-compat'] },
    // Source maps for Sentry (docs/10, step 10), without the comment that announces them: they aren't published.
    build: { sourcemap: 'hidden' },
  };
});
