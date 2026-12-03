/**
 * Reading a conversation. At the top, always, what it is (the type, who's in it or which
 * server the channel belongs to): that's metadata, like on a user's page. The content isn't
 * shown without an open investigation (with a reason); with it, for 24 hours or until it's
 * closed, and every page read stays in the staff's audit log.
 *
 * Messages go in reading order, as in the app: the most recent at the bottom, which is
 * what's seen on opening, and "Load earlier" at the top, without what you were reading
 * jumping.
 */
import {
  INVESTIGATION_HOURS,
  pollEndPercentage,
  type AdminChannel,
  type AdminMessage,
  type PollEndSummary,
} from '@klang/shared';
import { Avatar, Button, Dialog, DialogContent } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useCanGoBack, useParams, useRouter, useSearch } from '@tanstack/react-router';
import { ArrowLeft, FileText, Lock, LockOpen } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { Loading, Tag, LoadError, PersonLink, Section, Empty } from '../components/common.js';
import { MessageText } from '../components/message-text.js';
import { translate } from '../i18n/index.js';
import { api } from '../lib/api.js';
import { formatDate, formatList, formatNumber, timeAgo, timeLeft } from '../lib/format.js';
import { routes, useChannel, useInvestigations, useMessages } from '../lib/queries.js';

/**
 * What the conversation is called: "#general", the group's name, or "Ana and Beto". Called
 * while rendering components that translate, so it's in the language they paint in.
 */
function titleOf(channel: AdminChannel): string {
  if (channel.type === 'server') {
    return `#${channel.name ?? translate('reports:conversation.channelFallback')}`;
  }
  if (channel.name) return channel.name;
  const names = channel.participants.map((p) => p.displayName);
  return names.length === 0
    ? translate(`reports:conversation.types.${channel.type}`)
    : formatList(names);
}

/**
 * A poll's end notice, as the app says it on one line (docs/02, polls): “The poll “question”
 * has ended. Winner: answer (12 votes, 60%).”, every tied answer on a tie, or “… with no votes”.
 */
function pollEndText(pollEnd: PollEndSummary): string {
  const question = { question: pollEnd.question };
  if (pollEnd.winners.length === 0) {
    return translate('reports:conversation.pollEndedWithoutVotes', question);
  }
  const outcome = {
    answers: formatList(pollEnd.winners.map((answer) => answer.text)),
    count: pollEnd.winnerVotes,
    percent: formatNumber(pollEndPercentage(pollEnd) / 100, { style: 'percent' }),
  };
  return `${translate('reports:conversation.pollEnded', question)} ${
    pollEnd.winners.length === 1
      ? translate('reports:conversation.pollWinner', outcome)
      : translate('reports:conversation.pollTie', outcome)
  }`;
}

/**
 * "Back" doesn't take you out of the panel: with history inside the panel, it goes back;
 * with a direct link, to where this conversation is reached from (the report, the person's
 * page or the server's) or, if unknown, to the overview. The link always carries that
 * target, so it can also be opened in another tab. The `user` and `report` search
 * parameters are part of the URL: they keep their names.
 */
function Back({ channel }: { readonly channel: AdminChannel | undefined }) {
  const { t } = useTranslation();
  const router = useRouter();
  const canGoBack = useCanGoBack();
  const { user: userId, report: reportId } = useSearch({
    from: '/panel/conversations/$channelId',
  });
  const cls =
    '-ml-1 mb-3 inline-flex h-10 items-center gap-1 rounded-ui px-1 text-sm text-secondary hover:text-primary md:mb-4 md:h-auto';
  const onClick = (event: MouseEvent): void => {
    if (!canGoBack) return;
    event.preventDefault();
    router.history.back();
  };
  const inner = (
    <>
      <ArrowLeft aria-hidden="true" className="size-4" />
      {t('back')}
    </>
  );
  if (reportId) {
    return (
      <Link to="/reports/$id" params={{ id: reportId }} onClick={onClick} className={cls}>
        {inner}
      </Link>
    );
  }
  if (userId) {
    return (
      <Link to="/users/$id" params={{ id: userId }} onClick={onClick} className={cls}>
        {inner}
      </Link>
    );
  }
  if (channel?.server) {
    return (
      <Link to="/servers/$id" params={{ id: channel.server.id }} onClick={onClick} className={cls}>
        {inner}
      </Link>
    );
  }
  return (
    <Link to="/" onClick={onClick} className={cls}>
      {inner}
    </Link>
  );
}

