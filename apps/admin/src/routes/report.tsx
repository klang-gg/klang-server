/**
 * A report, to the right of the inbox.
 *
 * At the top what happened in one sentence; in the middle what was reported as it was when
 * reported (with its context) and whom it affects; at the bottom, always visible, what can
 * be done. Closing one opens the next in the queue, and J and K move through it.
 */
import {
  componentTexts,
  textDisplayContents,
  type AdminReport,
  type AdminReportWebhook,
  type MessageComponent,
  type SnapshotMessage,
} from '@klang/shared';
import { Avatar, Button, Dialog, DialogContent, cn } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { ArrowLeft, ExternalLink, Lock } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { BotTag } from '../components/applications.js';
import { Field, Loading, Tag, LoadError, PersonLink } from '../components/common.js';
import { DecisionDialog, type DecisionSubject } from '../components/decision-dialog.js';
import { MessageText } from '../components/message-text.js';
import { GuildProfiles, RemoveMenu } from '../components/remove-content.js';
import { LegalHold, ReportClosing } from '../components/report-close.js';
import { StaffNotes } from '../components/staff-notes.js';
import { UserPeek } from '../components/user-peek.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { api } from '../lib/api.js';
import { formatDate, formatNumber, timeAgo } from '../lib/format.js';
import { routes, useMe, useReport, useReports } from '../lib/queries.js';

import { reasonLabel, reportSubject, reasonTone } from './reports.js';

