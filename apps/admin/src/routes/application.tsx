/**
 * A bot's application (Klang 0.0.25, U9; docs/07 point 9), by either id: who owns it, its bot,
 * where it is, its token's last use and whether it's suspended. Suspending is a staff decision
 * like any other (the decision dialog, with the notice its owner will get); reactivating lifts
 * it, with why, and tells the owner. Any staff member, like deciding about a person.
 */
import { REASON_CODES, type AdminApplication, type AdminDecisionDetail } from '@klang/shared';
import { Avatar, Button, cn } from '@klang/ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { ArrowLeft, ShieldAlert, TriangleAlert } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { ApplicationStateTag, BotTag } from '../components/applications.js';
import { ReasonDialog } from '../components/billing.js';
import { Loading, LoadError, PersonLink, Tag } from '../components/common.js';
import { DecisionDetail } from '../components/decision-detail.js';
import { DecisionDialog } from '../components/decision-dialog.js';
import { VerificationBlock } from '../components/verification.js';
import { api } from '../lib/api.js';
import { applicationState } from '../lib/bots.js';
import { formatDate, formatDay, formatNumber, timeAgo } from '../lib/format.js';
import { routes, useApplication, useMe } from '../lib/queries.js';

function Fact({
  label,
  wrap = false,
  children,
}: {
  readonly label: string;
  /** Several short things (tags) that wrap instead of being cut. */
  readonly wrap?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{label}</dt>
      <dd
        className={cn(
          'mt-0.5 flex min-w-0 items-center text-sm',
          wrap ? 'flex-wrap gap-1' : 'truncate',
        )}
      >
        {children}
      </dd>
    </div>
  );
}

/** The red box of a suspension by the staff: why and since when, its decision, reactivate. */
function Suspension({
  a,
  onOpenDecision,
  onReactivate,
}: {
  readonly a: AdminApplication;
  readonly onOpenDecision: (() => void) | null;
  readonly onReactivate: () => void;
}) {
  const { t } = useTranslation(['bots', 'decisions']);
  if (a.suspension === null) return null;
  const reason = a.suspension.reason;
  const code = REASON_CODES.find((c) => c === reason);
  // Not the staff's: its owner left the beta, or its owner's account is stopped (U20). Each
  // one lifts on its own, so there's nothing to reactivate here.
  if (reason === 'beta_removed' || reason === 'owner_blocked') {
    return (
      <div
        data-application-suspension={reason}
        className="flex items-start gap-3 rounded-ui bg-warning/10 px-4 py-3 ring-1 ring-inset ring-warning/40"
      >
        <TriangleAlert aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-warning" />
        <p className="min-w-0 flex-1 text-sm text-secondary">
          {t(reason === 'beta_removed' ? 'application.betaRemoved' : 'application.ownerBlocked', {
            date: formatDay(a.suspension.at),
          })}
        </p>
      </div>
    );
  }
  return (
    <div
      data-application-suspension="staff"
      className="flex flex-wrap items-start gap-3 rounded-ui bg-danger/10 px-4 py-3 ring-1 ring-inset ring-danger/40"
    >
      <ShieldAlert aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-danger-text" />
      <div className="min-w-0 flex-1 basis-56 text-sm">
        <p className="font-semibold text-danger-text">
          {t('application.suspendedSince', { date: formatDate(a.suspension.at) })}
        </p>
        <p className="text-secondary">
          {code ? t(`decisions:reasons.${code}.name`) : (reason ?? t('application.noReason'))}
        </p>
        <p className="mt-1 text-xs text-muted">{t('application.suspendedEffect')}</p>
      </div>
      <div className="flex gap-2">
        {onOpenDecision ? (
          <Button size="sm" variant="ghost" onClick={onOpenDecision}>
            {t('application.openDecision')}
          </Button>
        ) : null}
        <Button size="sm" variant="secondary" data-reactivate-open onClick={onReactivate}>
          {t('application.reactivate')}
        </Button>
      </div>
    </div>
  );
}

