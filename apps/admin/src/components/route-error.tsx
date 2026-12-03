/**
 * What a route shows when something in it throws while painting (docs/09, render errors),
 * instead of the router's bare default. The panel's frame (its sidebar) stays, so the
 * other sections are one click away; "Try again" loads the route again.
 *
 * The same look as the app's (apps/web, components/route-error.tsx): it says what happened
 * and offers one thing. No error text up front: Sentry already has it.
 */
import { Button } from '@klang/ui';
import { useRouter, type ErrorComponentProps } from '@tanstack/react-router';
import { TriangleAlert } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export function RouteError({ reset }: ErrorComponentProps) {
  const { t } = useTranslation('common');
  const router = useRouter();
  return (
    <main className="flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-y-auto bg-surface-ground p-4 text-primary">
      <section
        aria-labelledby="route-error-title"
        className="flex w-full max-w-md flex-col gap-6 rounded-card bg-surface-base p-7 shadow-overlay"
      >
        <span className="flex size-12 items-center justify-center rounded-card bg-surface-raised text-secondary ring-1 ring-inset ring-line">
          <TriangleAlert aria-hidden="true" className="size-6" />
        </span>
        <div className="flex flex-col gap-2">
          <h1 id="route-error-title" className="text-2xl font-semibold text-balance">
            {t('renderFailed.title')}
          </h1>
          <p className="text-base text-secondary text-pretty">{t('renderFailed.text')}</p>
        </div>
        <Button
          size="lg"
          onClick={() => {
            reset();
            void router.invalidate();
          }}
        >
          {t('renderFailed.retry')}
        </Button>
      </section>
    </main>
  );
}
