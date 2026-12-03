/**
 * Sentry in the gateway (docs/01, observability).
 *
 * Without `SENTRY_DSN` it does **nothing**: the SDK isn't even imported. With a DSN, it
 * reports the failures that are already logged as errors (fanning out an event, rebuilding
 * a view, voice) and whatever escapes entirely. No payloads and no ids of anything: only the
 * error and where it happened, cleaned with `scrubEvent` (@klang/shared). No traces per
 * message: the fanout is the hot path and not a single microsecond is added to it.
 */
import { scrubEvent, scrubBreadcrumb, minimalDataCollection } from '@klang/shared';

import { env } from './env.js';

// The tag keys (`servicio`, `donde`) and their values are what Sentry already has indexed:
// they stay as they are.
let capture: (error: unknown, where: string) => void = () => undefined;

export async function initSentry(): Promise<void> {
  if (env.SENTRY_DSN === undefined) return;

  const Sentry = await import('@sentry/node');
  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT ?? env.NODE_ENV,
    dataCollection: minimalDataCollection(),
    tracesSampleRate: env.SENTRY_TRACES_SAMPLE_RATE,
    initialScope: { tags: { service: 'gateway' } },
    beforeSend: (event) => scrubEvent(event),
    beforeSendTransaction: (event) => scrubEvent(event),
    beforeBreadcrumb: (breadcrumb) => scrubBreadcrumb(breadcrumb),
  });
  capture = (error, where) => {
    Sentry.captureException(error, { tags: { where } });
  };
}

/** A failure of ours: to Sentry if it's set up. `where` is a fixed label, with no data. */
export function captureError(error: unknown, where: string): void {
  capture(error, where);
}