/** What it is: the type, the name and who's in it (or which server). No content. */
function WhatItIs({ channel }: { readonly channel: AdminChannel }) {
  const { t } = useTranslation('reports');
  return (
    <header className="mb-5 flex flex-col gap-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <Tag>{t(`conversation.types.${channel.type}`)}</Tag>
        <span className="text-xs text-muted">
          {channel.lastMessageAt
            ? t('conversation.lastMessage', { when: timeAgo(channel.lastMessageAt) })
            : t('conversation.noMessages')}
        </span>
      </div>
      <h1 className="text-2xl font-semibold tracking-tight [overflow-wrap:anywhere]">
        {titleOf(channel)}
      </h1>
      {channel.server ? (
        <p className="text-sm text-secondary">
          {t('conversation.inServer')}{' '}
          <Link
            to="/servers/$id"
            params={{ id: channel.server.id }}
            className="font-medium text-primary hover:underline"
          >
            {channel.server.name}
          </Link>
        </p>
      ) : (
        <ul aria-label={t('conversation.participants')} className="flex flex-wrap gap-1.5">
          {channel.participants.map((p) => (
            <li
              key={p.id}
              className="flex h-9 max-w-full items-center rounded-full bg-surface-raised pl-1.5 pr-3 text-sm shadow-raised"
            >
              <PersonLink person={p} />
            </li>
          ))}
        </ul>
      )}
    </header>
  );
}

function OpenInvestigation({ channelId }: { readonly channelId: string }) {
  const { t } = useTranslation('reports');
  const [reason, setReason] = useState('');
  const queryClient = useQueryClient();
  const open = useMutation({
    mutationFn: () => api.post(`${routes.A}/investigations`, { channelId, reason: reason.trim() }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['investigations'] });
    },
  });

  return (
    <Section className="max-w-xl">
      <div className="flex items-start gap-3">
        <Lock aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-muted" />
        <div className="min-w-0 flex-1">
          <h2 className="font-semibold">{t('investigation.neededTitle')}</h2>
          <p className="mt-1 text-sm text-secondary">
            {t('investigation.neededText', { count: INVESTIGATION_HOURS })}
          </p>
          <textarea
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
            }}
            rows={3}
            placeholder={t('investigation.placeholder')}
            aria-label={t('investigation.reasonLabel')}
            className="mt-3 w-full resize-none rounded-ui bg-surface-ground px-3 py-2 text-base text-primary outline-none ring-1 ring-inset ring-line focus:ring-accent-hover/60 md:text-sm"
          />
          {open.error ? <LoadError error={open.error} /> : null}
          <Button
            className="mt-3"
            disabled={reason.trim().length < 10 || open.isPending}
            onClick={() => {
              open.mutate();
            }}
          >
            {t('investigation.open')}
          </Button>
        </div>
      </div>
    </Section>
  );
}