export function ApplicationPage() {
  const { t } = useTranslation(['bots', 'decisions', 'common']);
  const { id } = useParams({ from: '/panel/applications/$id' });
  const queryClient = useQueryClient();
  const page = useApplication(id);
  const me = useMe();
  const [suspending, setSuspending] = useState(false);
  const [reactivating, setReactivating] = useState(false);
  const [openDecision, setOpenDecision] = useState(false);
  const decisionId = page.data?.suspension?.decisionId ?? null;
  const decision = useQuery({
    queryKey: ['decision', decisionId],
    enabled: openDecision && decisionId !== null,
    queryFn: () => api.get<AdminDecisionDetail>(`${routes.A}/sanctions/${decisionId ?? ''}`),
  });
  const lift = useMutation({
    mutationFn: (sanctionId: string) =>
      api.post(`${routes.A}/sanctions/${sanctionId}/revoke`, {
        reason: t('application.liftedFromPage'),
      }),
    onSuccess: () => {
      setOpenDecision(false);
      void queryClient.invalidateQueries();
    },
  });

  if (page.isPending) return <Loading />;
  if (page.error) return <LoadError error={page.error} />;
  const a = page.data;
  const state = applicationState(a);
  const live = state !== 'deleted';
  const intents = [
    ...(a.intents.guildMembers ? [t('application.intentNames.guildMembers')] : []),
    ...(a.intents.messageContent ? [t('application.intentNames.messageContent')] : []),
  ];

  return (
    <>
      {a.owner ? (
        <Link
          to="/users/$id"
          params={{ id: a.owner.id }}
          className="-ml-1 mb-3 inline-flex h-10 items-center gap-1 rounded-ui px-1 text-sm text-secondary hover:text-primary md:mb-4 md:h-auto"
        >
          <ArrowLeft aria-hidden="true" className="size-4" />
          {a.owner.displayName}
        </Link>
      ) : (
        <Link
          to="/users"
          className="-ml-1 mb-3 inline-flex h-10 items-center gap-1 rounded-ui px-1 text-sm text-secondary hover:text-primary md:mb-4 md:h-auto"
        >
          <ArrowLeft aria-hidden="true" className="size-4" />
          {t('common:nav.users')}
        </Link>
      )}

      <section
        data-application={a.id}
        className="mb-4 flex flex-col gap-5 rounded-card bg-surface-raised p-5 shadow-raised"
      >
        <div className="flex flex-wrap items-center gap-4">
          <Avatar size="xl" name={a.name} src={a.iconUrl} />
          <div className="min-w-0 flex-1 basis-48">
            <h1 className="flex flex-wrap items-center gap-2 text-2xl font-semibold tracking-tight [overflow-wrap:anywhere]">
              {a.name}
              <BotTag verified={a.verified} />
              <ApplicationStateTag application={a} />
            </h1>
            <p className="mt-0.5 text-sm text-muted">
              {t('application.subtitle', { username: a.bot.username })}
            </p>
          </div>
          {live && state !== 'suspended' ? (
            <Button
              variant="danger"
              data-suspend-open
              onClick={() => {
                setSuspending(true);
              }}
            >
              {t('application.suspend')}
            </Button>
          ) : null}
        </div>

        {a.description ? (
          <p className="-mt-1 max-w-prose whitespace-pre-wrap break-words text-sm text-secondary">
            {a.description}
          </p>
        ) : null}

        <dl className="grid grid-cols-1 gap-4 border-t border-line pt-4 min-[420px]:grid-cols-2 sm:grid-cols-3 lg:grid-cols-4">
          <Fact label={t('application.owner')}>
            <PersonLink person={a.owner} />
          </Fact>
          <Fact label={t('application.botAccount')}>
            <PersonLink person={a.bot} />
          </Fact>
          <Fact label={t('application.installs')}>
            <span data-tabular data-installs>
              {t('application.installsOf', {
                n: formatNumber(a.guildCount ?? a.guilds.length),
                limit: formatNumber(a.guildLimit),
              })}
            </span>
          </Fact>
          <Fact label={t('application.created')}>{formatDate(a.createdAt)}</Fact>
          <Fact label={t('application.tokenUsed')}>
            {a.token === null ? (
              t('application.noToken')
            ) : a.token.lastUsedAt ? (
              <span title={formatDate(a.token.lastUsedAt)}>{timeAgo(a.token.lastUsedAt)}</span>
            ) : (
              t('application.never')
            )}
          </Fact>
          <Fact label={t('application.tokenCreated')}>
            {a.token === null ? '—' : formatDate(a.token.createdAt)}
          </Fact>
          <Fact label={t('application.intents')} wrap>
            {intents.length === 0
              ? t('application.noIntents')
              : intents.map((intent) => <Tag key={intent}>{intent}</Tag>)}
          </Fact>
          <Fact label={t('application.compatId')}>
            <span className="font-mono text-xs">{a.compatId}</span>
          </Fact>
          <Fact label={t('application.internalId')}>
            <span className="font-mono text-xs">{a.id}</span>
          </Fact>
        </dl>

        {a.ownerInBeta === false && state !== 'deleted' ? (
          <p className="flex items-center gap-2 text-sm text-warning">
            <TriangleAlert aria-hidden="true" className="size-4 shrink-0" />
            {t('application.ownerOutOfBeta')}
          </p>
        ) : null}

        {state === 'deleted' && a.deletedAt ? (
          <p className="text-sm text-muted">
            {t('application.deleted', { date: formatDate(a.deletedAt) })}
          </p>
        ) : (
          <Suspension
            a={a}
            onOpenDecision={
              decisionId === null
                ? null
                : () => {
                    setOpenDecision(true);
                  }
            }
            onReactivate={() => {
              setReactivating(true);
            }}
          />
        )}
      </section>

      {/* The verification (Klang 0.0.28, D.10): its request and, for admins, the decision. */}
      <VerificationBlock a={a} isAdmin={me.data?.role === 'admin'} />

      <section>
        <h2 className="mb-2 text-xs font-medium text-muted">{t('application.servers')}</h2>
        {a.guilds.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted">{t('application.noServers')}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-raised shadow-raised">
            {a.guilds.map((g) => (
              <li
                key={g.id}
                className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5"
              >
                <Link
                  to="/servers/$id"
                  params={{ id: g.id }}
                  className="min-w-0 flex-1 basis-40 truncate text-sm font-medium text-primary hover:underline"
                >
                  {g.name}
                </Link>
                <span className="text-xs text-muted" title={formatDate(g.installedAt)}>
                  {g.installer
                    ? t('application.installedBy', {
                        date: formatDay(g.installedAt),
                        name: g.installer.displayName,
                      })
                    : t('application.installedOn', { date: formatDay(g.installedAt) })}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {suspending ? (
        <DecisionDialog
          open
          onClose={() => {
            setSuspending(false);
          }}
          subject={{ kind: 'application', id: a.id, name: a.name }}
        />
      ) : null}
      <ReasonDialog
        open={reactivating}
        onClose={() => {
          setReactivating(false);
        }}
        title={t('application.reactivateTitle', { name: a.name })}
        description={t('application.reactivateText')}
        action={t('application.reactivate')}
        placeholder={t('application.reactivatePlaceholder')}
        onConfirm={async (reason) => {
          await api.post(`${routes.A}/applications/${a.id}/unsuspend`, { reason });
          await queryClient.invalidateQueries();
        }}
      />
      <DecisionDetail
        decision={openDecision ? (decision.data ?? null) : null}
        onClose={() => {
          setOpenDecision(false);
        }}
        lifting={lift.isPending}
        onLift={(sanctionId) => {
          lift.mutate(sanctionId);
        }}
      />
    </>
  );
}
