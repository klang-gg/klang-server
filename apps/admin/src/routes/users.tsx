/**
 * Users: every account, or only who's online, in voice or sanctioned. Search by name,
 * username, email or id, within the chosen filter.
 *
 * "Modified client" is another list (docs/02, modified clients): the accounts whose
 * app has been seen modified, from the most recent last time to the oldest. There's no
 * search in it: they're few, and each one leads to its page.
 *
 * Since 0.0.26 (docs/18, the signup blocks of 0.0.26), two more: the new accounts flagged for coming
 * from the IP of someone sanctioned (to review or reviewed), and the refused sign-ups, searched
 * by email or IP to answer whoever writes to the contact address.
 *
 * The `filter` search parameter (and its values) is part of the URL: it keeps its name.
 */
import {
  SIGNUP_FLAG_STATUSES,
  signupAttemptSearch,
  type AdminSignupFlagRow,
  type SignupFlagStatus,
} from '@klang/shared';
import { Avatar } from '@klang/ui';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

import {
  SearchBox,
  PageHeader,
  Loading,
  PresenceNow,
  Tag,
  LoadError,
  LoadMore,
  Empty,
} from '../components/common.js';
import { formatDay, formatDate, formatNumber, timeAgo } from '../lib/format.js';
import {
  useInstanceFeatures,
  useModifiedClients,
  useOverview,
  useSignupAttempts,
  useSignupFlags,
  useUsers,
  type UserFilter,
} from '../lib/queries.js';

/**
 * The filters, with their texts in `users:list.filters.<name>` (its tab and what it says when
 * it's empty). The values are the URL's `filter`: wire.
 */
const FILTERS = [
  { value: undefined, name: 'all' },
  { value: 'online', name: 'online' },
  { value: 'voice', name: 'inVoice' },
  { value: 'sanctioned', name: 'sanctioned' },
  { value: 'modified', name: 'modified' },
  { value: 'flagged', name: 'flagged' },
  { value: 'refused', name: 'refused' },
] as const satisfies readonly { value: UserFilter | undefined; name: string }[];

