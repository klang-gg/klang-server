/**
 * Developers (beta) (Klang 0.0.25, U9; docs/07 point 9; admins only): the accounts in the bots
 * beta. Only they see Settings › Developers, create applications and install bots (docs/02,
 * `bot_developers`). An admin adds one by username or id, with a note on why; removing one
 * suspends their applications at once, and adding them back lifts only that.
 *
 * The "Requests" tab (U15): the pending requests to join, from `/developers` in the app. Approving
 * adds the account like the form above (what they want to build is the note); rejecting takes an
 * optional reason, which the person reads. Both tell them in their bell.
 */
import {
  BOT_BETA_REQUEST_REASON_MAX_LENGTH,
  ErrorCode,
  type AdminBotBetaRequest,
  type AdminBotDeveloper,
} from '@klang/shared';
import {
  Avatar,
  Button,
  Dialog,
  DialogContent,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  cn,
} from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearch } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import {
  Empty,
  LoadError,
  LoadMore,
  Loading,
  PageHeader,
  Section,
  Tag,
} from '../components/common.js';
import { VerificationQueue } from '../components/verification.js';
import { ApiRequestError, api } from '../lib/api.js';
import { accountOf, requestLink } from '../lib/bots.js';
import { formatDate, formatDay } from '../lib/format.js';
import { routes, useBotBetaRequests, useBotDevelopers } from '../lib/queries.js';

const FIELD =
  'h-10 w-full rounded-ui bg-surface-ground px-3 text-base outline-none ring-1 ring-inset ring-line placeholder:text-muted focus:ring-2 focus:ring-accent-hover md:h-9 md:text-sm';

function FormField({
  label,
  help,
  children,
  className,
}: {
  readonly label: string;
  readonly help?: string;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <label className={cn('flex min-w-0 flex-col gap-1.5', className)}>
      <span className="text-xs font-medium text-secondary">{label}</span>
      {children}
      {help ? <span className="text-xs text-muted">{help}</span> : null}
    </label>
  );
}

function AddDeveloper() {
  const { t } = useTranslation('bots');
  const queryClient = useQueryClient();
  const [who, setWho] = useState('');
  const [note, setNote] = useState('');
  const [added, setAdded] = useState<string | null>(null);

  const add = useMutation({
    mutationFn: () =>
      api.post<AdminBotDeveloper>(`${routes.A}/bot-developers`, {
        ...accountOf(who),
        note: note.trim(),
      }),
    onSuccess: (developer) => {
      setAdded(developer.user.displayName);
      setWho('');
      setNote('');
      void queryClient.invalidateQueries({ queryKey: ['bot-developers'] });
    },
  });

  return (
    <Section title={t('developers.addTitle')} className="mb-6">
      <form
        data-add-developer
        className="grid gap-3 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_auto] sm:items-start"
        onSubmit={(event) => {
          event.preventDefault();
          setAdded(null);
          if (who.trim() !== '' && !add.isPending) add.mutate();
        }}
      >
        <FormField label={t('developers.who')}>
          <input
            className={FIELD}
            value={who}
            autoComplete="off"
            spellCheck={false}
            placeholder={t('developers.whoPlaceholder')}
            onChange={(event) => {
              setWho(event.target.value);
            }}
          />
        </FormField>
        <FormField label={t('developers.note')} help={t('developers.noteHelp')}>
          <input
            className={FIELD}
            value={note}
            maxLength={500}
            placeholder={t('developers.notePlaceholder')}
            onChange={(event) => {
              setNote(event.target.value);
            }}
          />
        </FormField>
        <Button
          type="submit"
          className="sm:mt-[22px]"
          disabled={who.trim() === '' || add.isPending}
        >
          {add.isPending ? t('developers.adding') : t('developers.add')}
        </Button>
      </form>
      {add.error ? (
        <p role="alert" className="mt-3 text-sm text-danger-text">
          {add.error instanceof ApiRequestError && add.error.code === ErrorCode.UNKNOWN_USER
            ? t('developers.notFound')
            : add.error.message}
        </p>
      ) : added ? (
        <p role="status" className="mt-3 text-sm text-online">
          {t('developers.added', { name: added })}
        </p>
      ) : null}
    </Section>
  );
}

