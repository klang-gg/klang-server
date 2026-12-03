/**
 * Sentry in the API (docs/01, observability).
 *
 * Without `SENTRY_DSN` it does **nothing**: the SDK isn't even imported, since it brings
 * half of OpenTelemetry along and slows startup. With a DSN, it reports what really is our
 * fault (the 500s, from errors.ts) and whatever escapes entirely (uncaught exceptions and
 * promises, which the SDK already watches). What goes out is scrubbed of people's data
 * (`scrubEvent`, @klang/shared).
 */
import { scrubEvent, scrubBreadcrumb, minimalDataCollection } from '@klang/shared';

import { env } from './env.js';

let capture: (error: unknown, context?: Record<string, string>) => void = () => undefined;

export async function initSentry(): Promise<void> {
  if (env.SENTRY_DSN === undefined) return;

  const Sentry = await import('@sentry/node');
  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT ?? env.NODE_ENV,
    // No IPs, no cookies, no bodies: what isn't collected doesn't have to be deleted later.
    dataCollection: minimalDataCollection(),
    tracesSampleRate: env.SENTRY_TRACES_SAMPLE_RATE,
    initialScope: { tags: { service: 'api' } },
    beforeSend: (event) => scrubEvent(event),
    beforeSendTransaction: (event) => scrubEvent(event),
    beforeBreadcrumb: (breadcrumb) => scrubBreadcrumb(breadcrumb),
  });
  capture = (error, context) => {
    Sentry.captureException(error, context === undefined ? undefined : { tags: context });
  };
}

/** One of our failures: to Sentry if it's set up. `context` goes as tags (no data). */
export function reportError(error: unknown, context?: Record<string, string>): void {
  capture(error, context);
}
