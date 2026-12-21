/**
 * A person's page.
 *
 * At the top who they are and how they are now (and, if they have a sanction in force, in
 * red); below, in tabs, what matters for moderating —sanctions and reports— and then where
 * they are. Of their private conversations only who with and when is shown: reading them
 * requires opening an investigation.
 */
import type {
  AdminSignupBlock,
  AdminSignupFlag,
  AdminConversation,
  AdminPerson,
  AdminSanction,
} from '@klang/shared';
import {
  Avatar,
  Button,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  cn,
} from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import {
  ArrowLeft,
  Ellipsis,
  Gift,
  MessageSquareX,
  Network,
  ScanSearch,
  ShieldAlert,
} from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { BotApplication, BotTag, OwnApplications } from '../components/applications.js';
import { AuditRows } from '../components/audit-log-list.js';
import {
  ReasonDialog,
  GrantDialog,
  SubscriptionRow,
  PaymentList,
  GrantList,
} from '../components/billing.js';
import { Loading, LoadMore, PresenceNow, Tag, LoadError } from '../components/common.js';
import { DecisionDetail, DecisionRow } from '../components/decision-detail.js';
import { DecisionDialog } from '../components/decision-dialog.js';
import { DeleteAllMessagesDialog } from '../components/delete-all-messages.js';
import { Relationships, type RelationshipsBasis } from '../components/relationships.js';
import { GuildProfiles, RemoveMenu } from '../components/remove-content.js';
import { Sessions } from '../components/sessions.js';
import { inForce as decisionInForce } from '../components/user-peek.js';
import { api } from '../lib/api.js';
import { useTargetAuditLog } from '../lib/decisions.js';
import { formatDay, formatDate, formatNumber, timeAgo } from '../lib/format.js';
import { shownId } from '../lib/ids.js';
import {
  routes,
  usePersonBilling,
  useInstanceFeatures,
  useInvestigations,
  useMe,
  usePersonPayments,
  useUser,
} from '../lib/queries.js';

function List({ empty, children }: { readonly empty: string; readonly children: ReactNode[] }) {
  if (children.length === 0) return <p className="py-6 text-center text-sm text-muted">{empty}</p>;
  return (
    <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-raised shadow-raised">
      {children}
    </ul>
  );
}

function Fact({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="mt-0.5 truncate text-sm">{children}</dd>
    </div>
  );
}

/**
 * A signup block (docs/02, signup_blocks): from that IP (or its /64) or that device no
 * accounts are created until the date. The IP goes in full, since it's for the staff; the
 * device, abbreviated. An active one can be lifted with a reason (a shared IP).
 */
function SignupBlockRow({
  b,
  onLift,
}: {
  readonly b: AdminSignupBlock;
  readonly onLift: () => void;
}) {
  const { t } = useTranslation(['users', 'common']);
  return (
    <li data-signup-block className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
      <span className="w-20 shrink-0 text-xs text-muted">{t(`signupBlock.kinds.${b.kind}`)}</span>
      <span className="min-w-0 flex-1 basis-40 truncate font-mono text-xs">{b.value}</span>
      <span className="text-xs text-muted" title={formatDate(b.createdAt)}>
        {t('signupBlock.period', { from: formatDay(b.createdAt), to: formatDate(b.expiresAt) })}
      </span>
      {b.shared ? (
        // A shared IP (0.0.26: other devices used it): kept for the staff, it flags nothing.
        <span
          data-shared
          title={t('signupBlock.sharedTitle', { count: b.otherDevices ?? 0 })}
          className="cursor-help"
        >
          <Tag>{t('signupBlock.shared')}</Tag>
        </span>
      ) : null}
      {b.liftedAt ? (
        <span title={formatDate(b.liftedAt)}>
          <Tag>
            {b.liftedBy
              ? t('signupBlock.liftedBy', { name: b.liftedBy.displayName })
              : t('signupBlock.lifted')}
          </Tag>
        </span>
      ) : !b.active ? (
        <Tag>{t('signupBlock.expired')}</Tag>
      ) : b.kind === 'device' ? (
        <Tag tone="bad">{t('signupBlock.active')}</Tag>
      ) : b.shared ? null : (
        // An IP doesn't refuse since 0.0.26: the new accounts from it are flagged.
        <Tag tone="warning">{t('signupBlock.flags')}</Tag>
      )}
      {b.active ? (
        <Button size="sm" variant="secondary" onClick={onLift}>
          {t('common:lift')}
        </Button>
      ) : null}
    </li>
  );
}