function DeveloperRow({
  d,
  onRemove,
}: {
  readonly d: AdminBotDeveloper;
  readonly onRemove: () => void;
}) {
  const { t } = useTranslation('bots');
  return (
    <li
      data-bot-developer={d.user.id}
      className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-card bg-surface-raised px-4 py-3 shadow-raised"
    >
      {/* Who, on two lines: the name never gives way to the username. */}
      <Link
        to="/users/$id"
        params={{ id: d.user.id }}
        className="flex min-w-0 flex-1 basis-52 items-center gap-3 rounded-ui hover:underline"
      >
        <Avatar size="md" name={d.user.displayName} src={d.user.avatarUrl} />
        <span className="min-w-0">
          <span className="block truncate text-sm font-medium text-primary">
            {d.user.displayName}
          </span>
          <span className="block truncate text-xs text-muted">@{d.user.username}</span>
        </span>
      </Link>
      <span className="flex min-w-0 flex-[2] basis-72 flex-col gap-1">
        <span className="flex flex-wrap items-center gap-1.5">
          <Tag tone={d.applicationCount > 0 ? 'accent' : 'neutral'}>
            {t('developers.applications', { count: d.applicationCount })}
          </Tag>
          {d.termsAcceptedAt ? (
            <span title={formatDate(d.termsAcceptedAt)}>
              <Tag tone="good">{t('developers.termsAccepted')}</Tag>
            </span>
          ) : (
            <Tag>{t('developers.termsPending')}</Tag>
          )}
        </span>
        <span className="truncate text-sm text-secondary" title={d.note}>
          {d.note === '' ? <span className="text-muted">{t('developers.noNote')}</span> : d.note}
        </span>
      </span>
      <span className="text-xs text-muted sm:w-52 sm:text-right" title={formatDate(d.createdAt)}>
        {d.grantedBy
          ? t('developers.addedBy', { date: formatDay(d.createdAt), name: d.grantedBy.displayName })
          : t('developers.addedOn', { date: formatDay(d.createdAt) })}
      </span>
      <Button size="sm" variant="ghost" data-remove-developer onClick={onRemove}>
        {t('developers.remove')}
      </Button>
    </li>
  );
}

