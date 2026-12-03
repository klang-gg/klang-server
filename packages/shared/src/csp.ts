/**
 * Content Security Policy (CSP) of the web and the panel (docs/09).
 *
 * It's built at build time, with each deployment's real origins, and it travels in two
 * ways: in `_headers` (Cloudflare Workers, docs/10) with everything, and as a `<meta>` in
 * `index.html` for any other place it's served from. The `<meta>` doesn't support
 * `frame-ancestors`, so that directive only goes in the header.
 *
 * In development it isn't applied: Vite injects inline scripts and hot-reloads with
 * `eval`, and a strict CSP would break it without protecting anything.
 */

import { COVER_ORIGIN } from './games.js';
import { PLAYER_ORIGINS } from './links.js';

export interface WebOrigins {
  /** `VITE_API_URL`. */
  readonly api: string;
  /** `VITE_GATEWAY_URL` (ws o wss). */
  readonly gateway: string;
  /** `R2_PUBLIC_BASE_URL`: avatars, icons and attachments. */
  readonly attachments: string;
  /**
   * `R2_ENDPOINT`: where the browser uploads to with the signed URL (the bucket's S3 API).
   * In development it's the same host as `adjuntos` (MinIO); on R2 it isn't: reads come
   * from `cdn.klangcdn.com` and uploads go to `<account>.r2.cloudflarestorage.com`.
   */
  readonly uploads?: string | undefined;
  /** `LIVEKIT_URL` (ws or wss): voice signalling, and its https twin. */
  readonly livekit: string;
  /** Sentry's DSN, if there is one: errors are sent to its origin. */
  readonly sentryDsn?: string | undefined;
  /**
   * `IMAGE_PROXY_URL`: the image proxy (Klang 0.0.25, `https://img.klangcdn.com`), where the
   * images of other sites come from. With it, `img-src` no longer opens `https:`; without it (a
   * build for an API without the proxy), it does, as before.
   */
  readonly imageProxy?: string | undefined;
  /**
   * Stripe.js and its Elements (0.0.29): only where plans are sold. A self-hosted install's build
   * (`KLANG_EDITION=self`, docs/14) has no billing, so none of Stripe's origins. True by default.
   */
  readonly stripe?: boolean | undefined;
}

export type CspPolicy = Record<string, readonly string[]>;

/** Where GIFs come from (docs/01, KLIPY): a GIF is only painted from there. */
const KLIPY = ['https://klipy.com', 'https://*.klipy.com'];

/** The origin (`scheme://host:port`) of a URL, without the path. */
function originOf(url: string): string {
  return new URL(url).origin;
}

/** The same host over the other protocol: ws ↔ http, wss ↔ https. */
function twin(url: string): string {
  const u = new URL(url);
  const protocol = { 'ws:': 'http:', 'wss:': 'https:', 'http:': 'ws:', 'https:': 'wss:' }[
    u.protocol
  ];
  return protocol === undefined ? u.origin : `${protocol}//${u.host}`;
}

/** The origin Sentry sends the events to: the DSN's host. */
function sentryOrigin(dsn: string): string {
  return originOf(dsn);
}

function unique(list: readonly string[]): string[] {
  return [...new Set(list)];
}

/**
 * The web's (and the desktop's, which loads the published web).
 *
 * - `script-src 'wasm-unsafe-eval'`: noise suppression is WebAssembly (lib/noise.ts), and
 *   compiling wasm requires it. It doesn't open JavaScript `eval`. Its AudioWorklet is a file
 *   of the web itself (`'self'`): `script-src` doesn't carry `blob:`.
 * - `style-src 'unsafe-inline'`: Radix (and the virtualised lists) set inline styles and
 *   some primitives insert a `<style>`; without it, dialogs break. A style executes
 *   nothing, and scripts stay closed.
 * - `frame-src` attachments: the viewer shows PDFs in an `<iframe>` of their domain.
 * - Stripe (0.0.29, docs/09): the payment is Klang's dialog with Stripe's Elements in it (the
 *   card fields and the wallet buttons; `@stripe/stripe-js`, downloaded only when paying).
 *   Exactly what Stripe's CSP guide asks for Stripe.js: its script (`script-src`), its frames
 *   and the 3-D Secure one (`hooks.stripe.com`, `frame-src`), its API (`connect-src`) and its
 *   images (`img-src`). Not `checkout.stripe.com` (the embedded Checkout page, gone), nor
 *   Google Maps (only with an Address Element and a key of our own), nor Link's domains (Link
 *   isn't offered, docs/08).
 * - `connect-src` attachments: the viewer reads text ones with `fetch` (as plain text).
 * - `connect-src` uploads: avatars, banners and attachments are uploaded with a signed
 *   `PUT` straight to R2's S3 API, which isn't the domain they're read from.
 * - `img-src` the image proxy (Klang 0.0.25, docs/09): the images of link previews, of the
 *   embeds of webhooks and bots, and a webhook's avatar for one message come from there, never
 *   from their website. Before it, `img-src` carried `https:` (the browser loaded them from
 *   anywhere); it only does now in a build without `IMAGE_PROXY_URL`.
 * - `img-src` images.igdb.com: game covers (docs/02), loaded from IGDB's CDN.
 * - `img-src` KLIPY: the GIFs (and their stills) come from its CDN.
 * - `frame-src` YouTube (without cookies) and Vimeo: a preview's player, which is only
 *   mounted when you press play. Their origins, and no others.
 * - `worker-src 'self'`: the worker for the calls' end-to-end encryption
 *   (`livekit-client/e2ee-worker`, docs/05), which Vite emits as a file in `assets/`.
 */
