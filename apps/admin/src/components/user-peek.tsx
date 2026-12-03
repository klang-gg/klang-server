/**
 * A quick look at an account without leaving the queue (docs/18, detail 12): who they are, what
 * they've had and whether something is in force, in a card next to the name. It reads the same
 * page as the account's (`GET /users/:id`, which stays in the audit log as a view), so opening
 * the page afterwards is instant. P opens it from the report; Escape or clicking outside closes
 * it and the focus goes back to the name.
 */
import type { AdminSanction } from '@klang/shared';
import { Avatar, Button, Popover, PopoverContent, PopoverTrigger } from '@klang/ui';
import { Link } from '@tanstack/react-router';
import { ShieldAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { formatDay, formatNumber, timeAgo } from '../lib/format.js';
import { useUser } from '../lib/queries.js';

import { Tag } from './common.js';

/** In force now: a ban, a suspension or a limit that hasn't ended nor been lifted. */
export function inForce(s: AdminSanction): boolean {
  return s.inForce && s.revokedAt === null && s.type !== 'warning' && s.type !== 'content_removal';
}

function Figure({
  label,
  value,
  alert,
}: {
  readonly label: string;
  readonly value: number;
  readonly alert?: boolean;
}) {
  return (
    <div className="min-w-0">
      <dt className="truncate text-xs text-muted">{label}</dt>
      <dd
        data-tabular
        className={alert ? 'text-base font-semibold text-danger-text' : 'text-base font-semibold'}
      >
        {formatNumber(value)}
      </dd>
    </div>
  );
}

function PeekBody({ userId }: { readonly userId: string }) {
  const { t } = useTranslation(['decisions', 'reports', 'users', 'common']);
  const page = useUser(userId);
  if (page.isPending) {
    return (
      <div aria-hidden="true" className="flex animate-pulse flex-col gap-3 p-4">
        <div className="flex items-center gap-3">
          <div className="size-10 rounded-full bg-surface-hover" />
          <div className="h-4 w-32 rounded-ui bg-surface-hover" />
        </div>
        <div className="h-12 rounded-ui bg-surface-hover" />
      </div>
    );
  }
  if (page.error) return <p className="p-4 text-sm text-danger-text">{page.error.message}</p>;
  const u = page.data;
  const current = u.sanctions.find(inForce);
  const recent = u.sanctions.slice(0, 3);
  return (
    <div data-user-peek className="flex flex-col">
      <div className="flex items-center gap-3 p-4 pb-3">
        <Avatar size="lg" name={u.displayName} src={u.avatarUrl} />
        <div className="min-w-0 flex-1 leading-tight">
          <p className="flex items-center gap-1.5 truncate text-base font-semibold">
            <span className="truncate">{u.displayName}</span>
            {u.isAnonymous ? <Tag>{t('users:unregistered')}</Tag> : null}
            {u.plan !== 'free' ? <Tag tone="accent">{t(`common:plans.${u.plan}`)}</Tag> : null}
          </p>
          <p className="truncate text-sm text-muted">@{u.username}</p>
          <p className="truncate text-xs text-muted">
            {t('peek.joined', { date: formatDay(u.createdAt) })}
          </p>
        </div>
      </div>
      {current ? (
        <p className="mx-4 mb-3 flex items-start gap-2 rounded-ui bg-danger/10 px-3 py-2 text-sm text-danger-text ring-1 ring-inset ring-danger/40">
          <ShieldAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          {current.expiresAt
            ? t('peek.inForceUntil', {
                what: t(`reports:sanctions.${current.type}`),
                date: formatDay(current.expiresAt),
              })
            : t(`reports:sanctions.${current.type}`)}
        </p>
      ) : null}
      <dl className="grid grid-cols-3 gap-3 border-y border-line px-4 py-3">
        <Figure
          label={t('peek.reportsAbout')}
          value={u.reportsReceived.length}
          alert={u.reportsReceived.length > 2}
        />
        <Figure label={t('peek.decisions')} value={u.sanctions.length} />
        <Figure
          label={t('peek.blockedBy')}
          value={u.relationshipCounts?.blockedBy ?? 0}
          alert={(u.relationshipCounts?.blockedBy ?? 0) > 4}
        />
      </dl>
      <div className="flex flex-col gap-1 px-4 py-3">
        <p className="text-xs font-medium text-muted">{t('peek.lastDecisions')}</p>
        {recent.length === 0 ? (
          <p className="text-sm text-muted">{t('peek.noDecisions')}</p>
        ) : (
          <ul className="flex flex-col gap-1">
            {recent.map((s) => (
              <li key={s.id} className="flex items-baseline gap-2 text-sm">
                <span className="shrink-0 font-medium">{t(`reports:sanctions.${s.type}`)}</span>
                <span className="min-w-0 flex-1 truncate text-secondary">
                  {s.reasonCode ? t(`reasons.${s.reasonCode}.name`) : s.reason}
                </span>
                <span className="shrink-0 text-xs text-muted">{timeAgo(s.createdAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="flex justify-end border-t border-line px-4 py-3">
        <Button asChild size="sm" variant="secondary">
          <Link to="/users/$id" params={{ id: u.id }}>
            {t('peek.openPage')}
          </Link>
        </Button>
      </div>
    </div>
  );
}

export function UserPeek({
  userId,
  children,
  open,
  onOpenChange,
}: {
  readonly userId: string;
  /** The trigger: the name, as a button. */
  readonly children: ReactNode;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
}) {
  const { t } = useTranslation('decisions');
  return (
    <Popover {...(open === undefined ? {} : { open })} {...(onOpenChange ? { onOpenChange } : {})}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent side="bottom" align="start" label={t('peek.label')} className="w-80">
        <PeekBody userId={userId} />
      </PopoverContent>
    </Popover>
  );
}
