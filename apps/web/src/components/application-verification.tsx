/**
 * The Verification tab of an application in the developer portal (Klang 0.0.28, D.10; docs/12,
 * 14.4; docs/08, the portal): where the request stands, what's missing before asking (Q3: a
 * confirmed email, 2FA and a description) and the form, with the two pages and what each
 * privileged intent is for. Unverified, a bot stays in 100 servers; the Klang team reviews it
 * from the panel and the answer comes to the bell. The API decides everything again.
 *
 * One violet on the screen: "Send for review", while the form is there.
 *
 * Verified (Klang 0.0.30), the tab keeps the verified card and, past 100 servers, only the
 * intents the team reviewed work: the owner asks for the review of the others with the same form,
 * without the pages (`intentReviewRequestSchema`). While it waits, or if it's rejected, the bot
 * stays verified.
 */
import {
  UNVERIFIED_BOT_GUILD_LIMIT,
  VERIFICATION_INTENT_REASON_MAX_LENGTH,
  VERIFICATION_INTENT_REASON_MIN_LENGTH,
  VERIFICATION_URL_MAX_LENGTH,
  VERIFIED_BOT_GUILD_LIMIT,
  intentReviewRequestSchema,
  reviewedIntentsOfFlags,
  verificationRequestSchema,
  type Application,
  type ApplicationVerification,
  type VerificationMissing,
  type VerificationRequest,
  type VerificationRequestBody,
} from '@klang/shared';
import { Button, Skeleton, Switch, TextAreaField, TextField, cn } from '@klang/ui';
import { Check } from '@klang/ui/icons';
import { BadgeCheck, CircleAlert, Hourglass, Send } from 'lucide-react';
import { useState, type ReactNode, type SyntheticEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { ApiRequestError } from '../lib/api.js';
import { useRequestVerification, useVerification } from '../lib/applications.js';
import { openSettings } from '../lib/subscription.js';

import { BotTag } from './bot-tag.js';

type Intent = 'guildMembers' | 'messageContent';
const INTENTS: readonly Intent[] = ['guildMembers', 'messageContent'];

/** Where the request stands, in a quiet well (like the beta's request). */
function StatusCard({
  icon,
  tone = 'neutral',
  title,
  children,
}: {
  readonly icon: ReactNode;
  readonly tone?: 'neutral' | 'good' | 'warning';
  readonly title: string;
  readonly children?: ReactNode;
}) {
  return (
    <div
      data-verification-status=""
      className="flex items-start gap-3 rounded-card bg-surface-raised p-4 shadow-raised"
    >
      <span
        className={cn(
          'flex size-8 shrink-0 items-center justify-center rounded-full bg-surface-ground',
          tone === 'good' && 'text-success',
          tone === 'warning' && 'text-warning',
          tone === 'neutral' && 'text-secondary',
        )}
      >
        {icon}
      </span>
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-base font-medium text-primary text-pretty">{title}</p>
        {children}
      </div>
    </div>
  );
}

/** What the account or the application still lacks, with where to fix it. */
function Requirements({
  missing,
  onDescription,
}: {
  readonly missing: readonly VerificationMissing[];
  readonly onDescription: () => void;
}) {
  const { t } = useTranslation('developers');
  const rows: { key: VerificationMissing; fix: () => void }[] = [
    {
      key: 'email_verified',
      fix: () => {
        openSettings('account', 'email');
      },
    },
    {
      key: 'two_factor',
      fix: () => {
        openSettings('security', 'two-factor');
      },
    },
    { key: 'description', fix: onDescription },
  ];
  return (
    <ul
      data-verification-requirements=""
      className="flex flex-col rounded-card bg-surface-raised px-4 shadow-raised"
    >
      {rows.map(({ key, fix }) => {
        const done = !missing.includes(key);
        return (
          <li
            key={key}
            className="flex min-h-12 items-center gap-3 border-b border-line py-2.5 last:border-b-0"
          >
            {done ? (
              <Check aria-hidden="true" className="size-4 shrink-0 text-success" />
            ) : (
              <CircleAlert aria-hidden="true" className="size-4 shrink-0 text-warning" />
            )}
            <span className="min-w-0 flex-1 text-sm text-primary">
              {t(`verification.requirements.${key}`)}
              <span className="sr-only">
                {' · '}
                {done
                  ? t('verification.requirements.done')
                  : t('verification.requirements.missing')}
              </span>
            </span>
            {done ? null : (
              <Button variant="secondary" size="sm" onClick={fix}>
                {t(`verification.requirements.fix.${key}`)}
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The form (Q3): the two pages and, for each privileged intent it keeps, what it's for. With
 * `only` (a verified bot, Klang 0.0.30), just those intents, to have them reviewed.
 */
function RequestForm({
  application,
  previous,
  ready,
  only,
}: {
  readonly application: Application;
  readonly previous: VerificationRequest | null;
  readonly ready: boolean;
  readonly only?: readonly Intent[];
}) {
  const { t } = useTranslation(['developers', 'common']);
  const f = useFormatter();
  const send = useRequestVerification(application.id);
  const [privacy, setPrivacy] = useState(previous?.privacyPolicyUrl ?? '');
  const [terms, setTerms] = useState(previous?.termsOfServiceUrl ?? '');
  const shown = only ?? INTENTS;
  const [wanted, setWanted] = useState<Record<Intent, boolean>>(
    only
      ? { guildMembers: false, messageContent: false }
      : {
          guildMembers: previous
            ? previous.intents.guildMembers !== undefined
            : application.intents.guildMembers,
          messageContent: previous
            ? previous.intents.messageContent !== undefined
            : application.intents.messageContent,
        },
  );
  const [reasons, setReasons] = useState<Record<Intent, string>>({
    guildMembers: (only ? undefined : previous?.intents.guildMembers) ?? '',
    messageContent: (only ? undefined : previous?.intents.messageContent) ?? '',
  });
  const [touched, setTouched] = useState(false);

  const intents = Object.fromEntries(
    shown.filter((intent) => wanted[intent]).map((intent) => [intent, reasons[intent].trim()]),
  );
  const request: VerificationRequestBody = only
    ? { intents }
    : { privacyPolicyUrl: privacy.trim(), termsOfServiceUrl: terms.trim(), intents };
  const urlError = (value: string): string | undefined =>
    touched && !verificationRequestSchema.shape.privacyPolicyUrl.safeParse(value.trim()).success
      ? t('verification.form.urlInvalid')
      : undefined;
  const reasonError = (intent: Intent): string | undefined =>
    touched &&
    wanted[intent] &&
    reasons[intent].trim().length < VERIFICATION_INTENT_REASON_MIN_LENGTH
      ? t('verification.form.reasonShort', { min: f.number(VERIFICATION_INTENT_REASON_MIN_LENGTH) })
      : undefined;
  const valid = (only ? intentReviewRequestSchema : verificationRequestSchema).safeParse(
    request,
  ).success;

  const submit = (event: SyntheticEvent): void => {
    event.preventDefault();
    setTouched(true);
    if (!ready || !valid || send.isPending) return;
    send.mutate(request);
  };

  return (
    <form data-verification-form="" onSubmit={submit} noValidate className="flex flex-col gap-5">
      {only ? null : (
        <>
          <TextField
            label={t('verification.form.privacy')}
            type="url"
            inputMode="url"
            placeholder="https://"
            value={privacy}
            maxLength={VERIFICATION_URL_MAX_LENGTH}
            error={urlError(privacy)}
            onChange={(event) => {
              setPrivacy(event.target.value);
            }}
          />
          <TextField
            label={t('verification.form.terms')}
            type="url"
            inputMode="url"
            placeholder="https://"
            value={terms}
            maxLength={VERIFICATION_URL_MAX_LENGTH}
            error={urlError(terms)}
            onChange={(event) => {
              setTerms(event.target.value);
            }}
          />
        </>
      )}
      <fieldset className="flex flex-col gap-3">
        <legend className={cn('pb-1 text-sm font-medium text-secondary', only && 'sr-only')}>
          {t('verification.form.intents')}
        </legend>
        <p className={cn('text-sm text-muted text-pretty', !only && '-mt-1')}>
          {only
            ? t('verification.review.hint')
            : t('verification.form.intentsHint', {
                servers: f.number(UNVERIFIED_BOT_GUILD_LIMIT),
              })}
        </p>
        <div className="flex flex-col rounded-card bg-surface-raised px-4 shadow-raised">
          {shown.map((intent) => (
            <div
              key={intent}
              className="flex flex-col gap-3 border-b border-line py-3.5 last:border-b-0"
            >
              <label className="flex items-center gap-4">
                <span className="min-w-0 flex-1 text-base font-medium">
                  {t(`bot.intents.${intent === 'guildMembers' ? 'members' : 'content'}.title`)}
                </span>
                <Switch
                  checked={wanted[intent]}
                  label={t(
                    `bot.intents.${intent === 'guildMembers' ? 'members' : 'content'}.title`,
                  )}
                  onCheckedChange={(on) => {
                    setWanted((current) => ({ ...current, [intent]: on }));
                  }}
                />
              </label>
              {wanted[intent] ? (
                <TextAreaField
                  label={t(`verification.form.why.${intent}`)}
                  value={reasons[intent]}
                  rows={3}
                  maxLength={VERIFICATION_INTENT_REASON_MAX_LENGTH}
                  placeholder={t(`verification.form.whyPlaceholder.${intent}`)}
                  error={reasonError(intent)}
                  onChange={(event) => {
                    setReasons((current) => ({ ...current, [intent]: event.target.value }));
                  }}
                />
              ) : null}
            </div>
          ))}
        </div>
      </fieldset>
      {send.error ? (
        <p role="alert" className="text-sm text-danger-text">
          {send.error instanceof ApiRequestError ? send.error.message : t('failed')}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" disabled={!ready || send.isPending} data-verification-send="">
          <Send aria-hidden="true" />
          {send.isPending ? t('verification.form.sending') : t('verification.form.send')}
        </Button>
        {ready ? null : (
          <span className="text-sm text-muted">{t('verification.form.notReady')}</span>
        )}
      </div>
    </form>
  );
}

/** What was sent, read back while it waits. */
function SentRequest({ request }: { readonly request: VerificationRequest }) {
  const { t } = useTranslation('developers');
  return (
    <dl className="flex flex-col gap-3 text-sm">
      <div>
        <dt className="text-muted">{t('verification.form.privacy')}</dt>
        <dd className="break-all text-primary">{request.privacyPolicyUrl}</dd>
      </div>
      <div>
        <dt className="text-muted">{t('verification.form.terms')}</dt>
        <dd className="break-all text-primary">{request.termsOfServiceUrl}</dd>
      </div>
      {INTENTS.map((intent) =>
        request.intents[intent] === undefined ? null : (
          <div key={intent}>
            <dt className="text-muted">{t(`verification.form.why.${intent}`)}</dt>
            <dd className="whitespace-pre-line break-words text-primary">
              {request.intents[intent]}
            </dd>
          </div>
        ),
      )}
    </dl>
  );
}

function State({ state }: { readonly state: ApplicationVerification }) {
  const { t } = useTranslation('developers');
  const f = useFormatter();
  // Verified, `pending` and `rejected` are about a review of its intents (Klang 0.0.30).
  if (state.verifiedAt !== null && state.status !== 'none') {
    return (
      <>
        <VerifiedCard verifiedAt={state.verifiedAt} />
        {state.status === 'pending' ? (
          <StatusCard
            icon={<Hourglass aria-hidden="true" className="size-4" />}
            title={t('verification.review.pending', { date: f.date(state.requestedAt ?? '') })}
          >
            <p className="text-sm text-secondary text-pretty">{t('verification.pendingText')}</p>
          </StatusCard>
        ) : state.status === 'rejected' ? (
          <Rejected state={state} title={t('verification.review.rejected')} />
        ) : null}
      </>
    );
  }
  switch (state.status) {
    case 'verified':
      return <VerifiedCard verifiedAt={state.verifiedAt ?? ''} />;
    case 'pending':
      return (
        <StatusCard
          icon={<Hourglass aria-hidden="true" className="size-4" />}
          title={t('verification.pending', { date: f.date(state.requestedAt ?? '') })}
        >
          <p className="text-sm text-secondary text-pretty">{t('verification.pendingText')}</p>
        </StatusCard>
      );
    case 'rejected':
      return <Rejected state={state} title={t('verification.rejected')} />;
    case 'none':
      return null;
  }
}

function VerifiedCard({ verifiedAt }: { readonly verifiedAt: string }) {
  const { t } = useTranslation('developers');
  const f = useFormatter();
  return (
    <StatusCard
      tone="good"
      icon={<BadgeCheck aria-hidden="true" className="size-4" />}
      title={t('verification.verified', { date: f.date(verifiedAt) })}
    >
      <p className="text-sm text-secondary text-pretty">
        {t('verification.verifiedText', { servers: f.number(VERIFIED_BOT_GUILD_LIMIT) })}
      </p>
      <span className="mt-1 flex items-center gap-2 text-sm text-muted">
        {t('verification.markLooks')} <BotTag verified tooltip={false} />
      </span>
    </StatusCard>
  );
}

function Rejected({
  state,
  title,
}: {
  readonly state: ApplicationVerification;
  readonly title: string;
}) {
  const { t } = useTranslation('developers');
  return (
    <StatusCard
      tone="warning"
      icon={<CircleAlert aria-hidden="true" className="size-4" />}
      title={title}
    >
      {state.rejection ? (
        <p className="text-sm text-secondary text-pretty">
          {t(`verification.reasons.${state.rejection.reason}`)}
        </p>
      ) : null}
      {state.rejection?.note ? (
        <p className="border-l-2 border-line pl-2 text-sm text-secondary text-pretty">
          {state.rejection.note}
        </p>
      ) : null}
      <p className="text-sm text-muted text-pretty">{t('verification.rejectedAgain')}</p>
    </StatusCard>
  );
}

/**
 * A verified bot's privileged intents the team hasn't reviewed (Klang 0.0.30): past 100 servers
 * they're off, and here the owner asks for their review. Nothing to ask once all are reviewed.
 */
function IntentReview({
  application,
  state,
  onDescription,
}: {
  readonly application: Application;
  readonly state: ApplicationVerification;
  readonly onDescription: () => void;
}) {
  const { t } = useTranslation('developers');
  const f = useFormatter();
  const reviewed = reviewedIntentsOfFlags(application.flags);
  const unreviewed = INTENTS.filter((intent) => !reviewed[intent]);
  return (
    <section
      aria-labelledby="verification-review-title"
      data-intent-review=""
      className="flex flex-col gap-4"
    >
      <div className="flex flex-col gap-1">
        <h2 id="verification-review-title" className="text-lg font-semibold">
          {t('verification.review.title')}
        </h2>
        <p className="max-w-xl text-sm text-secondary text-pretty">
          {unreviewed.length === 0
            ? t('verification.review.allReviewed')
            : t('verification.review.text', { servers: f.number(UNVERIFIED_BOT_GUILD_LIMIT) })}
        </p>
      </div>
      {unreviewed.length === 0 ? null : (
        <>
          {state.missing.length > 0 ? (
            <Requirements missing={state.missing} onDescription={onDescription} />
          ) : null}
          <RequestForm
            key={`${state.status}-${unreviewed.join()}`}
            application={application}
            previous={state.request}
            ready={state.missing.length === 0}
            only={unreviewed}
          />
        </>
      )}
    </section>
  );
}

export function VerificationTab({
  application,
  onDescription,
}: {
  readonly application: Application;
  /** Goes to the General tab, where the description is written. */
  readonly onDescription: () => void;
}) {
  const { t } = useTranslation('developers');
  const f = useFormatter();
  const verification = useVerification(application.id);
  const state = verification.data;

  return (
    <div className="flex flex-col gap-8">
      <section aria-labelledby="verification-title" className="flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h2 id="verification-title" className="text-lg font-semibold">
            {t('verification.title')}
          </h2>
          <p className="max-w-xl text-sm text-secondary text-pretty">
            {t('verification.text', {
              servers: f.number(UNVERIFIED_BOT_GUILD_LIMIT),
              verified: f.number(VERIFIED_BOT_GUILD_LIMIT),
            })}
          </p>
        </div>
        {verification.error ? (
          <p role="alert" className="text-sm text-danger-text">
            {verification.error instanceof ApiRequestError
              ? verification.error.message
              : t('failed')}
          </p>
        ) : !state ? (
          <div aria-hidden="true" className="flex flex-col gap-3">
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-28 w-full" />
          </div>
        ) : (
          <>
            {state.verifiedAt !== null ? null : (
              <p className="text-sm text-muted" data-tabular>
                {t('verification.servers', {
                  count: state.guildCount,
                  used: f.number(state.guildCount),
                  max: f.number(UNVERIFIED_BOT_GUILD_LIMIT),
                })}
              </p>
            )}
            <State state={state} />
            {state.status === 'pending' && state.request ? (
              <div className="rounded-card bg-surface-ground p-4 ring-1 ring-inset ring-line">
                <SentRequest request={state.request} />
              </div>
            ) : null}
          </>
        )}
      </section>

      {state && state.verifiedAt !== null && state.status !== 'pending' ? (
        <IntentReview application={application} state={state} onDescription={onDescription} />
      ) : null}

      {state?.verifiedAt === null && (state.status === 'none' || state.status === 'rejected') ? (
        <section aria-labelledby="verification-ask-title" className="flex flex-col gap-4">
          <div className="flex flex-col gap-1">
            <h2 id="verification-ask-title" className="text-lg font-semibold">
              {t('verification.askTitle')}
            </h2>
            <p className="max-w-xl text-sm text-secondary text-pretty">
              {t('verification.askText')}
            </p>
          </div>
          <Requirements missing={state.missing} onDescription={onDescription} />
          <RequestForm
            key={state.status}
            application={application}
            previous={state.request}
            ready={state.missing.length === 0}
          />
        </section>
      ) : null}
    </div>
  );
}
