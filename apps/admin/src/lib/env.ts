import { readRuntimeConfig } from '@klang/shared';

/**
 * A self build for any domain (0.0.30, docs/14; packages/shared/src/self-runtime.ts): where the
 * API and the web are comes from the runtime config in `index.html`. False in every other build.
 */
declare const __KLANG_ANY_DOMAIN__: boolean | undefined;
const ANY_DOMAIN = typeof __KLANG_ANY_DOMAIN__ === 'boolean' && __KLANG_ANY_DOMAIN__;
const runtime = ANY_DOMAIN ? readRuntimeConfig() : {};

/**
 * Variables Vite injects into the bundle. They're validated in `vite.config.ts` at build
 * time, so here they're already known to exist.
 */
export const API_URL = runtime.api ?? (import.meta.env['VITE_API_URL'] as string);
export const GATEWAY_URL = import.meta.env['VITE_GATEWAY_URL'] as string;

/** Sentry (optional): without a DSN nothing is downloaded or started (lib/sentry.ts). */
export const SENTRY_DSN = import.meta.env['VITE_SENTRY_DSN'] as string | undefined;
export const SENTRY_ENVIRONMENT = import.meta.env['VITE_SENTRY_ENVIRONMENT'] as string | undefined;

/**
 * Where the people's app lives, for the beta invite links (fase 9). Optional: without it,
 * the panel copies only the code.
 */
export const WEB_URL = (
  runtime.web ?? (import.meta.env['VITE_WEB_URL'] as string | undefined)
)?.replace(/\/$/, '');
