/**
 * What someone who receives a staff decision sees (phase 6, docs/07): why, until when and
 * how to appeal. And the notice to whoever reported about how their report ended up.
 */
import type { DecisionNotice, SanctionNotice } from '@klang/shared';
import { Button, DecisionNoticeView } from '@klang/ui';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ShieldAlert, TriangleAlert } from 'lucide-react';
import { useState, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { ApiRequestError, api } from '../lib/api.js';
import { authClient } from '../lib/auth-client.js';
import { onWarningAcknowledged, usePlatformModeration } from '../lib/platform-moderation.js';

import { AppealForm, DecisionIcon } from './decision-notice.js';

/** Day, month in letters, year and time: when it was decided and until when it lasts. */
const WITH_TIME: Intl.DateTimeFormatOptions = {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
};

function Appeal({ sanction }: { readonly sanction: SanctionNotice }) {
  const { t } = useTranslation('moderation');
  const [text, setText] = useState('');
  const appeal = useMutation({
    mutationFn: () => api.post('/api/v1/users/@me/sanction/appeal', { text: text.trim() }),
  });

  if (sanction.appealed || appeal.isSuccess) {
    return <p className="text-sm text-secondary">{t('appeal.appealed')}</p>;
  }

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    appeal.mutate();
  };

  return (
    <form onSubmit={submit} aria-label={t('appeal.form')} className="flex flex-col gap-2">
      <label className="flex flex-col gap-1.5">
        <span className="text-sm font-medium text-secondary">{t('appeal.question')}</span>
        <textarea
          value={text}
          maxLength={2000}
          rows={4}
          placeholder={t('appeal.placeholder')}
          onChange={(event) => {
            setText(event.target.value);
          }}
          className="resize-none rounded-ui bg-surface-ground px-3 py-2 text-lg text-primary outline-none ring-1 ring-inset ring-line placeholder:text-muted focus-visible:ring-2 focus-visible:ring-accent-hover sm:text-base"
        />
      </label>
      {appeal.error ? (
        <p role="alert" className="text-sm text-danger-text">
          {appeal.error instanceof ApiRequestError ? appeal.error.message : t('appeal.failed')}
        </p>
      ) : null}
      <Button
        type="submit"
        className="self-end"
        disabled={text.trim().length < 10 || appeal.isPending}
      >
        {t('appeal.send')}
      </Button>
    </form>
  );
}

/**
 * The screen of someone who can't get in. It takes everything: without a valid session
 * there's no app to show behind it. If the sanction is gone (it expired or was lifted), it
 * says so and goes back.
 */
export function SanctionScreen() {
  const { t } = useTranslation(['moderation', 'decisions']);
  const f = useFormatter();
  const sanction = useQuery({
    queryKey: ['my-sanction'],
    // From 0.0.22 the `DecisionNotice`, with the composed notice (docs/03).
    queryFn: () =>
      api.get<(SanctionNotice & Partial<DecisionNotice>) | null>('/api/v1/users/@me/sanction'),
    retry: false,
  });
  const signOut = useMutation({
    mutationFn: () => authClient.signOut(),
    onSettled: () => {
      window.location.assign('/');
    },
  });

  const decision = sanction.data;
  if (decision?.notice) {
    return (
      <main
        data-sanction-screen={decision.type}
        className="flex min-h-dvh justify-center overflow-y-auto bg-surface-ground px-4 pb-10 pt-[8vh] text-primary max-sm:pt-4"
      >
        <section
          aria-labelledby="sanction-title"
          className="flex h-fit w-full max-w-xl flex-col gap-6 rounded-overlay bg-surface-base p-7 shadow-raised max-sm:p-5"
        >
          <p className="flex items-center gap-3 text-sm font-medium text-muted">
            <DecisionIcon type={decision.type} size="sm" />
            {t('decisions:notice.from')}
          </p>
          <DecisionNoticeView
            notice={decision.notice}
            titleId="sanction-title"
            statementLabel={t('decisions:notice.statement')}
            appealSlot={
              <AppealForm
                decisionId={decision.id}
                appealed={decision.appealed}
                path="/api/v1/users/@me/sanction/appeal"
              />
            }
          />
          <Button
            variant="ghost"
            className="self-start"
            disabled={signOut.isPending}
            onClick={() => {
              signOut.mutate();
            }}
          >
            {t('sanction.logOut')}
          </Button>
        </section>
      </main>
    );
  }

  return (
    <main className="flex min-h-dvh items-center justify-center bg-surface-ground p-4 text-primary">
      <section
        aria-labelledby="sanction-title"
        className="flex w-full max-w-md flex-col gap-5 rounded-card bg-surface-base p-6 shadow-overlay"
      >
        <ShieldAlert aria-hidden="true" className="size-8 text-danger-text" />
        {sanction.isPending ? null : sanction.data ? (
          <>
            <div className="flex flex-col gap-1">
              <h1 id="sanction-title" className="text-xl font-semibold">
                {sanction.data.type === 'ban' ? t('sanction.banned') : t('sanction.suspended')}
              </h1>
              <p className="text-sm text-muted">
                {sanction.data.expiresAt
                  ? t('sanction.whenAndUntil', {
                      type: t(`sanctions.${sanction.data.type}`),
                      from: f.date(sanction.data.createdAt, WITH_TIME),
                      until: f.date(sanction.data.expiresAt, WITH_TIME),
                    })
                  : t('sanction.when', {
                      type: t(`sanctions.${sanction.data.type}`),
                      from: f.date(sanction.data.createdAt, WITH_TIME),
                    })}
              </p>
            </div>
            <div className="flex flex-col gap-1 rounded-ui bg-surface-raised p-3">
              <p className="text-xs font-medium text-muted">{t('sanction.reason')}</p>
              <p className="whitespace-pre-wrap text-base">{sanction.data.reason}</p>
            </div>
            <Appeal sanction={sanction.data} />
          </>
        ) : (
          <>
            <h1 id="sanction-title" className="text-xl font-semibold">
              {t('sanction.canComeBack')}
            </h1>
            <p className="text-base text-secondary">{t('sanction.noLongerInEffect')}</p>
            <Button
              onClick={() => {
                window.location.reload();
              }}
            >
              {t('sanction.connect')}
            </Button>
          </>
        )}
        <Button
          variant="ghost"
          className="self-start"
          disabled={signOut.isPending}
          onClick={() => {
            signOut.mutate();
          }}
        >
          {t('sanction.logOut')}
        </Button>
      </section>
    </main>
  );
}