function SnapshotMessage({
  message,
  nameOf,
}: {
  readonly message: SnapshotMessage;
  readonly nameOf: (userId: string) => string | undefined;
}) {
  const { t } = useTranslation('reports');
  return (
    <li
      className={cn(
        'flex gap-3 rounded-ui px-3 py-2',
        message.reported && 'bg-danger/10 ring-1 ring-inset ring-danger/40',
      )}
    >
      <Avatar size="sm" name={message.authorName} />
      <div className="min-w-0 flex-1">
        <p className="text-xs">
          <span className="font-semibold text-primary">{message.authorName}</span>{' '}
          {message.webhook ? (
            <>
              <Tag>{t('report.webhook.tag')}</Tag>{' '}
            </>
          ) : null}
          <span className="text-muted">{formatDate(message.createdAt)}</span>
          {message.reported ? (
            <span className="ml-2 font-semibold text-danger-text">{t('report.reported')}</span>
          ) : null}
        </p>
        {message.content === '' &&
        message.attachments.length === 0 &&
        (message.components?.length ?? 0) === 0 ? (
          <p className="text-base italic text-muted">{t('report.deletedOrEmpty')}</p>
        ) : message.content === '' ? null : (
          // As it was read in the app, not its markup (the same Markdown as the web).
          <MessageText text={message.content} nameOf={nameOf} className="text-base text-primary" />
        )}
        {message.richEmbeds && message.richEmbeds.length > 0 ? (
          // A webhook's embeds are part of what it said: their text, plainly, as evidence.
          <ul className="mt-1 flex flex-col gap-1">
            {message.richEmbeds.map((embed, index) => (
              <li
                key={index}
                className="rounded-ui border-l-2 border-line-strong bg-surface-ground px-3 py-2 text-sm"
              >
                {embed.author ? <p className="text-xs text-muted">{embed.author.name}</p> : null}
                {embed.title ? <p className="font-semibold text-primary">{embed.title}</p> : null}
                {embed.url ? <p className="break-all text-xs text-muted">{embed.url}</p> : null}
                {embed.description ? (
                  <p className="whitespace-pre-wrap break-words text-secondary">
                    {embed.description}
                  </p>
                ) : null}
                {(embed.fields ?? []).map((field, i) => (
                  <p key={i} className="break-words text-secondary">
                    <span className="font-medium text-primary">{field.name}</span> {field.value}
                  </p>
                ))}
                {embed.image ? (
                  <p className="break-all text-xs text-muted">{embed.image.url}</p>
                ) : null}
                {embed.footer ? <p className="text-xs text-muted">{embed.footer.text}</p> : null}
              </li>
            ))}
          </ul>
        ) : null}
        {message.components && message.components.length > 0 ? (
          <ReportedComponents components={message.components} nameOf={nameOf} />
        ) : null}
        {message.attachments.length > 0 ? (
          <ul className="mt-1 flex flex-wrap gap-2">
            {message.attachments.map((a) => (
              <li key={a.url}>
                {a.contentType.startsWith('image/') ? (
                  <a href={a.url} target="_blank" rel="noreferrer">
                    <img src={a.url} alt={a.filename} className="max-h-40 rounded-ui" />
                  </a>
                ) : (
                  <a
                    href={a.url}
                    target="_blank"
                    rel="noreferrer"
                    className="text-sm text-accent-text underline"
                  >
                    {a.filename}
                  </a>
                )}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </li>
  );
}

/**
 * A bot's components as evidence (0.0.27): a v2 message says everything in them, and its
 * `content` is empty. The text displays as they read (Markdown, like the text), and the rest a
 * person reads (buttons, options, placeholders, alt texts) plainly underneath.
 */
function ReportedComponents({
  components,
  nameOf,
}: {
  readonly components: readonly MessageComponent[];
  readonly nameOf: (userId: string) => string | undefined;
}) {
  const { t } = useTranslation('reports');
  const texts = textDisplayContents(components);
  const shown = new Set(texts);
  const others = componentTexts(components).filter((text) => !shown.has(text));
  return (
    <div className="mt-1 flex flex-col gap-1 rounded-ui border-l-2 border-line-strong bg-surface-ground px-3 py-2">
      <p className="text-xs text-muted">{t('report.components')}</p>
      {texts.map((text, index) => (
        <MessageText key={index} text={text} nameOf={nameOf} className="text-sm text-primary" />
      ))}
      {others.length > 0 ? (
        <p className="break-words text-xs text-secondary">{others.join(' · ')}</p>
      ) : null}
    </div>
  );
}

function Block({
  heading,
  children,
  footer,
}: {
  readonly heading: string;
  readonly children: React.ReactNode;
  readonly footer?: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-xs font-medium text-muted">{heading}</h2>
      <div className="rounded-card bg-surface-raised p-3 shadow-raised">{children}</div>
      {footer}
    </section>
  );
}

function SnapshotFooter() {
  const { t } = useTranslation('reports');
  return (
    <p className="flex items-center gap-1.5 text-xs text-muted">
      <Lock aria-hidden="true" className="size-3" />
      {t('report.snapshotNote')}
    </p>
  );
}

/**
 * An image from the snapshot. If the staff has already removed it, it was deleted from
 * storage: instead of a broken image, it says so.
 */
function SnapshotBanner({ src, aspect }: { readonly src: string; readonly aspect: string }) {
  const { t } = useTranslation('reports');
  const [broken, setBroken] = useState(false);
  const box = '-mx-3 -mt-3 mb-3 w-[calc(100%+1.5rem)] max-w-none rounded-t-card';
  if (broken) {
    return (
      <div className={cn(box, 'flex h-14 items-center justify-center bg-surface-ground')}>
        <p className="text-sm text-muted">{t('report.bannerGone')}</p>
      </div>
    );
  }
  return (
    <img
      src={src}
      alt={t('report.bannerAlt')}
      draggable={false}
      onError={() => {
        setBroken(true);
      }}
      className={cn(box, aspect, 'object-cover')}
    />
  );
}

function SnapshotAvatar({
  name,
  src,
  square = false,
}: {
  readonly name: string;
  readonly src: string | null;
  readonly square?: boolean;
}) {
  const [broken, setBroken] = useState(false);
  if (src === null || broken) {
    return <Avatar size="lg" shape={square ? 'square' : 'round'} name={name} />;
  }
  return (
    <img
      src={src}
      alt=""
      draggable={false}
      onError={() => {
        setBroken(true);
      }}
      className={cn(
        'size-10 shrink-0 object-cover outline-1 -outline-offset-1 outline-line',
        square ? 'rounded-card' : 'rounded-full',
      )}
    />
  );
}

/**
 * The incoming webhook a reported message came from (0.0.23): its name, where it posts, who
 * created it, and who's told if its messages are removed.
 */
function WebhookBlock({ webhook }: { readonly webhook: AdminReportWebhook }) {
  const { t } = useTranslation('reports');
  return (
    <Block heading={t('report.webhook.heading')}>
      <div className="flex flex-wrap items-center gap-3">
        <Avatar size="lg" name={webhook.name} src={webhook.avatarUrl} />
        <div className="min-w-0 flex-1 leading-tight">
          <p className="flex items-center gap-2 truncate text-base font-semibold">
            {webhook.name}
            <Tag>{t('report.webhook.tag')}</Tag>
          </p>
          <p className="truncate text-sm text-muted">
            {webhook.channel
              ? t('report.webhook.where', {
                  channel: webhook.channel.name,
                  server: webhook.guild.name,
                })
              : webhook.guild.name}
          </p>
        </div>
        <Link
          to="/servers/$id"
          params={{ id: webhook.guild.id }}
          className="inline-flex items-center gap-1 text-sm font-medium text-accent-text hover:underline"
        >
          {t('report.page')}
          <ExternalLink aria-hidden="true" className="size-3.5" />
        </Link>
      </div>
      {webhook.exists ? null : (
        <p className="mt-2 text-sm text-muted">{t('report.webhook.gone')}</p>
      )}
      <p className="mt-3 flex flex-wrap items-center gap-1.5 text-sm text-secondary">
        {t('report.webhook.createdBy')}
        {webhook.creator ? (
          <PersonLink person={webhook.creator} />
        ) : (
          <span className="text-muted">{t('report.webhook.unknownCreator')}</span>
        )}
      </p>
      <p className="mt-1 text-sm text-muted">
        {webhook.creator
          ? t('report.webhook.noticeToCreator')
          : t('report.webhook.noticeToOwner', { name: webhook.owner?.displayName ?? '' })}
      </p>
    </Block>
  );
}

/**
 * Removing the webhook (0.0.23): its URL stops working; what it posted stays. With an internal
 * note, which goes to the staff's log (`webhook_remove`).
 */
function RemoveWebhook({
  webhook,
  reportId,
}: {
  readonly webhook: AdminReportWebhook;
  readonly reportId: string;
}) {
  const { t } = useTranslation(['reports', 'common']);
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const remove = useMutation({
    mutationFn: () =>
      api.post(`${routes.A}/webhooks/${webhook.id}/remove`, { reason: reason.trim(), reportId }),
    onSuccess: () => {
      setOpen(false);
      void queryClient.invalidateQueries();
    },
  });
  return (
    <>
      <Button
        variant="secondary"
        data-remove-webhook
        onClick={() => {
          setOpen(true);
        }}
      >
        {t('report.webhook.remove')}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          title={t('report.webhook.removeTitle', { name: webhook.name })}
          description={t('report.webhook.removeText')}
          footer={
            <>
              <Button
                variant="ghost"
                onClick={() => {
                  setOpen(false);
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
                {t('report.webhook.removeAction')}
              </Button>
            </>
          }
        >
          <Field label={t('report.webhook.reason')}>
            <textarea
              value={reason}
              rows={3}
              maxLength={1000}
              placeholder={t('report.webhook.reasonPlaceholder')}
              onChange={(event) => {
                setReason(event.target.value);
              }}
              className={WELL}
            />
          </Field>
          {remove.error ? (
            <p className="mt-2 text-sm text-danger-text">{remove.error.message}</p>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

const WELL =
  'w-full resize-none rounded-ui bg-surface-ground px-3 py-2 text-base text-primary outline-none ring-1 ring-inset ring-line placeholder:text-muted focus:ring-2 focus:ring-accent-hover/70';

/** What was reported, depending on what it is. */
function ReportedContent({ r }: { readonly r: AdminReport }) {
  const { t } = useTranslation(['reports', 'common', 'bots']);
  const snapshot = r.snapshot;
  if (r.targetType === 'appeal' && r.sanction) {
    return (
      <Block heading={t('report.appealedSanction')}>
        <p className="text-sm">
          <span className="font-semibold">{t(`sanctions.${r.sanction.type}`)}</span>
          <span className="text-muted">
            {' '}
            · {formatDate(r.sanction.createdAt)}
            {r.sanction.expiresAt
              ? ` · ${t('until', { date: formatDate(r.sanction.expiresAt) })}`
              : ''}
            {r.sanction.createdBy
              ? ` · ${t('issuedBy', { name: r.sanction.createdBy.displayName })}`
              : ''}
          </span>
        </p>
        <p className="mt-1 text-base">{r.sanction.reason}</p>
      </Block>
    );
  }
  if (snapshot && snapshot.messages.length > 0) {
    // A mention of someone who wrote around it reads with their name; anyone else, by id.
    const names = new Map(
      snapshot.messages.flatMap((m) => (m.authorId ? [[m.authorId, m.authorName] as const] : [])),
    );
    const nameOf = (userId: string): string | undefined => names.get(userId);
    return (
      <Block
        heading={
          snapshot.guildName
            ? snapshot.thread
              ? t('report.messageInThread', {
                  server: snapshot.guildName,
                  channel: snapshot.channelName ?? '',
                  thread: snapshot.thread.name,
                })
              : t('report.messageIn', {
                  server: snapshot.guildName,
                  channel: snapshot.channelName ?? '',
                })
            : t('report.messageInPrivate')
        }
        footer={
          <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs text-muted">
            <Lock aria-hidden="true" className="size-3" />
            {t('report.snapshotMessageNote')}
            {r.channelId ? (
              <Link
                to="/conversations/$channelId"
                params={{ channelId: r.channelId }}
                search={{ report: r.id }}
                className="ml-auto inline-flex min-h-10 items-center font-medium text-accent-text hover:underline md:min-h-0"
              >
                {t('report.seeMore')}
              </Link>
            ) : null}
          </p>
        }
      >
        <ul className="flex flex-col gap-1">
          {snapshot.messages.map((m) => (
            <SnapshotMessage key={m.id} message={m} nameOf={nameOf} />
          ))}
        </ul>
      </Block>
    );
  }
  if (snapshot?.user) {
    return (
      <Block heading={t('report.profileWhenReported')} footer={<SnapshotFooter />}>
        {snapshot.user.bannerUrl ? (
          <SnapshotBanner
            key={snapshot.user.bannerUrl}
            src={snapshot.user.bannerUrl}
            aspect="aspect-[5/2]"
          />
        ) : null}
        <div className="flex items-center gap-3">
          <SnapshotAvatar
            key={snapshot.user.avatarUrl}
            name={snapshot.user.displayName}
            src={snapshot.user.avatarUrl}
          />
          <p className="min-w-0 text-base font-semibold">
            {snapshot.user.displayName}{' '}
            <span className="font-normal text-muted">@{snapshot.user.username}</span>
          </p>
        </div>
        <p className="mt-2 whitespace-pre-wrap break-words text-sm text-secondary">
          {snapshot.user.bio ?? t('report.noBio')}
        </p>
        {/* A reported application (Klang 0.0.28): what its page showed, and whether it was
            verified then. */}
        {snapshot.application ? (
          <div
            data-reported-application={snapshot.application.id}
            className="mt-3 rounded-ui bg-surface-ground px-3 py-2 text-sm"
          >
            <p className="flex flex-wrap items-center gap-2 text-xs font-medium text-muted">
              {t('bots:report.application', { name: snapshot.application.name })}
              <BotTag verified={snapshot.application.verified} />
            </p>
            <p className="mt-1 whitespace-pre-line [overflow-wrap:anywhere]">
              {snapshot.application.description === ''
                ? t('bots:report.noDescription')
                : snapshot.application.description}
            </p>
          </div>
        ) : null}
      </Block>
    );
  }
  if (snapshot?.server) {
    return (
      <Block heading={t('report.serverWhenReported')} footer={<SnapshotFooter />}>
        {snapshot.server.bannerUrl ? (
          <SnapshotBanner
            key={snapshot.server.bannerUrl}
            src={snapshot.server.bannerUrl}
            aspect="aspect-video"
          />
        ) : null}
        <div className="flex items-center gap-3">
          <SnapshotAvatar
            key={snapshot.server.iconUrl}
            square
            name={snapshot.server.name}
            src={snapshot.server.iconUrl ?? null}
          />
          <p className="min-w-0 text-base">
            <span className="font-semibold">{snapshot.server.name}</span>
            <span className="text-muted">
              {' '}
              · {t('common:members', { count: snapshot.server.memberCount })}
            </span>
          </p>
        </div>
        {/* What it showed in Discovery: public text, and what gets reported most from there. */}
        {snapshot.server.discovery ? (
          <div className="mt-3 rounded-ui bg-surface-ground px-3 py-2 text-sm">
            <p className="text-xs font-medium text-muted">{t('report.inDiscovery')}</p>
            <p className="whitespace-pre-line">{snapshot.server.discovery.description ?? '—'}</p>
            {snapshot.server.discovery.tags.length > 0 ? (
              <p className="mt-1 text-xs text-secondary">
                {snapshot.server.discovery.tags.join(', ')}
              </p>
            ) : null}
          </div>
        ) : null}
        {r.guildId ? (
          <Link
            to="/servers/$id"
            params={{ id: r.guildId }}
            className="mt-2 inline-block text-sm font-medium text-accent-text hover:underline"
          >
            {t('report.openPage')}
          </Link>
        ) : null}
      </Block>
    );
  }
  return null;
}

/**
 * Until 0.0.21 the panel proposed the resolution as "<the sanction's Spanish name>: <reason>",
 * and the staff saved it like that. Now the type travels apart (`sanctionsIssued`) and is said
 * in the panel's language; in those old rows the Spanish name in front is dropped when the
 * sanction it names comes with the report. The rest is the staff's own text, as it was written.
 */
const OLD_SANCTION_PREFIX =
  /^(Aviso|Suspensión temporal|Expulsión de la plataforma|Suspensión del servidor): /;

function resolutionText(r: AdminReport): string {
  const text = r.resolution ?? '';
  return (r.sanctionsIssued?.length ?? 0) > 0 ? text.replace(OLD_SANCTION_PREFIX, '') : text;
}

/** The sanctions issued from the report, by their type, in the panel's language. */
function IssuedSanctions({ r }: { readonly r: AdminReport }) {
  const { t } = useTranslation(['reports', 'decisions']);
  const issued = r.sanctionsIssued ?? [];
  if (issued.length === 0) return null;
  return (
    <ul className="mb-2 flex flex-wrap items-center gap-1.5" aria-label={t('report.issued')}>
      {issued.map((s) => (
        <li key={s.id} className="inline-flex items-center gap-1.5">
          <Tag tone={s.revokedAt ? 'neutral' : 'bad'}>{t(`sanctions.${s.type}`)}</Tag>
          {s.reasonCode ? (
            <span className="text-xs text-secondary">
              {t(`decisions:reasons.${s.reasonCode}.name`)}
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** What the decisions taken from the report suggest as the outcome: it's almost always it. */
function proposedAction(r: AdminReport) {
  const issued = (r.sanctionsIssued ?? []).filter((s) => s.revokedAt === null);
  if (
    issued.some((s) => ['suspension', 'ban', 'feature_limit', 'guild_suspension'].includes(s.type))
  ) {
    return 'restriction' as const;
  }
  if (issued.some((s) => s.type === 'warning')) return 'warning' as const;
  if (issued.some((s) => s.type === 'content_removal')) return 'content_removed' as const;
  return null;
}

const KEY_CLASS =
  'rounded-[4px] bg-surface-hover px-1 font-sans text-2xs text-secondary ring-1 ring-inset ring-line';

export function Report() {
  const { t } = useTranslation(['reports', 'decisions', 'bots', 'common']);
  const { id } = useParams({ from: '/panel/reports/$id' });
  const { status: status = 'open' } = useSearch({ from: '/panel/reports' });
  const navigate = useNavigate();
  const report = useReport(id);
  const queue = useReports(status);
  const queryClient = useQueryClient();
  const me = useMe();
  const [closing, setClosing] = useState(false);
  const [deciding, setDeciding] = useState<'decide' | 'remove_messages' | null>(null);
  const [peeking, setPeeking] = useState(false);

  const ids = queue.data?.pages.flatMap((p) => p.items.map((r) => r.id)) ?? [];
  const position = ids.indexOf(id);
  // Out of how many: the open queue is capped at its 200 most urgent, the count is all of them.
  const queueTotal = queue.data?.pages[0]?.total ?? ids.length;
  const go = (other: string | undefined): void => {
    if (other) {
      void navigate({ to: '/reports/$id', params: { id: other }, search: { status: status } });
    }
  };

  // J and K, as in email: next and previous. Not while typing.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, [role="dialog"]')) return;
      if (event.key === 'j') go(ids[position + 1]);
      if (event.key === 'k') go(ids[position - 1]);
      // P: a quick look at who it's about, without leaving the queue.
      if (event.key === 'p') setPeeking((open) => !open);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  });

  const lift = useMutation({
    mutationFn: (sanctionId: string) =>
      api.post(`${routes.A}/sanctions/${sanctionId}/revoke`, {
        reason: t('report.appealAccepted'),
      }),
    onSuccess: () => {
      setClosing(true);
      void queryClient.invalidateQueries();
    },
  });
  const next = (): void => {
    const following = ids[position + 1] ?? ids[position - 1];
    setClosing(false);
    if (following) go(following);
    else void navigate({ to: '/reports', search: { status: status } });
  };

  if (report.isPending) return <Loading />;
  if (report.error) return <LoadError error={report.error} />;
  const r = report.data;
  const isOpen = r.status === 'open';
  const tone = reasonTone(r.priority);
  const isAdmin = me.data?.role === 'admin';
  // The target's own messages in the copy: what a decision can be based on, or what's removed.
  const webhook = r.webhook ?? null;
  // A webhook's message (0.0.23): its own messages are that webhook's, and removing them is
  // about whoever created it or, if they're gone, the server (its owner is told).
  const ownMessages = (r.snapshot?.messages ?? []).filter((m) =>
    webhook !== null
      ? m.webhook?.id === webhook.id
      : r.target !== null && m.authorId === r.target.id,
  );
  const removalSubject: DecisionSubject | null =
    webhook !== null
      ? webhook.creator
        ? { kind: 'user', id: webhook.creator.id, name: webhook.creator.displayName }
        : { kind: 'server', id: webhook.guild.id, name: webhook.guild.name }
      : r.target
        ? { kind: 'user', id: r.target.id, name: r.target.displayName }
        : null;
  const place = r.snapshot?.guildName
    ? r.snapshot.thread
      ? t('report.messageInThread', {
          server: r.snapshot.guildName,
          channel: r.snapshot.channelName ?? '',
          thread: r.snapshot.thread.name,
        })
      : t('report.messageIn', {
          server: r.snapshot.guildName,
          channel: r.snapshot.channelName ?? '',
        })
    : t('report.messageInPrivate');

  return (
    <article aria-label={t('report.label')} className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-3xl flex-col gap-6 px-4 py-5 md:px-8 md:py-6">
          <header className="flex flex-col gap-2">
            {/* On mobile the queue isn't alongside: you go back to it. */}
            <Link
              to="/reports"
              search={{ status: status }}
              className="-ml-1 mb-1 inline-flex h-10 items-center gap-1 self-start rounded-ui px-1 text-sm text-secondary hover:text-primary md:hidden"
            >
              <ArrowLeft aria-hidden="true" className="size-4" />
              {t('report.backToQueue')}
            </Link>
            <div className="flex flex-wrap items-center gap-2">
              <Tag tone={tone}>{reasonLabel(r)}</Tag>
              <Tag tone={isOpen ? 'accent' : 'neutral'}>{t(`status.${r.status}`)}</Tag>
              {ids.length > 0 && position >= 0 ? (
                <span data-tabular className="ml-auto hidden text-xs text-muted md:inline">
                  <SafeTrans
                    t={t}
                    i18nKey="report.position"
                    values={{
                      position: formatNumber(position + 1),
                      total: formatNumber(queueTotal),
                    }}
                    components={{
                      j: <kbd className={KEY_CLASS} />,
                      k: <kbd className={KEY_CLASS} />,
                    }}
                  />
                </span>
              ) : null}
            </div>
            <h1 className="text-2xl font-semibold tracking-tight">
              {webhook ? t('subject.message', { name: webhook.name }) : reportSubject(r)}
            </h1>
            {r.target ? (
              <p className="flex flex-wrap items-center gap-1.5 text-sm text-secondary">
                {t('decisions:peek.about')}
                <UserPeek userId={r.target.id} open={peeking} onOpenChange={setPeeking}>
                  <button
                    type="button"
                    data-peek-trigger
                    className="inline-flex items-center gap-1.5 rounded-ui px-1 font-medium text-primary outline-none hover:bg-surface-hover focus-visible:outline-2 focus-visible:outline-accent-hover"
                  >
                    {r.target.displayName}
                    <span className="text-muted">@{r.target.username}</span>
                  </button>
                </UserPeek>
                <kbd className={KEY_CLASS}>P</kbd>
                {/* A bot (0.0.25): what's decided about is its application, whose owner is told. */}
                {r.target.bot ? (
                  <>
                    <BotTag />
                    <Link
                      to="/applications/$id"
                      params={{ id: r.target.id }}
                      className="rounded-ui px-1 font-medium text-accent-text hover:underline"
                    >
                      {t('bots:report.openApplication')}
                    </Link>
                  </>
                ) : null}
              </p>
            ) : null}
            <p className="flex flex-wrap items-center gap-1.5 text-sm text-secondary">
              {t('report.reportedBy')} <PersonLink person={r.reporter} />
              <span className="text-muted" title={formatDate(r.createdAt)}>
                {timeAgo(r.createdAt)}
              </span>
            </p>
          </header>

          {r.comment !== '' ? (
            <Block
              heading={
                r.targetType === 'appeal' ? t('report.whatAppealSays') : t('report.whatTheySay')
              }
            >
              <p className="whitespace-pre-wrap text-base">
                {t('common:quoted', { text: r.comment })}
              </p>
            </Block>
          ) : null}

          <ReportedContent r={r} />

          {webhook ? <WebhookBlock webhook={webhook} /> : null}

          {r.target ? (
            <Block
              heading={
                r.targetType === 'appeal' ? t('report.whoAppeals') : t('report.whoIsAffected')
              }
            >
              <div className="flex flex-wrap items-center gap-3">
                <Avatar size="lg" name={r.target.displayName} src={r.target.avatarUrl} />
                <div className="min-w-0 flex-1 leading-tight">
                  <p className="truncate text-base font-semibold">{r.target.displayName}</p>
                  <p className="truncate text-sm text-muted">@{r.target.username}</p>
                </div>
                <Tag tone={r.othersFromSame > 0 ? 'warning' : 'neutral'}>
                  {t('report.moreReports', { count: r.othersFromSame })}
                </Tag>
                <Tag tone={r.previousSanctions > 0 ? 'bad' : 'neutral'}>
                  {r.previousSanctions === 0
                    ? t('report.noSanctions')
                    : t('report.sanctionCount', { count: r.previousSanctions })}
                </Tag>
                <Link
                  to="/users/$id"
                  params={{ id: r.target.id }}
                  className="inline-flex items-center gap-1 text-sm font-medium text-accent-text hover:underline"
                >
                  {t('report.page')}
                  <ExternalLink aria-hidden="true" className="size-3.5" />
                </Link>
              </div>
            </Block>
          ) : null}

          {/* Their profile in each server, as it is now (Klang 0.0.28, P3). */}
          {isOpen && r.target && r.profileNow ? (
            <GuildProfiles
              person={{ id: r.target.id, displayName: r.target.displayName }}
              profiles={r.profileNow.guildProfiles}
              reportId={r.id}
              reportReason={r.reason}
            />
          ) : null}

          {isOpen ? (
            (r.sanctionsIssued?.length ?? 0) > 0 ? (
              <Block heading={t('report.issued')}>
                <IssuedSanctions r={r} />
              </Block>
            ) : null
          ) : (
            <Block
              heading={r.status === 'resolved' ? t('report.howResolved') : t('report.whyDismissed')}
            >
              <IssuedSanctions r={r} />
              {r.outcome ? (
                <p className="mb-1 text-sm font-semibold">
                  {r.outcome === 'duplicate' && r.duplicateOf
                    ? t('decisions:close.closedDuplicate', { id: r.duplicateOf })
                    : t(`decisions:outcomes.${r.outcome}`)}
                </p>
              ) : null}
              <p className="whitespace-pre-wrap text-base">{resolutionText(r)}</p>
              {r.publicComment ? (
                <p className="mt-2 border-l-2 border-line-strong pl-3 text-sm text-secondary">
                  <span className="block text-xs text-muted">
                    {t('decisions:close.commentSent')}
                  </span>
                  {r.publicComment}
                </p>
              ) : null}
              <p className="mt-1 text-xs text-muted">
                {r.assignedTo ? `${r.assignedTo.displayName} · ` : ''}
                {formatDate(r.resolvedAt)}
              </p>
            </Block>
          )}

          <StaffNotes targetType="report" targetId={r.id} />
          <LegalHold report={r} canEdit={isAdmin} />
        </div>
      </div>

      {isOpen ? (
        <footer className="shrink-0 border-t border-line bg-surface-raised">
          {closing ? (
            <ReportClosing
              report={r}
              proposed={proposedAction(r)}
              onCancel={() => {
                setClosing(false);
              }}
              onClosed={next}
            />
          ) : (
            <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-2 px-4 py-3 md:px-8">
              {r.targetType === 'appeal' ? (
                r.sanction?.inForce && r.sanction.revokedAt === null ? (
                  <Button
                    variant="secondary"
                    disabled={lift.isPending}
                    onClick={() => {
                      lift.mutate(r.sanction?.id ?? '');
                    }}
                  >
                    {t('report.acceptAppeal')}
                  </Button>
                ) : null
              ) : r.target ? (
                <Button
                  variant="danger"
                  data-decide-open
                  onClick={() => {
                    setDeciding('decide');
                  }}
                >
                  {r.target.bot
                    ? t('bots:report.suspend')
                    : t('decisions:report.decide', { name: r.target.displayName })}
                </Button>
              ) : null}
              {webhook?.exists ? <RemoveWebhook webhook={webhook} reportId={r.id} /> : null}
              {ownMessages.length > 0 && r.targetType === 'message' ? (
                <Button
                  variant="secondary"
                  data-remove-messages
                  onClick={() => {
                    setDeciding('remove_messages');
                  }}
                >
                  {t('decisions:report.removeMessages', { count: ownMessages.length })}
                </Button>
              ) : null}
              {/* A reported profile or server: remove what it shows, as it is now (the
                  snapshot above is from when it was reported). */}
              {r.profileNow && r.target ? (
                <RemoveMenu
                  reportId={r.id}
                  reportReason={r.reason}
                  owner={{ kind: 'user', id: r.target.id, ...r.profileNow }}
                />
              ) : r.serverNow ? (
                <RemoveMenu
                  reportId={r.id}
                  reportReason={r.reason}
                  owner={{ kind: 'server', ...r.serverNow }}
                />
              ) : null}
              <span className="flex-1" />
              <Button
                data-close-open
                onClick={() => {
                  setClosing(true);
                }}
              >
                {t('decisions:report.close')}
              </Button>
            </div>
          )}
        </footer>
      ) : null}

      {deciding && (deciding === 'remove_messages' ? removalSubject : r.target) ? (
        <DecisionDialog
          open
          mode={deciding}
          onClose={() => {
            setDeciding(null);
          }}
          onDone={() => {
            // Deciding is almost always closing: it's left open, with the outcome proposed.
            setClosing(true);
          }}
          subject={
            deciding === 'remove_messages' && removalSubject
              ? removalSubject
              : {
                  kind: r.target?.bot ? 'application' : 'user',
                  id: r.target?.id ?? '',
                  name: r.target?.displayName ?? '',
                }
          }
          reportId={r.id}
          reportReason={r.reason}
          messages={ownMessages}
          place={place}
        />
      ) : null}
    </article>
  );
}