/** The open investigation: how long it has left, its reason and closing it now. */
function ActiveInvestigation({
  channelId,
  reason,
  expiresAt,
}: {
  readonly channelId: string;
  readonly reason: string;
  readonly expiresAt: string;
}) {
  const { t } = useTranslation(['reports', 'common']);
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const close = useMutation({
    mutationFn: () => api.post(`${routes.A}/channels/${channelId}/investigation/close`),
    onSuccess: async () => {
      setConfirming(false);
      // What was read doesn't stay in memory: seeing it again needs another investigation.
      queryClient.removeQueries({ queryKey: ['messages', channelId] });
      await queryClient.invalidateQueries({ queryKey: ['investigations'] });
    },
  });

  return (
    <section
      aria-label={t('investigation.label')}
      className="mb-4 flex flex-wrap items-start gap-x-3 gap-y-2 rounded-card bg-surface-raised px-4 py-3 shadow-raised"
    >
      <LockOpen aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-muted" />
      <div className="min-w-0 flex-1 basis-48">
        <p className="flex flex-wrap items-baseline gap-x-2 text-sm">
          <span className="font-semibold">{t('investigation.active')}</span>
          <span
            data-tabular
            className="text-muted"
            title={t('investigation.until', { date: formatDate(expiresAt) })}
          >
            {timeLeft(expiresAt)}
          </span>
        </p>
        <p className="mt-0.5 text-sm text-secondary [overflow-wrap:anywhere]">
          {t('common:quoted', { text: reason })}
        </p>
      </div>
      <Button
        variant="secondary"
        size="sm"
        onClick={() => {
          setConfirming(true);
        }}
      >
        {t('investigation.close')}
      </Button>
      <Dialog
        open={confirming}
        onOpenChange={(next) => {
          if (!next) setConfirming(false);
        }}
      >
        <DialogContent
          size="sm"
          title={t('investigation.closeTitle')}
          description={t('investigation.closeText')}
          footer={
            <>
              <Button
                variant="ghost"
                onClick={() => {
                  setConfirming(false);
                }}
              >
                {t('common:cancel')}
              </Button>
              <Button
                disabled={close.isPending}
                onClick={() => {
                  close.mutate();
                }}
              >
                {t('investigation.close')}
              </Button>
            </>
          }
        >
          {close.error ? (
            <p role="alert" className="text-sm text-danger-text">
              {close.error.message}
            </p>
          ) : null}
        </DialogContent>
      </Dialog>
    </section>
  );
}

/**
 * An attachment: images as thumbnails (they open the original in another tab), the rest as
 * a link. The thumbnail has a fixed height so the list doesn't jump while they load.
 */
function Attachment({ attachment }: { readonly attachment: AdminMessage['attachments'][number] }) {
  const { t } = useTranslation('reports');
  if (attachment.contentType.startsWith('image/')) {
    return (
      <a
        href={attachment.url}
        target="_blank"
        rel="noreferrer"
        title={t('conversation.openAttachment', { name: attachment.filename })}
        className="block max-w-full overflow-hidden rounded-ui bg-surface-ground ring-1 ring-inset ring-line"
      >
        <img
          src={attachment.url}
          alt={attachment.filename}
          loading="lazy"
          draggable={false}
          className="h-40 w-auto max-w-full object-cover"
        />
      </a>
    );
  }
  return (
    <a
      href={attachment.url}
      target="_blank"
      rel="noreferrer"
      className="inline-flex h-10 max-w-full items-center gap-2 rounded-ui bg-surface-ground px-3 text-sm text-accent-text ring-1 ring-inset ring-line hover:underline"
    >
      <FileText aria-hidden="true" className="size-4 shrink-0" />
      <span className="truncate">{attachment.filename}</span>
    </a>
  );
}