/** Stripe's origins for Stripe.js and its Elements (https://docs.stripe.com/security/guide). */
const STRIPE = {
  script: ['https://js.stripe.com', 'https://*.js.stripe.com'],
  frame: ['https://js.stripe.com', 'https://*.js.stripe.com', 'https://hooks.stripe.com'],
  connect: ['https://api.stripe.com'],
  img: ['https://*.stripe.com'],
} as const;

const NO_STRIPE = { script: [], frame: [], connect: [], img: [] } as const;

export function webCsp(o: WebOrigins): CspPolicy {
  const attachments = originOf(o.attachments);
  const stripe = o.stripe === false ? NO_STRIPE : STRIPE;
  return {
    'default-src': ["'self'"],
    'script-src': ["'self'", "'wasm-unsafe-eval'", ...stripe.script],
    'style-src': ["'self'", "'unsafe-inline'"],
    'img-src': [
      "'self'",
      'data:',
      'blob:',
      ...(o.imageProxy === undefined ? ['https:'] : [originOf(o.imageProxy)]),
      attachments,
      ...KLIPY,
      COVER_ORIGIN,
      ...stripe.img,
    ],
    'media-src': ["'self'", 'blob:', attachments, ...KLIPY],
    'font-src': ["'self'", 'data:'],
    'connect-src': unique([
      "'self'",
      originOf(o.api),
      originOf(o.gateway),
      originOf(o.livekit),
      twin(o.livekit),
      attachments,
      ...(o.uploads === undefined ? [] : [originOf(o.uploads)]),
      ...(o.sentryDsn === undefined ? [] : [sentryOrigin(o.sentryDsn)]),
      ...stripe.connect,
    ]),
    'frame-src': [attachments, ...stripe.frame, ...PLAYER_ORIGINS],
    'worker-src': ["'self'", 'blob:'],
    'manifest-src': ["'self'"],
    'object-src': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'self'"],
    'frame-ancestors': ["'none'"],
  };
}

/**
 * The staff panel's: shorter, because it does less (no voice, no GIFs, no wasm).
 * `img-src` images.igdb.com: the covers of the game catalogue (the "Games" section).
 */
export function adminCsp(o: Omit<WebOrigins, 'gateway' | 'livekit'>): CspPolicy {
  const attachments = originOf(o.attachments);
  return {
    'default-src': ["'self'"],
    'script-src': ["'self'"],
    'style-src': ["'self'", "'unsafe-inline'"],
    'img-src': ["'self'", 'data:', attachments, COVER_ORIGIN],
    'media-src': ["'self'", attachments],
    'font-src': ["'self'", 'data:'],
    'connect-src': unique([
      "'self'",
      originOf(o.api),
      ...(o.sentryDsn === undefined ? [] : [sentryOrigin(o.sentryDsn)]),
    ]),
    'frame-src': ["'none'"],
    'worker-src': ["'none'"],
    'object-src': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'self'"],
    'frame-ancestors': ["'none'"],
  };
}

/** The directives a `<meta>` doesn't support: the browser ignores them and warns. */
const HEADER_ONLY = new Set(['frame-ancestors', 'report-uri', 'sandbox']);

export function cspToString(policy: CspPolicy, options: { meta?: boolean } = {}): string {
  return Object.entries(policy)
    .filter(([directive]) => options.meta !== true || !HEADER_ONLY.has(directive))
    .map(([directive, sources]) => `${directive} ${sources.join(' ')}`)
    .join('; ');
}

/**
 * Cloudflare's `_headers` file (Workers with static assets, docs/10) for the whole site:
 * the CSP and the rest of the security headers, and the cache of what carries a hash.
 * `permissions` is the Permissions-Policy (the web uses camera, microphone and screen; the
 * panel, nothing).
 */
export function headersFile(policy: CspPolicy, permissions: string): string {
  return [
    '/*',
    `  Content-Security-Policy: ${cspToString(policy)}`,
    '  X-Content-Type-Options: nosniff',
    '  X-Frame-Options: DENY',
    '  Referrer-Policy: strict-origin-when-cross-origin',
    '  Cross-Origin-Opener-Policy: same-origin',
    `  Permissions-Policy: ${permissions}`,
    '  Strict-Transport-Security: max-age=63072000; includeSubDomains',
    // What's in `assets/` carries the content hash in its name: it never changes, and the
    // browser doesn't have to ask again. Without this, Cloudflare serves it with
    // `max-age=0, must-revalidate` and every startup revalidates all the chunks.
    '/assets/*',
    '  Cache-Control: public, max-age=31536000, immutable',
    '',
  ].join('\n');
}
