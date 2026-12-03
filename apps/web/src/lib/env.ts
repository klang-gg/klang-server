import { readRuntimeConfig } from '@klang/shared';

/**
 * A self build for any domain (0.0.30, docs/14; packages/shared/src/self-runtime.ts): the
 * self-hosting kit's image. The API and the gateway are the page's own origin, and the files and
 * the voice server come from the runtime config in `index.html`. False in every other build.
 */
const ANY_DOMAIN = typeof __KLANG_ANY_DOMAIN__ === 'boolean' && __KLANG_ANY_DOMAIN__;
const runtime = ANY_DOMAIN ? readRuntimeConfig() : {};

/**
 * Variables that Vite injects into the bundle. They're validated in `vite.config.ts` when
 * building, so here it's already known that they exist.
 */
export const API_URL = ANY_DOMAIN
  ? window.location.origin
  : (import.meta.env['VITE_API_URL'] as string);
export const GATEWAY_URL = ANY_DOMAIN
  ? `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/gateway/?v=1&encoding=json`
  : (import.meta.env['VITE_GATEWAY_URL'] as string);

/** Sentry (optional): without a DSN nothing is downloaded or started (lib/sentry.ts). */
export const SENTRY_DSN = import.meta.env['VITE_SENTRY_DSN'] as string | undefined;
export const SENTRY_ENVIRONMENT = import.meta.env['VITE_SENTRY_ENVIRONMENT'] as string | undefined;

/**
 * Stripe's publishable key (0.0.29, docs/06), for the payment's card fields. Public. Optional:
 * without it, the payment form can't be shown.
 */
export const STRIPE_PUBLISHABLE_KEY = import.meta.env['VITE_STRIPE_PUBLISHABLE_KEY'] as
  string | undefined;

/**
 * The storage's public base (`R2_PUBLIC_BASE_URL`), which `vite.config.ts` puts in the
 * bundle: with it and the id a server emoji's URL is built. Empty in the unit tests, which
 * don't go through Vite.
 */
export const CDN_URL: string =
  runtime.cdn ?? (typeof __KLANG_CDN__ === 'string' ? __KLANG_CDN__ : '');

/**
 * The voice server (`LIVEKIT_URL`), which `vite.config.ts` puts in the bundle: to warm up the
 * connection before asking for the token (docs/05, joining voice). It isn't a secret: it's
 * already in the CSP. Empty in the unit tests.
 */
export const LIVEKIT_URL: string =
  runtime.livekit ?? (typeof __KLANG_LIVEKIT__ === 'string' ? __KLANG_LIVEKIT__ : '');

/**
 * Klang's version, a single one for everything (docs/13, versions): the root package.json
 * `version`, which `vite.config.ts` puts in the bundle. In the unit tests, which don't go
 * through Vite, `dev`.
 */
export const VERSION: string = typeof __KLANG_VERSION__ === 'string' ? __KLANG_VERSION__ : 'dev';

/** The landing (`LANDING_ORIGIN`; in production, https://klang.gg), without a trailing slash. */
export const LANDING_URL: string = (
  typeof __KLANG_LANDING__ === 'string' ? __KLANG_LANDING__ : 'https://klang.gg'
).replace(/\/$/, '');