function Messages({ channelId }: { readonly channelId: string }) {
  const { t } = useTranslation(['reports', 'common']);
  const messages = useMessages(channelId, true);
  const box = useRef<HTMLDivElement>(null);
  const positioned = useRef(false);
  const before = useRef<{ height: number; top: number } | null>(null);
  const pages = messages.data?.pages ?? [];
  // Each page arrives from newest to oldest; they're read in reverse.
  const rows = pages.toReversed().flatMap((p) => p.items.toReversed());
  // A mention of someone who writes here reads with their name; anyone else, by id.
  const names = new Map(
    rows.flatMap((m) => (m.author ? [[m.author.id, m.author.displayName] as const] : [])),
  );
  const nameOf = (userId: string): string | undefined => names.get(userId);

  // Position the view (it isn't derived state: it's the DOM's scroll). On opening, all the
  // way down; when loading older ones, where it was, adding what has grown at the top.
  useLayoutEffect(() => {
    const element = box.current;
    if (!element || pages.length === 0) return;
    if (!positioned.current) {
      element.scrollTop = element.scrollHeight;
      positioned.current = true;
    } else if (before.current) {
      element.scrollTop = before.current.top + element.scrollHeight - before.current.height;
      before.current = null;
    }
  }, [pages.length]);

  if (messages.isPending) return <Loading />;
  if (messages.error) return <LoadError error={messages.error} />;
  if (rows.length === 0) return <Empty>{t('conversation.nobodyWrote')}</Empty>;

  return (
    <Section className="overflow-hidden p-0">
      <div
        ref={box}
        className="max-h-[min(70dvh,52rem)] overflow-y-auto overscroll-contain px-1 pb-2 sm:px-2"
      >
        {/* The same height with or without the button, so nothing jumps when reaching the start. */}
        <div className="flex h-14 items-center justify-center">
          {messages.hasNextPage ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={messages.isFetchingNextPage}
              onClick={() => {
                const element = box.current;
                if (element) {
                  before.current = { height: element.scrollHeight, top: element.scrollTop };
                }
                void messages.fetchNextPage();
              }}
            >
              {messages.isFetchingNextPage ? t('common:loading') : t('conversation.loadOlder')}
            </Button>
          ) : (
            <p className="text-xs text-muted">{t('conversation.start')}</p>
          )}
        </div>
        <ul aria-label={t('conversation.messages')} className="flex flex-col gap-0.5">
          {rows.map((m) => (
            <li
              key={m.id}
              className="flex gap-3 rounded-ui px-2 py-2 hover:bg-surface-hover sm:px-3"
            >
              <Avatar
                size="md"
                name={m.author?.displayName ?? '?'}
                src={m.author?.avatarUrl ?? null}
              />
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-baseline gap-x-2 text-sm">
                  {m.author ? (
                    <Link
                      to="/users/$id"
                      params={{ id: m.author.id }}
                      className="min-w-0 truncate font-semibold text-primary hover:underline"
                    >
                      {m.author.displayName}
                    </Link>
                  ) : (
                    <span className="font-semibold text-secondary">{t('common:deletedUser')}</span>
                  )}
                  <time data-tabular dateTime={m.createdAt} className="text-xs text-muted">
                    {formatDate(m.createdAt)}
                  </time>
                </p>
                {m.deletedAt ? (
                  <p className="text-message italic text-muted">
                    {t('conversation.deletedMessage')}
                  </p>
                ) : m.pollEnd ? (
                  // A poll's end notice (docs/02, polls): what ended and who won.
                  <p className="text-message text-secondary">{pollEndText(m.pollEnd)}</p>
                ) : m.content === '' ? null : (
                  // As it was read in the app, not its markup (the same Markdown as the web).
                  <MessageText text={m.content} nameOf={nameOf} className="text-message" />
                )}
                {m.attachments.length > 0 ? (
                  <ul
                    aria-label={t('conversation.attachments')}
                    className="mt-1.5 flex flex-wrap gap-2"
                  >
                    {m.attachments.map((a) => (
                      <li key={a.url} className="max-w-full">
                        <Attachment attachment={a} />
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      </div>
    </Section>
  );
}

export function Conversation() {
  const { channelId } = useParams({ from: '/panel/conversations/$channelId' });
  const channel = useChannel(channelId);
  const investigations = useInvestigations();
  const investigation = investigations.data?.find((i) => i.channelId === channelId);

  return (
    <>
      <Back channel={channel.data} />
      {channel.isPending ? (
        <Loading />
      ) : channel.error ? (
        <LoadError error={channel.error} />
      ) : (
        <WhatItIs channel={channel.data} />
      )}
      {channel.error ? null : investigations.isPending ? (
        <Loading />
      ) : investigations.error ? (
        <LoadError error={investigations.error} />
      ) : !investigation ? (
        <OpenInvestigation channelId={channelId} />
      ) : (
        <>
          <ActiveInvestigation
            channelId={channelId}
            reason={investigation.reason}
            expiresAt={investigation.expiresAt}
          />
          {/* Keyed by the channel and the investigation: another investigation starts again
              from the bottom. */}
          <Messages key={investigation.id} channelId={channelId} />
        </>
      )}
    </>
  );
}
