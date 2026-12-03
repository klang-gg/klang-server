/**
 * An account's relationships (docs/02, the relationships of an account; docs/18, idea 4).
 *
 * - **The counts, for all the staff**: friends, requests received and sent, whom they've
 *   blocked and **by how many they're blocked** (never by whom).
 * - **The list with names**, only with an open report about the account or an own
 *   investigation on it. Without either, the list is a locked card that says what opens it,
 *   with the two ways right there; open, a line says on what grounds and that every page is
 *   recorded.
 * - **Removing**: pending requests (one, or all N: a spammer with hundreds), and friendships
 *   (admins). Never their blocks: removing them would expose them to whoever they blocked.
 */
import type {
  AdminRelationship,
  AdminRelationshipCounts,
  RelationshipListType,
} from '@klang/shared';
import { Avatar, Button, Dialog, DialogContent, cn } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Ban, Lock, UserMinus } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { api } from '../lib/api.js';
import { useRelationships } from '../lib/decisions.js';
import { formatDay, formatNumber, timeLeft } from '../lib/format.js';
import { routes } from '../lib/queries.js';

import { LoadMore } from './common.js';

const TYPES: readonly RelationshipListType[] = [
  'friend',
  'pending_incoming',
  'pending_outgoing',
  'blocked',
];
const COUNT_OF: Record<RelationshipListType, keyof AdminRelationshipCounts> = {
  friend: 'friends',
  pending_incoming: 'incoming',
  pending_outgoing: 'outgoing',
  blocked: 'blocked',
};

/** Why the list is open, from the page (`openReportId`) and the own investigation. */
export type RelationshipsBasis =
  | { readonly kind: 'report'; readonly reportId: string }
  | { readonly kind: 'investigation'; readonly until: string }
  | null;

function Counts({
  counts,
  type,
  onPick,
  open,
}: {
  readonly counts: AdminRelationshipCounts;
  readonly type: RelationshipListType | null;
  readonly onPick: (type: RelationshipListType) => void;
  readonly open: boolean;
}) {
  const { t } = useTranslation('decisions');
  const shown = (n: number) =>
    counts.capped && n >= 10_000 ? t('relationships.moreThan') : formatNumber(n);
  return (
    <ul className="grid grid-cols-2 gap-2 sm:grid-cols-5">
      {TYPES.map((kind) => {
        const n = counts[COUNT_OF[kind]] as number;
        return (
          <li key={kind}>
            <button
              type="button"
              disabled={!open}
              aria-pressed={type === kind}
              onClick={() => {
                onPick(kind);
              }}
              className="flex w-full flex-col items-start gap-0.5 rounded-card bg-surface-raised px-3 py-2.5 text-left shadow-raised outline-none transition-colors duration-150 enabled:hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-hover aria-pressed:bg-surface-hover aria-pressed:ring-1 aria-pressed:ring-inset aria-pressed:ring-line-strong disabled:cursor-default"
            >
              <span className="text-xs text-muted">{t(`relationships.types.${kind}`)}</span>
              <span data-tabular className="text-xl font-semibold tracking-tight">
                {shown(n)}
              </span>
            </button>
          </li>
        );
      })}
      <li>
        <div
          data-blocked-by
          className={cn(
            'flex h-full flex-col items-start gap-0.5 rounded-card px-3 py-2.5 ring-1 ring-inset',
            counts.blockedBy > 4 ? 'bg-danger/[0.06] ring-danger/40' : 'ring-line',
          )}
        >
          <span className="text-xs text-muted">{t('relationships.blockedBy')}</span>
          <span
            data-tabular
            className={cn(
              'text-xl font-semibold tracking-tight',
              counts.blockedBy > 4 && 'text-danger-text',
            )}
          >
            {shown(counts.blockedBy)}
          </span>
        </div>
      </li>
    </ul>
  );
}

/** Without a report or an investigation: what opens the list, and the two ways to it. */
function Locked({ onInvestigate }: { readonly onInvestigate: () => void }) {
  const { t } = useTranslation('decisions');
  return (
    <div
      data-relationships-locked
      className="flex flex-col items-center gap-3 rounded-card px-6 py-10 text-center ring-1 ring-inset ring-line"
    >
      <span className="flex size-12 items-center justify-center rounded-full bg-surface-raised shadow-raised">
        <Lock aria-hidden="true" className="size-5 text-muted" />
      </span>
      <div className="flex max-w-md flex-col gap-1">
        <p className="text-base font-medium text-primary">{t('relationships.locked.title')}</p>
        <p className="text-sm text-muted text-pretty">{t('relationships.locked.text')}</p>
      </div>
      <Button variant="secondary" size="sm" onClick={onInvestigate}>
        {t('relationships.locked.investigate')}
      </Button>
    </div>
  );
}

function Row({
  r,
  canRemove,
  onRemove,
}: {
  readonly r: AdminRelationship;
  readonly canRemove: boolean;
  readonly onRemove: () => void;
}) {
  const { t } = useTranslation('decisions');
  return (
    <li className="flex min-h-12 items-center gap-3 px-4 py-2">
      <Avatar size="sm" name={r.user.displayName} src={r.user.avatarUrl} />
      <Link
        to="/users/$id"
        params={{ id: r.user.id }}
        className="min-w-0 flex-1 truncate rounded-ui text-sm hover:underline"
      >
        <span className="font-medium text-primary">{r.user.displayName}</span>{' '}
        <span className="text-muted">@{r.user.username}</span>
      </Link>
      <span data-tabular className="shrink-0 text-xs text-muted">
        {t('relationships.since', { date: formatDay(r.since) })}
      </span>
      {r.type === 'blocked' ? (
        <Ban aria-label={t('relationships.cantRemoveBlocks')} className="size-4 text-muted" />
      ) : canRemove ? (
        <Button
          size="sm"
          variant="ghost"
          onClick={onRemove}
          aria-label={t('relationships.removeOne', { name: r.user.displayName })}
        >
          <UserMinus aria-hidden="true" />
        </Button>
      ) : null}
    </li>
  );
}