/**
 * A staff warning (docs/00): it doesn't let you go on until you confirm you've read it.
 *
 * It covers the whole app, on top of everything and without unmounting it —a call in
 * progress keeps going—, and it doesn't close with Escape or by clicking outside. It has to
 * look like what it is: something serious, which stays on the account. If you weren't
 * connected when it was issued, it shows up when you come back (it arrives in the READY).
 */
export function WarningScreen() {
  const { t } = useTranslation(['moderation', 'decisions', 'common']);
  const f = useFormatter();
  const warnings = usePlatformModeration((s) => s.warnings);
  const warning = warnings[0];
  const [read, setRead] = useState(false);
  const acknowledge = useMutation({
    mutationFn: (id: string) => api.post(`/api/v1/users/@me/sanctions/${id}/acknowledge`),
    onSuccess: (_, id) => {
      setRead(false);
      onWarningAcknowledged(id);
    },
  });

  if (!warning) return null;

  return (
    <div
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="warning-title"
      aria-describedby="warning-reason"
      className="fixed inset-0 z-[70] flex animate-[fade-in_200ms_var(--ease-out)] items-center justify-center overflow-y-auto bg-surface-ground/95 p-4 text-primary backdrop-blur-md"
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-1 bg-danger"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute left-1/2 top-0 h-[26rem] w-[44rem] -translate-x-1/2 -translate-y-1/2 rounded-full bg-danger opacity-20 blur-[120px]"
      />

      <section className="relative flex w-full max-w-lg animate-[dialog-in_260ms_var(--ease-out)] flex-col gap-6 rounded-card bg-surface-base p-7 shadow-overlay ring-1 ring-danger/40">
        <div className="flex items-start gap-4">
          <span className="flex size-14 shrink-0 items-center justify-center rounded-card bg-danger/15 text-danger-text ring-1 ring-inset ring-danger/40">
            <TriangleAlert aria-hidden="true" className="size-7" strokeWidth={2.25} />
          </span>
          <div className="flex min-w-0 flex-col gap-1">
            <p className="text-xs font-semibold uppercase tracking-wider text-danger-text">
              {warnings.length > 1
                ? t('notice.officialOneOf', { count: warnings.length })
                : t('notice.official')}
            </p>
            <h1 id="warning-title" className="text-2xl font-semibold leading-tight">
              {warning.notice ? warning.notice.title : t('notice.title')}
            </h1>
            <p className="text-sm text-muted">{f.date(warning.createdAt, WITH_TIME)}</p>
          </div>
        </div>

        {warning.notice ? (
          <div id="warning-reason">
            <DecisionNoticeView
              notice={warning.notice}
              showTitle={false}
              statementLabel={t('decisions:notice.statement')}
            />
          </div>
        ) : (
          <>
            <div className="rounded-ui border-l-4 border-danger bg-danger/10 px-4 py-3">
              <p className="text-xs font-semibold uppercase tracking-wider text-danger-text">
                {t('notice.reason')}
              </p>
              <p id="warning-reason" className="mt-1 whitespace-pre-wrap text-lg leading-snug">
                {warning.reason}
              </p>
            </div>

            <ul className="flex flex-col gap-2 text-base text-secondary">
              <li className="flex gap-2.5">
                <span
                  aria-hidden="true"
                  className="mt-2 size-1.5 shrink-0 rounded-full bg-danger"
                />
                {t('notice.onRecord')}
              </li>
              <li className="flex gap-2.5">
                <span
                  aria-hidden="true"
                  className="mt-2 size-1.5 shrink-0 rounded-full bg-danger"
                />
                <span>
                  <SafeTrans
                    t={t}
                    i18nKey="notice.ifItHappensAgain"
                    components={{ strong: <strong className="text-primary" /> }}
                  />
                </span>
              </li>
              <li className="flex gap-2.5">
                <span
                  aria-hidden="true"
                  className="mt-2 size-1.5 shrink-0 rounded-full bg-danger"
                />
                {t('notice.cannotAppeal')}
              </li>
            </ul>
          </>
        )}

        <div className="flex flex-col gap-4 border-t border-line pt-5">
          <label className="flex cursor-pointer items-start gap-3 text-base">
            <input
              type="checkbox"
              autoFocus
              checked={read}
              onChange={(event) => {
                setRead(event.target.checked);
              }}
              className="mt-1 size-4 shrink-0 cursor-pointer accent-danger"
            />
            {t('notice.read')}
          </label>
          {acknowledge.error ? (
            <p role="alert" className="text-sm text-danger-text">
              {acknowledge.error instanceof ApiRequestError
                ? acknowledge.error.message
                : t('notice.failed')}
            </p>
          ) : null}
          <Button
            variant="danger"
            size="lg"
            className="w-full"
            disabled={!read || acknowledge.isPending}
            onClick={() => {
              acknowledge.mutate(warning.id);
            }}
          >
            {t('common:actions.continue')}
          </Button>
        </div>
      </section>
    </div>
  );
}