export function Users() {
  const { t } = useTranslation('users');
  const { q = '', filter: filter, review: cleared } = useSearch({ from: '/panel/users' });
  const review: SignupFlagStatus = cleared ?? 'pending';
  const navigate = useNavigate();
  const overview = useOverview();
  const chosen = FILTERS.find((f) => f.value === filter) ?? FILTERS[0];
  const search = useCallback(
    (value: string) => {
      void navigate({
        to: '/users',
        search: { ...(value === '' ? {} : { q: value }), ...(filter ? { filter: filter } : {}) },
      });
    },
    [navigate, filter],
  );
  const countFor = (value: UserFilter | undefined): number | null =>
    value === 'online'
      ? (overview.data?.online ?? null)
      : value === 'voice'
        ? (overview.data?.inVoice ?? null)
        : null;

  return (
    <>
      <PageHeader title={t('list.title')} description={t('list.description')} />
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <div role="tablist" aria-label={t('list.filtersLabel')} className="flex flex-wrap gap-1">
          {FILTERS.map((f) => {
            const n = countFor(f.value);
            return (
              <button
                key={f.name}
                role="tab"
                type="button"
                aria-selected={filter === f.value}
                onClick={() => {
                  void navigate({
                    to: '/users',
                    search: { ...(q === '' ? {} : { q }), ...(f.value ? { filter: f.value } : {}) },
                  });
                }}
                className="h-8 rounded-full px-3 text-sm font-medium text-secondary hover:bg-surface-hover aria-selected:bg-surface-selected aria-selected:text-primary"
              >
                {t(`list.filters.${f.name}.label`)}
                {n !== null ? (
                  <span data-tabular className="ml-1.5 text-muted">
                    {formatNumber(n)}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
        {filter === 'modified' ? null : filter === 'flagged' ? (
          <ReviewTabs review={review} />
        ) : (
          <div className="ml-auto w-full max-w-sm">
            <SearchBox
              key={filter === 'refused' ? 'refused' : 'users'}
              value={q}
              onChange={search}
              placeholder={t(filter === 'refused' ? 'list.refusedSearch' : 'list.search')}
            />
          </div>
        )}
      </div>
      {filter === 'modified' ? (
        <ModifiedClients empty={t(`list.filters.${chosen.name}.empty`)} />
      ) : filter === 'flagged' ? (
        <FlaggedSignups review={review} />
      ) : filter === 'refused' ? (
        <RefusedSignups q={q} />
      ) : (
        <UserList q={q} filter={filter} empty={t(`list.filters.${chosen.name}.empty`)} />
      )}
    </>
  );
}

/** To review or reviewed, in the URL (`review=cleared`). */
function ReviewTabs({ review }: { readonly review: SignupFlagStatus }) {
  const { t } = useTranslation('users');
  const navigate = useNavigate();
  return (
    <div role="tablist" aria-label={t('list.reviewLabel')} className="ml-auto flex gap-1">
      {SIGNUP_FLAG_STATUSES.map((status) => (
        <button
          key={status}
          role="tab"
          type="button"
          aria-selected={review === status}
          onClick={() => {
            void navigate({
              to: '/users',
              search: { filter: 'flagged', ...(status === 'cleared' ? { review: 'cleared' } : {}) },
            });
          }}
          className="h-8 rounded-ui px-3 text-sm font-medium text-secondary hover:bg-surface-hover aria-selected:bg-surface-selected aria-selected:text-primary"
        >
          {t(`list.review.${status}`)}
        </button>
      ))}
    </div>
  );
}

/** Whoever was sanctioned, by name, or "someone sanctioned" if it can't be said. */
function sanctionedName(
  sanction: AdminSignupFlagRow['flag']['sanction'],
  t: (key: 'list.someoneSanctioned') => string,
): string {
  return sanction?.user?.displayName ?? t('list.someoneSanctioned');
}

/**
 * The new accounts created from the IP of someone sanctioned (docs/02, `signup_flags`): who,
 * from which IP and whose, and when; the reviewed ones say who reviewed them. Each row leads to
 * the account, which has the flag and the button to clear it.
 */
function FlaggedSignups({ review }: { readonly review: SignupFlagStatus }) {
  const { t } = useTranslation(['users', 'common']);
  const list = useSignupFlags(review);
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <>
      {list.isPending ? (
        <Loading />
      ) : list.error ? (
        <LoadError error={list.error} />
      ) : rows.length === 0 ? (
        <Empty>
          {review === 'pending' ? t('list.filters.flagged.empty') : t('list.clearedEmpty')}
        </Empty>
      ) : (
        <ul
          aria-label={t('list.flaggedLabel')}
          className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-raised shadow-raised"
        >
          {rows.map((u) => (
            <li key={u.flag.id} data-signup-flag>
              <Link
                to="/users/$id"
                params={{ id: u.id }}
                className="flex items-center gap-3 px-4 py-2.5 transition-colors duration-150 hover:bg-surface-hover"
              >
                <Avatar size="md" name={u.displayName} src={u.avatarUrl} />
                <div className="min-w-0 flex-1 leading-tight">
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-semibold">
                    <span className="min-w-0 max-w-full truncate">{u.displayName}</span>
                    {u.sanctioned ? <Tag tone="bad">{t('list.sanctioned')}</Tag> : null}
                    {u.isAnonymous ? <Tag>{t('unregistered')}</Tag> : null}
                  </p>
                  <p className="mt-0.5 truncate text-xs text-muted">
                    {t('list.fromIpOf', {
                      ip: u.flag.value,
                      name: sanctionedName(u.flag.sanction, t),
                    })}
                  </p>
                </div>
                <span className="shrink-0 text-right text-xs leading-tight">
                  <span className="block text-secondary" title={formatDate(u.flag.createdAt)}>
                    {t('list.signedUp', { when: timeAgo(u.flag.createdAt) })}
                  </span>
                  {u.flag.clearedAt ? (
                    <span className="mt-0.5 block text-muted" title={formatDate(u.flag.clearedAt)}>
                      {t('list.reviewedBy', {
                        name: u.flag.clearedBy?.displayName ?? t('common:deletedUser'),
                      })}
                    </span>
                  ) : null}
                </span>
              </Link>
            </li>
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
    </>
  );
}

/**
 * The refused sign-ups (docs/02, `signup_attempts`), searched by email or IP: to answer whoever
 * writes to the contact address. When, which email (or none) and IP, the device, and whose sanction
 * blocked it, linked. Nothing until something that looks like an email or an IP is typed.
 */
function RefusedSignups({ q }: { readonly q: string }) {
  const { t } = useTranslation(['users', 'common']);
  const valid = signupAttemptSearch(q) !== null;
  const list = useSignupAttempts(q);
  // Where people who are refused write: this instance's `CONTACT_EMAIL` (0.0.30), if it has one.
  const { contactEmail } = useInstanceFeatures();
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  if (!valid) {
    const hint =
      contactEmail === null
        ? t('list.refusedHintNoContact')
        : t('list.refusedHint', { contact: contactEmail });
    return <Empty>{q.trim() === '' ? hint : t('list.refusedInvalid')}</Empty>;
  }
  return (
    <>
      {list.isPending ? (
        <Loading />
      ) : list.error ? (
        <LoadError error={list.error} />
      ) : rows.length === 0 ? (
        <Empty>{t('list.filters.refused.empty')}</Empty>
      ) : (
        <ul
          aria-label={t('list.refusedLabel')}
          className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-raised shadow-raised"
        >
          {rows.map((a) => (
            <li
              key={a.id}
              data-signup-attempt
              className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5"
            >
              <div className="min-w-0 flex-1 basis-56 leading-tight">
                <p className="truncate text-sm font-medium text-primary">
                  {a.email ?? <span className="text-secondary">{t('list.anonymousSignup')}</span>}
                </p>
                <p className="mt-0.5 flex min-w-0 flex-wrap gap-x-3 text-xs text-muted">
                  {a.ip ? <span className="font-mono">{a.ip}</span> : null}
                  {a.device ? <span className="font-mono">{a.device}</span> : null}
                </p>
              </div>
              <span className="min-w-0 basis-48 text-xs text-secondary">
                {a.sanction?.user ? (
                  <Link
                    to="/users/$id"
                    params={{ id: a.sanction.user.id }}
                    className="text-accent-text hover:underline"
                  >
                    {t('list.refusedBy', { name: a.sanction.user.displayName })}
                  </Link>
                ) : (
                  t('list.refusedBy', { name: t('list.someoneSanctioned') })
                )}
              </span>
              <span
                className="shrink-0 text-right text-xs text-muted sm:w-28"
                title={formatDate(a.createdAt)}
              >
                {timeAgo(a.createdAt)}
              </span>
            </li>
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
    </>
  );
}

function UserList({
  q,
  filter,
  empty,
}: {
  readonly q: string;
  readonly filter: Exclude<UserFilter, 'modified' | 'flagged' | 'refused'> | undefined;
  readonly empty: string;
}) {
  const { t } = useTranslation(['users', 'common']);
  const users = useUsers(q, filter);
  const rows = users.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <>
      {users.isPending ? (
        <Loading />
      ) : users.error ? (
        <LoadError error={users.error} />
      ) : rows.length === 0 ? (
        <Empty>{q === '' ? empty : t('list.filters.all.empty')}</Empty>
      ) : (
        <ul
          aria-label={t('list.title')}
          className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-raised shadow-raised"
        >
          {rows.map((u) => (
            <li key={u.id}>
              <Link
                to="/users/$id"
                params={{ id: u.id }}
                className="flex items-center gap-3 px-4 py-2.5 transition-colors duration-150 hover:bg-surface-hover"
              >
                <Avatar size="md" name={u.displayName} src={u.avatarUrl} />
                <div className="min-w-0 flex-1 leading-tight">
                  {/* The name is truncated and, if they don't fit, the tags drop to their own line. */}
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-semibold">
                    <span className="min-w-0 max-w-full truncate">{u.displayName}</span>
                    {u.staffRole ? (
                      <Tag tone="accent">{t(`common:roles.${u.staffRole}`)}</Tag>
                    ) : null}
                    {u.sanctioned ? <Tag tone="bad">{t('list.sanctioned')}</Tag> : null}
                    {u.isAnonymous ? <Tag>{t('unregistered')}</Tag> : null}
                  </p>
                  <p className="mt-0.5 flex min-w-0 gap-x-2 text-xs text-muted">
                    <span className="min-w-0 shrink-0 truncate">@{u.username}</span>
                    {u.email ? <span className="min-w-0 truncate">{u.email}</span> : null}
                  </p>
                </div>
                <span className="hidden w-52 sm:block">
                  <PresenceNow status={u.status} inVoice={u.inVoiceNow} />
                </span>
                <span className="hidden w-36 text-right text-xs text-muted md:block">
                  {t('list.joined', { date: formatDate(u.createdAt) })}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
      <LoadMore
        hasMore={users.hasNextPage}
        loading={users.isFetchingNextPage}
        onLoad={() => {
          void users.fetchNextPage();
        }}
      />
    </>
  );
}

/**
 * The accounts with a modified client: who, what was seen the last time and when (and,
 * dimmed, since when). Each row leads to its page.
 */
function ModifiedClients({ empty }: { readonly empty: string }) {
  const { t } = useTranslation('users');
  const list = useModifiedClients();
  const rows = list.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <>
      {list.isPending ? (
        <Loading />
      ) : list.error ? (
        <LoadError error={list.error} />
      ) : rows.length === 0 ? (
        <Empty>{empty}</Empty>
      ) : (
        <ul
          aria-label={t('list.modifiedLabel')}
          className="flex flex-col divide-y divide-line overflow-hidden rounded-card bg-surface-raised shadow-raised"
        >
          {rows.map((u) => (
            <li key={u.id}>
              <Link
                to="/users/$id"
                params={{ id: u.id }}
                className="flex items-center gap-3 px-4 py-2.5 transition-colors duration-150 hover:bg-surface-hover"
              >
                <Avatar size="md" name={u.displayName} src={u.avatarUrl} />
                <div className="min-w-0 flex-1 leading-tight">
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm font-semibold">
                    <span className="min-w-0 max-w-full truncate">{u.displayName}</span>
                    <span className="min-w-0 truncate text-xs font-normal text-muted">
                      @{u.username}
                    </span>
                  </p>
                  <p className="mt-1 flex flex-wrap gap-1">
                    {u.signals.map((signal) => (
                      <span key={signal} title={signal}>
                        <Tag tone="warning">{t(`signals.${signal}`)}</Tag>
                      </span>
                    ))}
                  </p>
                </div>
                <span className="shrink-0 text-right text-xs leading-tight">
                  <span className="block text-secondary" title={formatDate(u.lastSeenAt)}>
                    {t('list.lastSeen', { when: timeAgo(u.lastSeenAt) })}
                  </span>
                  <span className="mt-0.5 block text-muted" title={formatDate(u.firstSeenAt)}>
                    {t('list.since', { date: formatDay(u.firstSeenAt) })}
                  </span>
                </span>
              </Link>
            </li>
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
    </>
  );
}