export function Relationships({
  userId,
  name,
  counts,
  basis,
  isAdmin,
  onInvestigate,
}: {
  readonly userId: string;
  readonly name: string;
  readonly counts: AdminRelationshipCounts | undefined;
  readonly basis: RelationshipsBasis;
  readonly isAdmin: boolean;
  /** Opens an investigation on the account (docs/02, `investigations.user_id`). */
  readonly onInvestigate: () => void;
}) {
  const { t } = useTranslation(['decisions', 'common']);
  const queryClient = useQueryClient();
  const open = basis !== null;
  const [type, setType] = useState<RelationshipListType>('pending_incoming');
  const list = useRelationships(userId, type, open);
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  const [removing, setRemoving] = useState<{ all: boolean; ids: string[] } | null>(null);
  const [reason, setReason] = useState('');
  // Pending requests: the staff; friendships: admins; blocks: nobody.
  const canRemove = type === 'friend' ? isAdmin : type !== 'blocked';
  const total = counts ? (counts[COUNT_OF[type]] as number) : 0;

  const remove = useMutation({
    mutationFn: () =>
      api.post(`${routes.A}/users/${userId}/relationships/remove`, {
        type,
        ...(removing?.all ? { all: true } : { targetIds: removing?.ids ?? [] }),
        reason: reason.trim(),
      }),
    onSuccess: () => {
      setRemoving(null);
      setReason('');
      void queryClient.invalidateQueries({ queryKey: ['relationships', userId] });
      void queryClient.invalidateQueries({ queryKey: ['user', userId] });
    },
  });

  if (!counts) return null;
  return (
    <div data-relationships className="flex flex-col gap-4">
      <Counts counts={counts} type={open ? type : null} onPick={setType} open={open} />
      <p className="-mt-1 text-xs text-muted">{t('relationships.blockedByNote')}</p>

      {!open ? (
        <Locked onInvestigate={onInvestigate} />
      ) : (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <p className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-muted">
              <Lock aria-hidden="true" className="size-3 shrink-0" />
              {basis.kind === 'report' ? (
                <span>
                  {t('relationships.basis.report')}{' '}
                  <Link
                    to="/reports/$id"
                    params={{ id: basis.reportId }}
                    className="font-medium text-accent-text hover:underline"
                  >
                    {t('relationships.basis.reportLink')}
                  </Link>
                  {'. '}
                  {t('relationships.basis.logged')}
                </span>
              ) : (
                <span>
                  {t('relationships.basis.investigation', { left: timeLeft(basis.until) })}{' '}
                  {t('relationships.basis.logged')}
                </span>
              )}
            </p>
            {canRemove && total > 0 && type !== 'friend' ? (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setRemoving({ all: true, ids: [] });
                }}
              >
                {t(`relationships.removeAll.${type as 'pending_incoming' | 'pending_outgoing'}`, {
                  count: total,
                })}
              </Button>
            ) : null}
          </div>
          {rows.length === 0 && !list.isPending ? (
            <p className="py-6 text-center text-sm text-muted">
              {t(`relationships.empty.${type}`, { name })}
            </p>
          ) : (
            <ul className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-raised shadow-raised">
              {rows.map((r) => (
                <Row
                  key={r.user.id}
                  r={r}
                  canRemove={canRemove}
                  onRemove={() => {
                    setRemoving({ all: false, ids: [r.user.id] });
                  }}
                />
              ))}
            </ul>
          )}
          <LoadMore
            hasMore={list.hasNextPage}
            loading={list.isFetchingNextPage}
            onLoad={() => {
              void list.fetchNextPage();
            }}
          />
        </div>
      )}

      <Dialog
        open={removing !== null}
        onOpenChange={(next) => {
          if (!next) setRemoving(null);
        }}
      >
        <DialogContent
          title={
            removing?.all
              ? t(`relationships.removeAll.${type as 'pending_incoming' | 'pending_outgoing'}`, {
                  count: total,
                })
              : t(
                  `relationships.removeTitle.${type as 'friend' | 'pending_incoming' | 'pending_outgoing'}`,
                )
          }
          description={t('relationships.removeText', { name })}
          footer={
            <>
              <Button
                variant="ghost"
                onClick={() => {
                  setRemoving(null);
                }}
              >
                {t('common:cancel')}
              </Button>
              <Button
                variant="danger"
                disabled={reason.trim().length < 3 || remove.isPending}
                onClick={() => {
                  remove.mutate();
                }}
              >
                {removing?.all
                  ? t('relationships.removeAllAction', { count: total })
                  : t('relationships.removeAction')}
              </Button>
            </>
          }
        >
          <textarea
            value={reason}
            rows={3}
            maxLength={1000}
            aria-label={t('relationships.reason')}
            placeholder={t('relationships.reasonPlaceholder')}
            onChange={(event) => {
              setReason(event.target.value);
            }}
            className="w-full resize-none rounded-ui bg-surface-ground px-3 py-2 text-base text-primary outline-none ring-1 ring-inset ring-line placeholder:text-muted focus:ring-2 focus:ring-accent-hover/70"
          />
          {remove.error ? (
            <p role="alert" className="mt-2 text-sm text-danger-text">
              {remove.error.message}
            </p>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