function RemoveDeveloper({
  developer,
  onClose,
}: {
  readonly developer: AdminBotDeveloper | null;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation(['bots', 'common']);
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: (userId: string) => api.delete(`${routes.A}/bot-developers/${userId}`),
    onSuccess: () => {
      void queryClient.invalidateQueries();
      onClose();
    },
  });
  const count = developer?.applicationCount ?? 0;
  return (
    <Dialog
      open={developer !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        title={developer ? t('developers.removeTitle', { name: developer.user.displayName }) : ''}
        description={
          count === 0 ? t('developers.removeTextNone') : t('developers.removeText', { count })
        }
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('common:cancel')}
            </Button>
            <Button
              variant="danger"
              data-remove-developer-confirm
              disabled={remove.isPending}
              onClick={() => {
                if (developer) remove.mutate(developer.user.id);
              }}
            >
              {t('developers.removeAction')}
            </Button>
          </>
        }
      >
        {remove.error ? (
          <p role="alert" className="text-sm text-danger-text">
            {remove.error.message}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

// --- The requests to join (U15) ---

function RejectRequest({
  request,
  onClose,
  onDone,
}: {
  readonly request: AdminBotBetaRequest | null;
  readonly onClose: () => void;
  readonly onDone: (name: string) => void;
}) {
  const { t } = useTranslation(['bots', 'common']);
  const queryClient = useQueryClient();
  const [reason, setReason] = useState('');
  const reject = useMutation({
    mutationFn: (id: string) =>
      api.post(`${routes.A}/bot-beta-requests/${id}/reject`, { reason: reason.trim() }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['bot-beta-requests'] });
      if (request) onDone(request.user.displayName);
      setReason('');
      onClose();
    },
  });
  return (
    <Dialog
      open={request !== null}
      onOpenChange={(next) => {
        if (!next) {
          reject.reset();
          onClose();
        }
      }}
    >
      <DialogContent
        title={request ? t('requests.rejectTitle', { name: request.user.displayName }) : ''}
        description={t('requests.rejectText')}
        footer={
          <>
            <Button variant="ghost" onClick={onClose}>
              {t('common:cancel')}
            </Button>
            <Button
              variant="danger"
              data-reject-request-confirm
              disabled={reject.isPending}
              onClick={() => {
                if (request) reject.mutate(request.id);
              }}
            >
              {t('requests.rejectAction')}
            </Button>
          </>
        }
      >
        <FormField label={t('requests.reason')} help={t('requests.reasonHelp')}>
          <textarea
            value={reason}
            rows={3}
            maxLength={BOT_BETA_REQUEST_REASON_MAX_LENGTH}
            placeholder={t('requests.reasonPlaceholder')}
            className={cn(FIELD, 'h-auto resize-none py-2 md:h-auto')}
            onChange={(event) => {
              setReason(event.target.value);
            }}
          />
        </FormField>
        {reject.error ? (
          <p role="alert" className="mt-3 text-sm text-danger-text">
            {reject.error.message}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function RequestRow({
  r,
  onReject,
  onApproved,
}: {
  readonly r: AdminBotBetaRequest;
  readonly onReject: () => void;
  readonly onApproved: (name: string) => void;
}) {
  const { t } = useTranslation('bots');
  const queryClient = useQueryClient();
  const link = requestLink(r.link);
  const approve = useMutation({
    mutationFn: () => api.post(`${routes.A}/bot-beta-requests/${r.id}/approve`),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['bot-beta-requests'] });
      void queryClient.invalidateQueries({ queryKey: ['bot-developers'] });
      onApproved(r.user.displayName);
    },
  });
  return (
    <li
      data-bot-beta-request={r.id}
      className="flex flex-col gap-3 rounded-card bg-surface-raised px-4 py-3 shadow-raised"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {/* Who, on two lines: the name never gives way to the username. */}
        <Link
          to="/users/$id"
          params={{ id: r.user.id }}
          className="flex min-w-0 flex-1 basis-52 items-center gap-3 rounded-ui hover:underline"
        >
          <Avatar size="md" name={r.user.displayName} src={r.user.avatarUrl} />
          <span className="min-w-0">
            <span className="block truncate text-sm font-medium text-primary">
              {r.user.displayName}
            </span>
            <span className="block truncate text-xs text-muted">@{r.user.username}</span>
          </span>
        </Link>
        <span className="text-xs text-muted" title={formatDate(r.createdAt)}>
          {t('requests.sentOn', { date: formatDay(r.createdAt) })}
        </span>
      </div>
      <p className="whitespace-pre-line text-sm text-primary [overflow-wrap:anywhere]">{r.text}</p>
      {link ? (
        <a
          href={link.href}
          target="_blank"
          rel="noopener noreferrer nofollow"
          className="w-fit max-w-full truncate text-sm text-accent-text underline-offset-4 hover:underline"
        >
          {link.label}
        </a>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {/* Quiet, like every row action here: a column of violets would say nothing. */}
        <Button
          size="sm"
          variant="secondary"
          data-approve-request
          disabled={approve.isPending}
          onClick={() => {
            approve.mutate();
          }}
        >
          {approve.isPending ? t('requests.approving') : t('requests.approve')}
        </Button>
        <Button size="sm" variant="ghost" data-reject-request onClick={onReject}>
          {t('requests.reject')}
        </Button>
        {approve.error ? (
          <p role="alert" className="text-sm text-danger-text">
            {approve.error.message}
          </p>
        ) : null}
      </div>
    </li>
  );
}

function BetaRequests() {
  const { t } = useTranslation('bots');
  const requests = useBotBetaRequests();
  const [rejecting, setRejecting] = useState<AdminBotBetaRequest | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const list = requests.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <>
      <p className="mb-4 max-w-2xl text-sm text-secondary text-pretty">{t('requests.intro')}</p>
      {done ? (
        <p role="status" className="mb-4 text-sm text-online">
          {done}
        </p>
      ) : null}
      {requests.isPending ? (
        <Loading />
      ) : requests.error ? (
        <LoadError error={requests.error} />
      ) : list.length === 0 ? (
        <Empty>{t('requests.empty')}</Empty>
      ) : (
        <>
          <ul aria-label={t('requests.list')} className="flex flex-col gap-1.5">
            {list.map((r) => (
              <RequestRow
                key={r.id}
                r={r}
                onReject={() => {
                  setDone(null);
                  setRejecting(r);
                }}
                onApproved={(name) => {
                  setDone(t('requests.approved', { name }));
                }}
              />
            ))}
          </ul>
          <LoadMore
            hasMore={requests.hasNextPage}
            loading={requests.isFetchingNextPage}
            onLoad={() => {
              void requests.fetchNextPage();
            }}
          />
        </>
      )}
      <RejectRequest
        request={rejecting}
        onClose={() => {
          setRejecting(null);
        }}
        onDone={(name) => {
          setDone(t('requests.rejected', { name }));
        }}
      />
    </>
  );
}

// --- The page ---

export function BotDevelopers() {
  const { t } = useTranslation('bots');
  const search = useSearch({ from: '/panel/developers' });
  const navigate = useNavigate();
  const view = search.view ?? 'list';

  return (
    <>
      <PageHeader title={t('developers.title')} description={t('developers.description')} />
      {/* What's chosen goes in the URL, so the requests can be linked to. */}
      <Tabs
        value={view}
        onValueChange={(value) => {
          void navigate({
            to: '/developers',
            search: value === 'requests' || value === 'verifications' ? { view: value } : {},
          });
        }}
      >
        <TabsList aria-label={t('requests.tabsLabel')} className="mb-4">
          <TabsTrigger value="list">{t('requests.tabList')}</TabsTrigger>
          <TabsTrigger value="requests" data-requests-tab>
            {t('requests.tab')}
          </TabsTrigger>
          <TabsTrigger value="verifications" data-verifications-tab>
            {t('verification.tab')}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="list">{view === 'list' ? <DeveloperList /> : null}</TabsContent>
        <TabsContent value="requests">{view === 'requests' ? <BetaRequests /> : null}</TabsContent>
        <TabsContent value="verifications">
          {view === 'verifications' ? <VerificationQueue /> : null}
        </TabsContent>
      </Tabs>
    </>
  );
}

function DeveloperList() {
  const { t } = useTranslation('bots');
  const developers = useBotDevelopers();
  const [removing, setRemoving] = useState<AdminBotDeveloper | null>(null);
  const list = developers.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <>
      <AddDeveloper />
      {developers.isPending ? (
        <Loading />
      ) : developers.error ? (
        <LoadError error={developers.error} />
      ) : list.length === 0 ? (
        <Empty>{t('developers.empty')}</Empty>
      ) : (
        <>
          <ul aria-label={t('developers.list')} className="flex flex-col gap-1.5">
            {list.map((d) => (
              <DeveloperRow
                key={d.user.id}
                d={d}
                onRemove={() => {
                  setRemoving(d);
                }}
              />
            ))}
          </ul>
          <LoadMore
            hasMore={developers.hasNextPage}
            loading={developers.isFetchingNextPage}
            onLoad={() => {
              void developers.fetchNextPage();
            }}
          />
        </>
      )}
      <RemoveDeveloper
        developer={removing}
        onClose={() => {
          setRemoving(null);
        }}
      />
    </>
  );
}