/**
 * The account was created from the IP of someone sanctioned (docs/02, `signup_flags`; 0.0.26):
 * in amber while nobody has looked at it, with whose IP it was and their sanction, and the
 * button to mark it as reviewed. Reviewed, a quiet line saying who and when.
 */
function SignupFlagNotice({
  flag,
  onClear,
}: {
  readonly flag: AdminSignupFlag;
  readonly onClear: () => void;
}) {
  const { t } = useTranslation(['users', 'reports', 'decisions', 'common']);
  const sanctioned = flag.sanction?.user ?? null;
  const name = sanctioned?.displayName ?? t('list.someoneSanctioned');
  const text = t('signupFlag.text', { when: timeAgo(flag.createdAt), ip: flag.value, name });
  if (flag.clearedAt) {
    return (
      <p data-signup-flag="cleared" className="flex items-start gap-2 text-sm text-muted">
        <Network aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0">
          <span className="block text-secondary">{t('signupFlag.title')}</span>
          {text}{' '}
          <span title={formatDate(flag.clearedAt)}>
            {flag.clearedBy
              ? t('signupFlag.reviewed', {
                  name: flag.clearedBy.displayName,
                  when: timeAgo(flag.clearedAt),
                })
              : t('signupFlag.reviewedNoName', { when: timeAgo(flag.clearedAt) })}
          </span>
        </span>
      </p>
    );
  }
  return (
    <div
      data-signup-flag="pending"
      className="flex flex-wrap items-start gap-3 rounded-ui bg-warning/10 px-4 py-3 ring-1 ring-inset ring-warning/40"
    >
      <Network aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-warning" />
      <div className="min-w-0 flex-1 basis-64 text-sm">
        <p className="font-semibold text-warning" title={formatDate(flag.createdAt)}>
          {t('signupFlag.title')}
        </p>
        <p className="mt-0.5 text-secondary">{text}</p>
        {flag.sanction ? (
          <p className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
            <Tag tone="bad">{t(`reports:sanctions.${flag.sanction.type}`)}</Tag>
            {flag.sanction.reasonCode ? (
              <span className="text-xs text-secondary">
                {t(`decisions:reasons.${flag.sanction.reasonCode}.name`)}
              </span>
            ) : null}
            {sanctioned ? (
              <Link
                to="/users/$id"
                params={{ id: sanctioned.id }}
                className="text-xs font-medium text-accent-text hover:underline"
              >
                {t('signupFlag.open')}
              </Link>
            ) : null}
          </p>
        ) : null}
      </div>
      <Button size="sm" variant="secondary" onClick={onClear}>
        {t('signupFlag.clear')}
      </Button>
    </div>
  );
}

/**
 * A person's billing (admins only): their plan, their subscriptions, what the staff has
 * gifted them and their payments in Stripe. It's requested when the tab opens: looking at
 * billing data stays in the staff's audit log.
 */
function Billing({
  userId,
  name,
  canGift,
}: {
  readonly userId: string;
  readonly name: string;
  readonly canGift: boolean;
}) {
  const { t } = useTranslation(['users', 'common']);
  const billing = usePersonBilling(userId, true);
  const payments = usePersonPayments(userId);
  const [gifting, setGifting] = useState(false);

  if (billing.isPending) return <Loading />;
  if (billing.error) return <LoadError error={billing.error} />;
  const { plan, subscriptions: subscriptions, grants: grants } = billing.data;
  const activeGift = grants.some((c) => c.inForce);

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-3">
        <p className="text-base">
          {t('billing.plan')} <span className="font-semibold">{t(`common:plans.${plan}`)}</span>
        </p>
        <span className="flex-1" />
        {canGift && !activeGift ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              setGifting(true);
            }}
          >
            <Gift aria-hidden="true" />
            {t('billing.givePlan')}
          </Button>
        ) : null}
      </div>

      <div>
        <h2 className="mb-2 text-sm font-semibold text-secondary">{t('billing.subscriptions')}</h2>
        <List empty={t('billing.noSubscriptions')}>
          {subscriptions.map((s) => (
            <SubscriptionRow key={s.id} s={s} withPerson={false} />
          ))}
        </List>
      </div>

      <div>
        <h2 className="mb-2 text-sm font-semibold text-secondary">{t('billing.gifts')}</h2>
        <GrantList grants={grants} empty={t('billing.noGifts')} />
      </div>

      <div>
        <h2 className="mb-2 text-sm font-semibold text-secondary">{t('billing.payments')}</h2>
        <PaymentList query={payments} empty={t('billing.noPayments')} />
      </div>

      <GrantDialog
        open={gifting}
        onClose={() => {
          setGifting(false);
        }}
        target={{ kind: 'user', id: userId, name }}
      />
    </div>
  );
}

