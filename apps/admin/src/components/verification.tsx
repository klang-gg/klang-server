/**
 * Verifying bots in the panel (Klang 0.0.28, D.10; docs/18, the bots in the panel; admins):
 * the queue of pending requests (a tab of Developers (beta), oldest first) and, on an
 * application's page, its request: the owner, its servers, the two pages and what each privileged
 * intent is for. Approving verifies it (its cap goes to 2,500, the intents it explains are
 * reviewed and its bot gets the mark); rejecting takes a reason of the list and, optionally, a
 * note the owner reads. Both tell the owner in their bell and go to the staff log.
 *
 * It isn't a decision of the DSA (nothing is restricted: the bot keeps its 100 servers), so no
 * notice nor appeal; a bot that breaks the rules is suspended, with its own dialog.
 *
 * Klang 0.0.30: a bot that's already verified can ask for the review of its privileged intents
 * alone (past 100 servers, the unreviewed ones are off). Its request is tagged "Intents review",
 * the intents it adds are tagged "New", and approving reviews them without touching the rest.
 */
import {
  UNVERIFIED_BOT_GUILD_LIMIT,
  VERIFICATION_NOTE_MAX_LENGTH,
  VERIFICATION_REJECTION_REASONS,
  VERIFIED_BOT_GUILD_LIMIT,
  type AdminApplication,
  type AdminVerificationRequest,
  type AdminVerificationRequestPage,
  reviewedIntentsOfFlags,
  type VerificationRejectionReason,
  type VerificationRequest,
} from '@klang/shared';
import { Avatar, Button, Dialog, DialogContent, cn } from '@klang/ui';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { BadgeCheck, ChevronRight, CircleAlert, Hourglass } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '../lib/api.js';
import { requestLink } from '../lib/bots.js';
import { formatDate, formatDay, formatNumber } from '../lib/format.js';
import { routes } from '../lib/queries.js';

import { Empty, LoadError, LoadMore, Loading, PersonLink, Tag } from './common.js';

const FIELD =
  'w-full rounded-ui bg-surface-ground px-3 py-2 text-base outline-none ring-1 ring-inset ring-line placeholder:text-muted focus:ring-2 focus:ring-accent-hover md:text-sm';

/** The pending ones, oldest first, by the date they were asked (`?after=`). */
function useVerificationQueue() {
  return useInfiniteQuery({
    queryKey: ['application-verifications'],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api.get<AdminVerificationRequestPage>(
        `${routes.A}/application-verifications${
          pageParam === null ? '' : `?after=${encodeURIComponent(pageParam)}`
        }`,
      ),
    getNextPageParam: (last) => last.next ?? undefined,
  });
}

/** A page the owner gave (only `http` and `https` are painted as links). */
function Page({ label, url }: { readonly label: string; readonly url: string }) {
  const link = requestLink(url);
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="mt-0.5 text-sm">
        {link ? (
          <a
            href={link.href}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="block truncate text-accent-text underline-offset-4 hover:underline"
          >
            {link.label}
          </a>
        ) : (
          <span className="break-all text-secondary">{url}</span>
        )}
      </dd>
    </div>
  );
}

/**
 * What the owner sent: the two pages and, for each intent, what it's for. With `flags` (an
 * intents review, Klang 0.0.30), the intents not reviewed yet are tagged "New".
 */
