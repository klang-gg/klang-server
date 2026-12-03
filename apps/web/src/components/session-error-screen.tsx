/**
 * What's shown when we couldn't find out who you are: there's no session, but we don't know
 * that there isn't one either (a 401 is the sign-in screen, not this one).
 *
 * Before this, a failure of `/users/@me` left the screen black and the app requested the
 * session in a loop (lib/session.ts). Now it says what happened, in plain words, and offers a
 * single thing: trying again. No apologising and no codes up front; the HTTP status goes
 * below, small, for whoever has to tell us about it.
 */
import { Button } from '@klang/ui';
import { ServerCrash, WifiOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { ApiRequestError } from '../lib/api.js';

// The values are i18n keys under `startupFailed`.
type Reason = 'noNetwork' | 'limit' | 'failed';

function reasonOf(error: unknown): Reason {
  if (error instanceof ApiRequestError) {
    if (error.status === 0) return 'noNetwork';
    if (error.status === 429) return 'limit';
  }
  return 'failed';
}

export function SessionErrorScreen({
  error,
  busy,
  onRetry,
}: {
  readonly error: unknown;
  readonly busy: boolean;
  readonly onRetry: () => void;
}) {
  const { t } = useTranslation('common');
  const reason = reasonOf(error);
  const status = error instanceof ApiRequestError && error.status > 0 ? error.status : null;
  const Icon = reason === 'noNetwork' ? WifiOff : ServerCrash;

  return (
    <main className="flex min-h-dvh items-center justify-center bg-surface-ground p-4 text-primary">
      <section
        aria-labelledby="session-error-title"
        className="flex w-full max-w-md animate-[rise-in_420ms_var(--ease-out)_both] flex-col gap-6 rounded-card bg-surface-base p-7 shadow-overlay"
      >
        <span className="flex size-12 items-center justify-center rounded-card bg-surface-raised text-secondary ring-1 ring-inset ring-line">
          <Icon aria-hidden="true" className="size-6" />
        </span>
        <div className="flex flex-col gap-2">
          <h1 id="session-error-title" className="text-2xl font-semibold text-balance">
            {t('startupFailed.title')}
          </h1>
          <p className="text-base text-secondary text-pretty">{t(`startupFailed.${reason}`)}</p>
          {status === null ? null : (
            <p className="text-sm text-muted">{t('startupFailed.status', { status })}</p>
          )}
        </div>
        <Button size="lg" disabled={busy} onClick={onRetry}>
          {busy ? t('startupFailed.retrying') : t('actions.retry')}
        </Button>
      </section>
    </main>
  );
}