/** A tab of the page, with its dimmed number next to it (no middle dot). */
function Tab({
  value,
  count,
  children,
}: {
  readonly value: string;
  readonly count?: number;
  readonly children: string;
}) {
  return (
    <TabsTrigger value={value} className="shrink-0 max-md:h-10">
      {children}{' '}
      {count ? (
        <span data-tabular className="text-muted">
          {formatNumber(count)}
        </span>
      ) : null}
    </TabsTrigger>
  );
}

/** The faces of who's in a conversation, stacked over each other (three at most). */
function Faces({ members }: { readonly members: readonly AdminPerson[] }) {
  const shown = members.slice(0, 3);
  const more = members.length - shown.length;
  return (
    <span aria-hidden="true" className="flex shrink-0 items-center">
      {shown.map((m, i) => (
        <span
          key={m.id}
          className={cn('rounded-full ring-2 ring-surface-raised', i > 0 && '-ml-2.5')}
        >
          <Avatar size="md" name={m.displayName} src={m.avatarUrl} />
        </span>
      ))}
      {more > 0 ? (
        <span
          data-tabular
          className="-ml-2.5 flex size-8 items-center justify-center rounded-full bg-surface-hover text-2xs font-semibold text-secondary ring-2 ring-surface-raised"
        >
          +{formatNumber(more)}
        </span>
      ) : null}
    </span>
  );
}

/**
 * A private conversation: who's in it, what type it is, when it was last written in and,
 * if they closed it, when. Reading it requires an investigation: "Investigate" leads to
 * opening one.
 */
function ConversationRow({
  c,
  userId,
}: {
  readonly c: AdminConversation;
  readonly userId: string;
}) {
  const { t } = useTranslation(['users', 'reports', 'common']);
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
      <Faces members={c.members} />
      <div className="min-w-0 flex-1 basis-40">
        <p className="truncate text-sm font-medium text-primary">{c.name}</p>
        <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
          <Tag>{t(`reports:conversation.types.${c.type}`)}</Tag>
          {c.lastMessageAt ? (
            <span title={formatDate(c.lastMessageAt)}>
              {t('conversations.lastMessage', { date: formatDay(c.lastMessageAt) })}
            </span>
          ) : (
            <span>{t('reports:conversation.noMessages')}</span>
          )}
          {c.closedAt ? (
            <span title={formatDate(c.closedAt)}>
              {t('conversations.closed', { date: formatDay(c.closedAt) })}
            </span>
          ) : null}
        </p>
      </div>
      <Link
        to="/conversations/$channelId"
        params={{ channelId: c.channelId }}
        search={{ user: userId }}
        className="-mr-2 inline-flex h-10 shrink-0 items-center rounded-ui px-2 text-sm font-medium text-accent-text hover:bg-surface-hover"
      >
        {t('common:investigate')}
      </Link>
    </li>
  );
}

/** The account's tab of the staff audit log: what the staff has done or looked at about them. */
function AccountAuditLog({ userId }: { readonly userId: string }) {
  const { t } = useTranslation('decisions');
  const log = useTargetAuditLog('user', userId, true);
  const rows = log.data?.pages.flatMap((p) => p.items) ?? [];
  if (log.isPending) return <Loading />;
  if (log.error) return <LoadError error={log.error} />;
  if (rows.length === 0) {
    return <p className="py-6 text-center text-sm text-muted">{t('audit.emptyAccount')}</p>;
  }
  return (
    <>
      <AuditRows rows={rows} withTarget={false} label={t('audit.accountLabel')} />
      <LoadMore
        hasMore={log.hasNextPage}
        loading={log.isFetchingNextPage}
        onLoad={() => {
          void log.fetchNextPage();
        }}
      />
    </>
  );
}