export function RequestContent({
  request,
  flags,
}: {
  readonly request: VerificationRequest;
  readonly flags?: number | undefined;
}) {
  const { t } = useTranslation('bots');
  const intents = (['guildMembers', 'messageContent'] as const).filter(
    (intent) => request.intents[intent] !== undefined,
  );
  const reviewed = flags === undefined ? null : reviewedIntentsOfFlags(flags);
  return (
    <dl className="flex flex-col gap-3">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Page label={t('verification.privacy')} url={request.privacyPolicyUrl} />
        <Page label={t('verification.terms')} url={request.termsOfServiceUrl} />
      </div>
      {intents.length === 0 ? (
        <div>
          <dt className="text-xs text-muted">{t('application.intents')}</dt>
          <dd className="mt-0.5 text-sm text-secondary">{t('verification.noIntents')}</dd>
        </div>
      ) : (
        intents.map((intent) => (
          <div key={intent}>
            <dt className="flex items-center gap-2 text-xs text-muted">
              {t('verification.why', { intent: t(`application.intentNames.${intent}`) })}
              {reviewed !== null && !reviewed[intent] ? (
                <Tag tone="accent">{t('verification.newIntent')}</Tag>
              ) : null}
            </dt>
            <dd className="mt-0.5 whitespace-pre-line text-sm text-primary [overflow-wrap:anywhere]">
              {request.intents[intent]}
            </dd>
          </div>
        ))
      )}
    </dl>
  );
}

