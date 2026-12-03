/**
 * "Klang needs to update" (docs/08, forced update): the whole window, when
 * the desktop app is below `MIN_DESKTOP_VERSION`. main.tsx paints it instead of the router, so
 * nothing else of the app exists behind it: no session, no gateway, no route to reach.
 *
 * It follows the app's own updater (the same states as Settings › Desktop): it asks for a
 * check when it appears, shows the download with its percent and, once downloaded, the restart
 * button. If the app can't update by itself (it failed, it says it's up to date, or it says
 * nothing for a while), the way out is downloading it again from the landing.
 */
import { MIN_DESKTOP_VERSION, platform } from '@klang/shared';
import { Button } from '@klang/ui';
import { Download } from '@klang/ui/icons';
import { CircleAlert, CircleCheck, LoaderCircle, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  canCheckForUpdates,
  checkForUpdates,
  installUpdate,
  notifyLoaded,
  useAppUpdate,
} from '../lib/desktop.js';
import { downloadsUrl } from '../lib/download-app.js';
import { STALL_MS, forcedUpdatePhase } from '../lib/forced-update.js';

import { BrandMark } from './auth-card.js';
import { TitleBar } from './title-bar.js';

const desktop = platform.desktop();

export function ForcedUpdateScreen() {
  const { t, i18n } = useTranslation(['people', 'common']);
  const status = useAppUpdate((s) => s.status);
  const [stalled, setStalled] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const phase = forcedUpdatePhase(status, stalled);

  const heading = useRef<HTMLHeadingElement>(null);
  const restart = useRef<HTMLButtonElement>(null);
  const download = useRef<HTMLAnchorElement>(null);

  // Nothing to wait for: the desktop's loading screen can go as soon as this is on screen.
  useEffect(() => {
    notifyLoaded();
  }, []);

  // A check on appearing (and on "Try again"): it also repeats a download already on its way
  // or finished, which happened before this page was listening. Without news in a while, the
  // download by hand.
  useEffect(() => {
    checkForUpdates();
    const timer = window.setTimeout(() => {
      setStalled(true);
    }, STALL_MS);
    return () => {
      window.clearTimeout(timer);
    };
  }, [attempt]);

  // The focus goes where the next step is: the title while waiting, then the button.
  useEffect(() => {
    const target =
      phase === 'ready' ? restart.current : phase === 'manual' ? download.current : heading.current;
    target?.focus();
  }, [phase]);

  const percent = status?.status === 'downloading' ? status.percent : 0;
  // One live region, always mounted, whose text changes: one inserted already with its text
  // (as the manual notice was) isn't announced by many screen readers. Without the percent,
  // which the progress bar carries, so it isn't read out at every step.
  const statusText =
    phase === 'manual'
      ? t('forcedUpdate.manual')
      : status?.status === 'downloading'
        ? t('forcedUpdate.downloading', { version: status.version })
        : status?.status === 'ready'
          ? t('desktop.ready', { version: status.version })
          : t('forcedUpdate.checking');

  return (
    <div
      data-forced-update={phase}
      className="fixed inset-0 flex flex-col overflow-hidden bg-surface-ground text-primary"
    >
      <TitleBar />
      <main
        aria-labelledby="forced-update-title"
        className="flex min-h-0 flex-1 items-start justify-center overflow-y-auto px-4 pt-[max(1rem,18vh)] pb-4"
      >
        <p role="status" className="sr-only">
          {statusText}
        </p>
        <section className="flex w-full max-w-md animate-[rise-in_420ms_var(--ease-out)_both] flex-col gap-6 rounded-card bg-surface-base p-7 shadow-raised">
          <BrandMark />
          <div className="flex flex-col gap-2">
            <h1
              ref={heading}
              id="forced-update-title"
              tabIndex={-1}
              className="text-2xl font-semibold text-balance outline-none"
            >
              {t('forcedUpdate.title')}
            </h1>
            <p className="text-base text-secondary text-pretty">{t('forcedUpdate.explanation')}</p>
          </div>

          {phase === 'manual' ? (
            <p className="flex gap-2 text-sm text-secondary text-pretty">
              <CircleAlert aria-hidden="true" className="mt-px size-4 shrink-0 text-warning" />
              {t('forcedUpdate.manual')}
            </p>
          ) : (
            <div className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-3 text-sm">
                <span className="flex min-w-0 items-center gap-2 text-secondary">
                  {phase === 'ready' ? (
                    <CircleCheck aria-hidden="true" className="size-4 shrink-0 text-success" />
                  ) : phase === 'downloading' ? (
                    <Download aria-hidden="true" className="size-4 shrink-0 text-muted" />
                  ) : (
                    <LoaderCircle
                      aria-hidden="true"
                      className="size-4 shrink-0 text-muted motion-safe:animate-spin"
                    />
                  )}
                  <span className="truncate">{statusText}</span>
                </span>
                {phase === 'downloading' ? (
                  <span
                    aria-hidden="true"
                    className="shrink-0 font-medium text-primary tabular-nums"
                  >
                    {t('forcedUpdate.percent', { percent })}
                  </span>
                ) : null}
              </div>
              {phase === 'ready' ? null : (
                <div
                  role="progressbar"
                  aria-label={t('forcedUpdate.progress')}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  {...(phase === 'downloading' ? { 'aria-valuenow': percent } : {})}
                  className="h-1.5 overflow-hidden rounded-full bg-surface-raised ring-1 ring-inset ring-line"
                >
                  <div
                    className="h-full rounded-full bg-primary transition-[width] duration-300 ease-out"
                    style={{ width: `${String(percent)}%` }}
                  />
                </div>
              )}
            </div>
          )}

          {phase === 'ready' ? (
            <Button ref={restart} size="lg" onClick={installUpdate}>
              <RefreshCw aria-hidden="true" />
              {t('desktop.restart')}
            </Button>
          ) : phase === 'manual' ? (
            <div className="flex flex-col gap-2">
              <Button asChild size="lg">
                <a
                  ref={download}
                  href={downloadsUrl(i18n.resolvedLanguage ?? i18n.language)}
                  target="_blank"
                  rel="noreferrer"
                >
                  <Download aria-hidden="true" />
                  {t('modifiedClient.download')}
                </a>
              </Button>
              {canCheckForUpdates ? (
                <Button
                  variant="ghost"
                  size="lg"
                  onClick={() => {
                    setStalled(false);
                    setAttempt((n) => n + 1);
                  }}
                >
                  {t('common:actions.retry')}
                </Button>
              ) : null}
            </div>
          ) : null}

          {desktop ? (
            <p className="border-t border-line pt-4 text-sm text-muted tabular-nums">
              {t('forcedUpdate.versions', {
                current: desktop.version,
                minimum: MIN_DESKTOP_VERSION,
              })}
            </p>
          ) : null}
        </section>
      </main>
    </div>
  );
}