export function User() {
  const { t } = useTranslation(['users', 'reports', 'decisions', 'bots', 'common']);
  const { id } = useParams({ from: '/panel/users/$id' });
  const page = useUser(id);
  const me = useMe();
  const queryClient = useQueryClient();
  const investigations = useInvestigations();
  const [deciding, setDeciding] = useState(false);
  const [deletingAll, setDeletingAll] = useState(false);
  const [investigating, setInvestigating] = useState(false);
  const [openDecision, setOpenDecision] = useState<AdminSanction | null>(null);
  const [liftingBlock, setLiftingBlock] = useState<AdminSignupBlock | null>(null);
  const [clearingFlag, setClearingFlag] = useState(false);
  const [tab, setTab] = useState('moderation');
  const isAdmin = me.data?.role === 'admin';
  // Billing only where plans are sold (docs/14).
  const { billing: sellsPlans } = useInstanceFeatures();

  const lift = useMutation({
    mutationFn: (sanctionId: string) =>
      api.post(`${routes.A}/sanctions/${sanctionId}/revoke`, {
        reason: t('sanction.liftedFromPage'),
      }),
    onSuccess: () => {
      setOpenDecision(null);
      void queryClient.invalidateQueries();
    },
  });

  if (page.isPending) return <Loading />;
  if (page.error) return <LoadError error={page.error} />;
  const u = page.data;
  const inForce = u.sanctions.find(decisionInForce);
  const moderationCount = u.sanctions.length + u.reportsReceived.length;
  // The named relationships open with a report about them or an own investigation on them.
  const investigation = investigations.data?.find(
    (i) => i.userId === u.id && Date.parse(i.expiresAt) > Date.now(),
  );
  const basis: RelationshipsBasis = u.openReportId
    ? { kind: 'report', reportId: u.openReportId }
    : investigation
      ? { kind: 'investigation', until: investigation.expiresAt }
      : null;

  return (
    <>
      <Link
        to="/users"
        className="-ml-1 mb-3 inline-flex h-10 items-center gap-1 rounded-ui px-1 text-sm text-secondary hover:text-primary md:mb-4 md:h-auto"
      >
        <ArrowLeft aria-hidden="true" className="size-4" />
        {t('common:nav.users')}
      </Link>

      <section className="mb-4 flex flex-col gap-5 overflow-hidden rounded-card bg-surface-raised p-5 shadow-raised">
        {u.bannerUrl ? (
          // Their banner, as others see it (5:2), but short: it's to recognise it, and the
          // dialog to remove it shows it whole.
          <img
            data-banner
            src={u.bannerUrl}
            alt={t('reports:report.bannerAlt')}
            draggable={false}
            className="-mx-5 -mt-5 h-36 w-[calc(100%+2.5rem)] max-w-none object-cover"
          />
        ) : null}
        <div className="flex flex-wrap items-center gap-4">
          <Avatar size="xl" name={u.displayName} src={u.avatarUrl} />
          <div className="min-w-0 flex-1">
            <h1 className="flex flex-wrap items-center gap-2 text-2xl font-semibold tracking-tight">
              {u.displayName}
              {u.staffRole ? <Tag tone="accent">{t(`common:roles.${u.staffRole}`)}</Tag> : null}
              {u.isAnonymous ? <Tag>{t('unregistered')}</Tag> : null}
              {u.bot ? <BotTag /> : null}
              {u.botDeveloper ? <Tag>{t('bots:account.inBeta')}</Tag> : null}
              {u.plan !== 'free' ? <Tag tone="accent">{t(`common:plans.${u.plan}`)}</Tag> : null}
            </h1>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
              @{u.username}
              <PresenceNow status={u.status} inVoice={u.inVoiceNow} />
            </p>
          </div>
          {u.bot ? (
            // A bot isn't decided about as a person: its application is suspended (U9).
            <Link
              to="/applications/$id"
              params={{ id: u.id }}
              className="inline-flex h-10 items-center rounded-ui bg-surface-hover px-4 text-sm font-medium text-primary hover:bg-surface-selected md:h-9"
            >
              {t('bots:account.openApplication')}
            </Link>
          ) : u.staffRole ? null : (
            <div className="flex gap-2">
              <RemoveMenu
                owner={{
                  kind: 'user',
                  id: u.id,
                  displayName: u.displayName,
                  username: u.username,
                  avatarUrl: u.avatarUrl,
                  bannerUrl: u.bannerUrl,
                  bio: u.bio,
                  pronouns: u.pronouns,
                  profileLinks: u.profileLinks,
                }}
              />
              <Menu>
                <MenuTrigger asChild>
                  <Button variant="secondary" size="icon" aria-label={t('decisions:page.more')}>
                    <Ellipsis aria-hidden="true" />
                  </Button>
                </MenuTrigger>
                <MenuContent align="end">
                  <MenuItem
                    onSelect={() => {
                      setInvestigating(true);
                    }}
                  >
                    <ScanSearch aria-hidden="true" />
                    {t('decisions:page.investigate')}
                  </MenuItem>
                  {isAdmin ? (
                    <MenuItem
                      danger
                      onSelect={() => {
                        setDeletingAll(true);
                      }}
                    >
                      <MessageSquareX aria-hidden="true" />
                      {t('decisions:page.deleteAll')}
                    </MenuItem>
                  ) : null}
                </MenuContent>
              </Menu>
              <Button
                variant="danger"
                data-decide-open
                onClick={() => {
                  setDeciding(true);
                }}
              >
                {t('decisions:page.decide')}
              </Button>
            </div>
          )}
        </div>

        {u.bio ? (
          <p className="-mt-1 max-w-prose whitespace-pre-wrap break-words text-sm text-secondary">
            {u.bio}
          </p>
        ) : null}
        {/* Klang 0.0.28 (P2, P5): what else the profile shows, and the staff can remove. */}
        {u.pronouns || (u.profileLinks?.length ?? 0) > 0 ? (
          <p data-profile-extras className="-mt-2 flex flex-wrap gap-x-3 gap-y-1 text-sm">
            {u.pronouns ? <span className="text-secondary">{u.pronouns}</span> : null}
            {(u.profileLinks ?? []).map((link) => (
              <span key={link.url} className="break-all text-muted" title={link.url}>
                {link.label ?? link.url}
              </span>
            ))}
          </p>
        ) : null}

        <dl className="grid grid-cols-2 gap-4 border-t border-line pt-4 sm:grid-cols-3 lg:grid-cols-5">
          <Fact label={t('page.email')}>{u.email ?? '—'}</Fact>
          <Fact label={t('page.joined')}>{formatDate(u.createdAt)}</Fact>
          <Fact label={t('page.twoFactor')}>
            {u.twoFactorEnabled ? t('common:yes') : t('common:no')}
          </Fact>
          <Fact label={t('page.reportsMade')}>{formatNumber(u.reportsMade)}</Fact>
          <Fact label={t('common:id')}>
            <span className="font-mono text-xs">{shownId(u.id)}</span>
          </Fact>
        </dl>

        {u.modifiedClient ? (
          // Their app has been seen modified (docs/02, modified clients): it's only
          // recorded and they're warned. It's a hint, not a sanction: in amber and without an
          // action.
          <div
            data-modified-client
            className="flex items-start gap-3 rounded-ui bg-warning/10 px-4 py-3 ring-1 ring-inset ring-warning/40"
          >
            <ShieldAlert aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-warning" />
            <div className="min-w-0 flex-1 text-sm">
              <p className="font-semibold text-warning">
                {t('page.modifiedClient', { when: timeAgo(u.modifiedClient.lastSeenAt) })}
                <span className="font-normal text-muted">
                  {' '}
                  ({formatDate(u.modifiedClient.lastSeenAt)})
                </span>
              </p>
              <p className="mt-1 flex flex-wrap items-center gap-1 text-secondary">
                {u.modifiedClient.signals.map((signal) => (
                  <span key={signal} title={signal}>
                    <Tag tone="warning">{t(`signals.${signal}`)}</Tag>
                  </span>
                ))}
                <span className="ml-1 text-xs text-muted">
                  {t('page.firstSeen', { date: formatDay(u.modifiedClient.firstSeenAt) })}
                </span>
              </p>
            </div>
          </div>
        ) : null}

        {u.signupFlag ? (
          <SignupFlagNotice
            flag={u.signupFlag}
            onClear={() => {
              setClearingFlag(true);
            }}
          />
        ) : null}

        {u.bot ? <BotApplication botId={u.id} /> : null}

        {/* Their profile in each server (Klang 0.0.28, P3), with what can be removed there. */}
        {u.staffRole ? null : (
          <GuildProfiles
            person={{ id: u.id, displayName: u.displayName }}
            profiles={u.guildProfiles}
          />
        )}

        {inForce ? (
          <div className="flex items-start gap-3 rounded-ui bg-danger/10 px-4 py-3 ring-1 ring-inset ring-danger/40">
            <ShieldAlert aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-danger-text" />
            <div className="min-w-0 flex-1 text-sm">
              <p className="font-semibold text-danger-text">
                {inForce.expiresAt
                  ? t('page.sanctionUntil', {
                      sanction: t(`reports:sanctions.${inForce.type}`),
                      date: formatDate(inForce.expiresAt),
                    })
                  : t(`reports:sanctions.${inForce.type}`)}
              </p>
              <p className="text-secondary">
                {inForce.reasonCode
                  ? t(`decisions:reasons.${inForce.reasonCode}.name`)
                  : inForce.reason}
              </p>
            </div>
            <Button
              size="sm"
              variant="secondary"
              disabled={lift.isPending}
              onClick={() => {
                lift.mutate(inForce.id);
              }}
            >
              {t('common:lift')}
            </Button>
          </div>
        ) : null}
      </section>

      <Tabs value={tab} onValueChange={setTab}>
        {/* On mobile the five don't fit: they scroll sideways, edge to edge. */}
        <TabsList
          aria-label={t('page.tabsLabel')}
          className="-mx-4 mb-3 overflow-x-auto px-4 [scrollbar-width:none] sm:mx-0 sm:px-0"
        >
          <Tab value="moderation" count={moderationCount}>
            {t('page.tabs.moderation')}
          </Tab>
          <Tab value="relationships">{t('decisions:page.tabs.relationships')}</Tab>
          <Tab value="conversations" count={u.conversations.length}>
            {t('page.tabs.conversations')}
          </Tab>
          <Tab value="servers" count={u.servers.length}>
            {t('page.tabs.servers')}
          </Tab>
          <Tab value="sessions" count={u.sessions.length}>
            {t('page.tabs.sessions')}
          </Tab>
          {u.applicationCount ? (
            <Tab value="applications" count={u.applicationCount}>
              {t('bots:account.tab')}
            </Tab>
          ) : null}
          <Tab value="audit">{t('decisions:page.tabs.audit')}</Tab>
          {isAdmin && sellsPlans ? <Tab value="billing">{t('page.tabs.billing')}</Tab> : null}
        </TabsList>

        <TabsContent value="moderation" className="grid gap-4 lg:grid-cols-2">
          <div>
            <h2 className="mb-2 text-xs font-medium text-muted">{t('decisions:page.decisions')}</h2>
            <List empty={t('decisions:page.noDecisions')}>
              {u.sanctions.map((s) => (
                <DecisionRow
                  key={s.id}
                  s={s}
                  onOpen={() => {
                    setOpenDecision(s);
                  }}
                />
              ))}
            </List>
          </div>
          <div>
            <h2 className="mb-2 text-xs font-medium text-muted">{t('page.reportsAbout')}</h2>
            <List empty={t('page.noReports')}>
              {u.reportsReceived.map((r) => (
                <li key={r.id}>
                  <Link
                    to="/reports/$id"
                    params={{ id: r.id }}
                    search={{ status: r.status }}
                    className="flex min-h-11 items-center gap-3 px-4 py-2.5 text-sm hover:bg-surface-hover"
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {t(`reports:reasons.${r.reason}`)}
                    </span>
                    <Tag tone={r.status === 'open' ? 'accent' : 'neutral'}>
                      {t(`reports:status.${r.status}`)}
                    </Tag>
                    <span className="shrink-0 text-right text-xs text-muted sm:w-28">
                      {timeAgo(r.createdAt)}
                    </span>
                  </Link>
                </li>
              ))}
            </List>
          </div>
          {u.signupBlocks.length > 0 ? (
            <div className="lg:col-span-2">
              <h2 className="mb-2 text-xs font-medium text-muted">{t('signupBlock.heading')}</h2>
              <List empty="">
                {u.signupBlocks.map((b) => (
                  <SignupBlockRow
                    key={b.id}
                    b={b}
                    onLift={() => {
                      setLiftingBlock(b);
                    }}
                  />
                ))}
              </List>
            </div>
          ) : null}
        </TabsContent>

        <TabsContent value="relationships">
          <Relationships
            userId={u.id}
            name={u.displayName}
            counts={u.relationshipCounts}
            basis={basis}
            isAdmin={isAdmin}
            onInvestigate={() => {
              setInvestigating(true);
            }}
          />
        </TabsContent>

        <TabsContent value="conversations">
          <p className="mb-2 text-sm text-muted">{t('conversations.note')}</p>
          <List empty={t('conversations.empty')}>
            {u.conversations.map((c) => (
              <ConversationRow key={c.channelId} c={c} userId={u.id} />
            ))}
          </List>
        </TabsContent>

        <TabsContent value="servers">
          <List empty={t('page.noServers')}>
            {u.servers.map((s) => (
              <li key={s.id}>
                <Link
                  to="/servers/$id"
                  params={{ id: s.id }}
                  className="flex min-h-11 items-center gap-3 px-4 py-2.5 text-sm hover:bg-surface-hover"
                >
                  <span className="min-w-0 flex-1 truncate">{s.name}</span>
                  {s.isOwner ? <Tag>{t('page.owner')}</Tag> : null}
                </Link>
              </li>
            ))}
          </List>
        </TabsContent>

        <TabsContent value="sessions">
          <Sessions user={u} isAdmin={isAdmin} />
        </TabsContent>

        {tab === 'applications' ? (
          <TabsContent value="applications">
            <OwnApplications userId={u.id} />
          </TabsContent>
        ) : null}

        {tab === 'audit' ? (
          <TabsContent value="audit">
            <AccountAuditLog userId={u.id} />
          </TabsContent>
        ) : null}

        {isAdmin && sellsPlans && tab === 'billing' ? (
          <TabsContent value="billing">
            <Billing
              userId={u.id}
              name={u.displayName}
              canGift={!u.isAnonymous && u.id !== me.data?.user.id}
            />
          </TabsContent>
        ) : null}
      </Tabs>

      <ReasonDialog
        open={liftingBlock !== null}
        onClose={() => {
          setLiftingBlock(null);
        }}
        title={t('signupBlock.liftTitle')}
        description={
          liftingBlock === null
            ? ''
            : t(`signupBlock.liftText.${liftingBlock.kind}`, { value: liftingBlock.value })
        }
        action={t('signupBlock.liftAction')}
        placeholder={t('signupBlock.liftPlaceholder')}
        onConfirm={async (reason) => {
          if (liftingBlock === null) return;
          await api.post(`${routes.A}/signup-blocks/${liftingBlock.id}/lift`, { reason });
          await queryClient.invalidateQueries({ queryKey: ['user', u.id] });
        }}
      />

      <ReasonDialog
        open={clearingFlag}
        onClose={() => {
          setClearingFlag(false);
        }}
        title={t('signupFlag.clearTitle')}
        description={t('signupFlag.clearText')}
        action={t('signupFlag.clear')}
        placeholder={t('signupFlag.clearPlaceholder')}
        onConfirm={async (reason) => {
          if (!u.signupFlag) return;
          await api.post(`${routes.A}/signup-flags/${u.signupFlag.id}/clear`, { reason });
          await queryClient.invalidateQueries({ queryKey: ['user', u.id] });
          await queryClient.invalidateQueries({ queryKey: ['signup-flags'] });
        }}
      />

      <DecisionDialog
        open={deciding}
        onClose={() => {
          setDeciding(false);
        }}
        subject={{ kind: 'user', id: u.id, name: u.displayName }}
      />
      <DecisionDetail
        decision={openDecision}
        onClose={() => {
          setOpenDecision(null);
        }}
        lifting={lift.isPending}
        onLift={(sanctionId) => {
          lift.mutate(sanctionId);
        }}
      />
      {isAdmin ? (
        <DeleteAllMessagesDialog
          open={deletingAll}
          onClose={() => {
            setDeletingAll(false);
          }}
          userId={u.id}
          name={u.displayName}
        />
      ) : null}
      <ReasonDialog
        open={investigating}
        onClose={() => {
          setInvestigating(false);
        }}
        title={t('decisions:page.investigateTitle', { name: u.displayName })}
        description={t('decisions:page.investigateText')}
        action={t('decisions:page.investigateAction')}
        placeholder={t('decisions:page.investigatePlaceholder')}
        onConfirm={async (reason) => {
          await api.post(`${routes.A}/investigations`, { userId: u.id, reason });
          await queryClient.invalidateQueries({ queryKey: ['investigations'] });
        }}
      />
    </>
  );
}
