/**
 * Sentry in the browser (docs/01, observability).
 *
 * Without `VITE_SENTRY_DSN` it does **nothing**: the SDK goes in its own chunk and isn't
 * even downloaded. With a DSN, it loads after the app has painted, so as not to take a
 * single millisecond from startup; what fails before is lost, and that's an
 * acceptable price.
 *
 * No message content nor emails: the SDK collects the minimum and `scrubEvent`
 * (@klang/shared) removes the rest before sending. No Session Replay: it would record the
 * whole screen, conversations included.
 */
import { scrubEvent, scrubBreadcrumb, minimalDataCollection } from '@klang/shared';

import { SENTRY_DSN, SENTRY_ENVIRONMENT } from './env.js';

let capture: ((error: unknown) => void) | null = null;
/** What fails while the SDK is still downloading. */
const pending: unknown[] = [];

export function initSentry(): void {
  if (!SENTRY_DSN) return;
  const dsn = SENTRY_DSN;

  void import('@sentry/react').then((Sentry) => {
    Sentry.init({
      dsn,
      environment: SENTRY_ENVIRONMENT ?? import.meta.env.MODE,
      dataCollection: minimalDataCollection(),
      initialScope: { tags: { service: 'admin' } },
      beforeSend: (event) => scrubEvent(event),
      beforeBreadcrumb: (breadcrumb) => scrubBreadcrumb(breadcrumb),
    });
    capture = (error) => {
      Sentry.captureException(error);
    };
    for (const error of pending.splice(0)) capture(error);
  });
}

/** An error from React (or anyone) that has to be reported. */
export function reportError(error: unknown): void {
  if (!SENTRY_DSN) return;
  if (capture) capture(error);
  else if (pending.length < 20) pending.push(error);
}