function RejectVerification({
  application,
  open,
  onClose,
  onDone,
}: {
  readonly application: { readonly id: string; readonly name: string };
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onDone: () => void;
}) {
  const { t } = useTranslation(['bots', 'common']);
  const queryClient = useQueryClient();
  const [reason, setReason] = useState<VerificationRejectionReason | null>(null);
  const [note, setNote] = useState('');
  const reject = useMutation({
    mutationFn: () =>
      api.post<AdminApplication>(`${routes.A}/applications/${application.id}/verification/reject`, {
        reason,
        ...(note.trim() === '' ? {} : { note: note.trim() }),
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries();
      setReason(null);
      setNote('');
      onClose();
      onDone();
    },
  });
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        title={t('verification.rejectTitle', { name: application.name })}
        description={t('verification.rejectText')}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('common:cancel')}
            </Button>
            <Button
              variant="danger"
              data-reject-verification-confirm
              disabled={reason === null || reject.isPending}
              onClick={() => {
                reject.mutate();
              }}
            >
              {t('verification.reject')}
            </Button>
          </>
        }
      >
        <fieldset className="flex flex-col gap-1.5">
          <legend className="pb-1.5 text-xs font-medium text-secondary">
            {t('verification.reason')}
          </legend>
          {VERIFICATION_REJECTION_REASONS.map((value) => (
            <label
              key={value}
              className={cn(
                'flex cursor-pointer items-start gap-3 rounded-ui px-3 py-2 ring-1 ring-inset has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-accent-hover',
                reason === value
                  ? 'bg-surface-selected ring-accent'
                  : 'ring-line hover:bg-surface-hover',
              )}
            >
              <input
                type="radio"
                name="verification-reason"
                value={value}
                className="mt-1 accent-[var(--color-accent)]"
                checked={reason === value}
                onChange={() => {
                  setReason(value);
                }}
              />
              <span className="min-w-0">
                <span className="block text-sm font-medium">
                  {t(`verification.reasons.${value}.name`)}
                </span>
                <span className="block text-xs text-muted">
                  {t(`verification.reasons.${value}.owner`)}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
        <label className="mt-4 flex flex-col gap-1.5">
          <span className="text-xs font-medium text-secondary">{t('verification.note')}</span>
          <textarea
            value={note}
            rows={3}
            maxLength={VERIFICATION_NOTE_MAX_LENGTH}
            placeholder={t('verification.notePlaceholder')}
            className={cn(FIELD, 'resize-none')}
            onChange={(event) => {
              setNote(event.target.value);
            }}
          />
          <span className="text-xs text-muted">{t('verification.noteHelp')}</span>
        </label>
        {reject.error ? (
          <p role="alert" className="mt-3 text-sm text-danger-text">
            {reject.error.message}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/** Approve and reject, for admins, while it's pending. */
function Decide({
  application,
  intentsOnly = false,
  onDone,
}: {
  readonly application: { readonly id: string; readonly name: string };
  /** A verified bot's intents review (Klang 0.0.30). */
  readonly intentsOnly?: boolean;
  readonly onDone: (text: string) => void;
}) {
  const { t } = useTranslation('bots');
  const queryClient = useQueryClient();
  const [rejecting, setRejecting] = useState(false);
  const approve = useMutation({
    mutationFn: () =>
      api.post<AdminApplication>(`${routes.A}/applications/${application.id}/verification/approve`),
    onSuccess: () => {
      void queryClient.invalidateQueries();
      onDone(
        intentsOnly
          ? t('verification.approvedIntents', { name: application.name })
          : t('verification.approved', { name: application.name }),
      );
    },
  });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant="secondary"
        data-approve-verification
        disabled={approve.isPending}
        onClick={() => {
          approve.mutate();
        }}
      >
        {approve.isPending
          ? t('verification.approving')
          : intentsOnly
            ? t('verification.approveIntents')
            : t('verification.approve')}
      </Button>
      <Button
        size="sm"
        variant="ghost"
        data-reject-verification
        onClick={() => {
          setRejecting(true);
        }}
      >
        {t('verification.reject')}
      </Button>
      {approve.error ? (
        <p role="alert" className="text-sm text-danger-text">
          {approve.error.message}
        </p>
      ) : null}
      <RejectVerification
        application={application}
        open={rejecting}
        onClose={() => {
          setRejecting(false);
        }}
        onDone={() => {
          onDone(
            intentsOnly
              ? t('verification.rejectedIntents', { name: application.name })
              : t('verification.rejected', { name: application.name }),
          );
        }}
      />
    </div>
  );
}

function QueueRow({
  r,
  onDone,
}: {
  readonly r: AdminVerificationRequest;
  readonly onDone: (text: string) => void;
}) {
  const { t } = useTranslation('bots');
  return (
    <li
      data-verification-request={r.application.id}
      className="flex flex-col gap-3 rounded-card bg-surface-raised px-4 py-3 shadow-raised"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <Link
          to="/applications/$id"
          params={{ id: r.application.id }}
          className="flex min-w-0 flex-1 basis-52 items-center gap-3 rounded-ui hover:underline"
        >
          <Avatar size="md" name={r.application.name} src={r.application.iconUrl} />
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium text-primary">
              {r.application.name}
            </span>
            <span className="block truncate text-xs text-muted">
              {t('verification.servers', {
                n: formatNumber(r.guildCount),
                // An intents review (0.0.30) is of a verified bot: its cap is the verified one.
                limit: formatNumber(
                  r.verified === true ? VERIFIED_BOT_GUILD_LIMIT : UNVERIFIED_BOT_GUILD_LIMIT,
                ),
              })}
            </span>
          </span>
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted" />
        </Link>
        <span className="flex items-center gap-1.5 text-xs text-secondary">
          {t('application.owner')} <PersonLink person={r.owner} />
        </span>
        <span className="text-xs text-muted" title={formatDate(r.requestedAt)}>
          {t('verification.askedOn', { date: formatDay(r.requestedAt) })}
        </span>
      </div>
      {r.verified === true ? (
        <p className="flex flex-wrap items-center gap-2 text-sm text-secondary">
          <Tag tone="good">{t('verification.intentsOnly')}</Tag>
          {t('verification.intentsOnlyText')}
        </p>
      ) : null}
      {r.application.description === '' ? null : (
        <p className="whitespace-pre-line text-sm text-secondary [overflow-wrap:anywhere]">
          {r.application.description}
        </p>
      )}
      <RequestContent request={r.request} flags={r.verified === true ? r.flags : undefined} />
      <Decide application={r.application} intentsOnly={r.verified === true} onDone={onDone} />
    </li>
  );
}

/** The tab of Developers (beta) with the pending requests. */
export function VerificationQueue() {
  const { t } = useTranslation('bots');
  const queue = useVerificationQueue();
  const [done, setDone] = useState<string | null>(null);
  const list = queue.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <>
      <p className="mb-4 max-w-2xl text-sm text-secondary text-pretty">{t('verification.intro')}</p>
      {done ? (
        <p role="status" className="mb-4 text-sm text-online">
          {done}
        </p>
      ) : null}
      {queue.isPending ? (
        <Loading />
      ) : queue.error ? (
        <LoadError error={queue.error} />
      ) : list.length === 0 ? (
        <Empty>{t('verification.empty')}</Empty>
      ) : (
        <>
          <ul aria-label={t('verification.list')} className="flex flex-col gap-1.5">
            {list.map((r) => (
              <QueueRow key={r.application.id} r={r} onDone={setDone} />
            ))}
          </ul>
          <LoadMore
            hasMore={queue.hasNextPage}
            loading={queue.isFetchingNextPage}
            onLoad={() => {
              void queue.fetchNextPage();
            }}
          />
        </>
      )}
    </>
  );
}

/**
 * On an application's page: where its verification stands, what was asked and, for admins while
 * it's pending, the decision. Nothing if it was never asked.
 */
export function VerificationBlock({
  a,
  isAdmin,
}: {
  readonly a: AdminApplication;
  readonly isAdmin: boolean;
}) {
  const { t } = useTranslation('bots');
  const [done, setDone] = useState<string | null>(null);
  const v = a.verification;
  if (!v || v.status === 'none') return null;
  // Verified, `pending` or `rejected` is about a review of its intents (Klang 0.0.30).
  const intentsOnly = a.verified && v.status !== 'verified';
  const icon =
    v.status === 'verified' ? (
      <BadgeCheck aria-hidden="true" className="size-5 shrink-0 text-success" />
    ) : v.status === 'pending' ? (
      <Hourglass aria-hidden="true" className="size-5 shrink-0 text-secondary" />
    ) : (
      <CircleAlert aria-hidden="true" className="size-5 shrink-0 text-warning" />
    );
  return (
    <section
      data-verification={v.status}
      className="mb-4 flex flex-col gap-4 rounded-card bg-surface-raised p-5 shadow-raised"
    >
      <div className="flex flex-wrap items-start gap-3">
        {icon}
        <div className="min-w-0 flex-1 basis-56">
          <h2 className="flex flex-wrap items-center gap-2 text-base font-semibold">
            {t('verification.title')}
            <Tag
              tone={
                v.status === 'verified' ? 'good' : v.status === 'pending' ? 'accent' : 'warning'
              }
            >
              {t(`verification.states.${v.status}`)}
            </Tag>
            {intentsOnly ? <Tag tone="good">{t('verification.intentsOnly')}</Tag> : null}
          </h2>
          <p className="mt-0.5 text-sm text-secondary">
            {v.status === 'verified' && v.verifiedAt
              ? t('verification.verifiedOn', { date: formatDate(v.verifiedAt) })
              : v.requestedAt
                ? t('verification.askedOn', { date: formatDate(v.requestedAt) })
                : null}
          </p>
          {v.rejection ? (
            <p className="mt-1 text-sm text-secondary">
              {t('verification.rejectedBy', {
                reason: t(`verification.reasons.${v.rejection.reason}.name`),
                date: formatDay(v.rejection.at),
                name: v.rejection.by?.displayName ?? '—',
              })}
              {v.rejection.note ? (
                <span className="mt-1 block border-l-2 border-line pl-2">{v.rejection.note}</span>
              ) : null}
            </p>
          ) : null}
        </div>
      </div>
      {done ? (
        <p role="status" className="text-sm text-online">
          {done}
        </p>
      ) : null}
      {v.request ? (
        <RequestContent request={v.request} flags={intentsOnly ? a.flags : undefined} />
      ) : null}
      {v.status === 'pending' ? (
        isAdmin ? (
          <Decide application={a} intentsOnly={intentsOnly} onDone={setDone} />
        ) : (
          <p className="text-xs text-muted">{t('verification.adminsOnly')}</p>
        )
      ) : null}
    </section>
  );
}
