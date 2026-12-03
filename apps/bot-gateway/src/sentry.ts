/**
 * Sentry in the bot gateway, as in the people's one (apps/gateway/src/sentry.ts): without
 * `SENTRY_DSN` the SDK isn't even imported. Only the error and where it happened, never a
 * payload, a token or an id.
 */
import { minimalDataCollection, scrubBreadcrumb, scrubEvent } from '@klang/shared';

import { env } from './env.js';

let capture: (error: unknown, where: string) => void = () => undefined;

export async function initSentry(): Promise<void> {
  if (env.SENTRY_DSN === undefined) return;

  const Sentry = await import('@sentry/node');
  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT ?? env.NODE_ENV,
    dataCollection: minimalDataCollection(),
    tracesSampleRate: env.SENTRY_TRACES_SAMPLE_RATE,
    initialScope: { tags: { service: 'bot-gateway' } },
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
