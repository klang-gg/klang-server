/**
 * The inbox's notifications (docs/00): what is for you, newest to oldest.
 *
 * Each notification takes you to its place —the message, Friends— and clicking it marks
 * it as read. Friend requests are answered right here, without going to Friends.
 */
import { selectRelationships, useGatewayStore, useProfile } from '@klang/client/gateway-store';
import { gifFromMessage, type Notification } from '@klang/shared';
import { Avatar, Button, IconButton, Skeleton, cn } from '@klang/ui';
import { Settings } from '@klang/ui/icons';
import { useMutation } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  BadgeCheck,
  Bell,
  CheckCheck,
  Code,
  Flag,
  ImageIcon,
  KeyRound,
  TriangleAlert,
} from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { api } from '../lib/api.js';
import {
  loadNotifications,
  markNotificationsRead,
  jumpToMessage,
  useNotificationBell,
} from '../lib/notifications.js';
import { showDecision } from '../lib/platform-moderation.js';
import { openSettings } from '../lib/subscription.js';
import { plainMessageText } from '../lib/timestamps.js';

import { DecisionIcon } from './decision-notice.js';
import { RenderBoundary } from './render-boundary.js';

/** One formatter per language: creating them is expensive and the list renders many. */
const relativeFormatters = new Map<string, Intl.RelativeTimeFormat>();

/** "5 min ago", in the active language; under a minute, `now`. */
function timeAgo(iso: string, language: string, now: string): string {
  let formatter = relativeFormatters.get(language);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(language, { numeric: 'auto', style: 'short' });
    relativeFormatters.set(language, formatter);
  }
  const seconds = (new Date(iso).getTime() - Date.now()) / 1000;
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [
    ['day', 86_400],
    ['hour', 3_600],
    ['minute', 60],
  ];
  for (const [unit, size] of steps) {
    if (Math.abs(seconds) >= size) return formatter.format(Math.round(seconds / size), unit);
  }
  return now;
}

function FriendRequest({ n }: { readonly n: Notification }) {
  const { t } = useTranslation(['notifications', 'common']);
  const relationships = useGatewayStore(selectRelationships);
  const actor = n.actor;
  const pending =
    actor !== null &&
    relationships.some((r) => r.user.id === actor.id && r.type === 'pending_incoming');
  const respond = useMutation({
    mutationFn: (accept: boolean) =>
      accept
        ? api.put(`/api/v1/users/@me/relationships/${actor?.id ?? ''}`, { type: 'friend' })
        : api.delete(`/api/v1/users/@me/relationships/${actor?.id ?? ''}`),
  });
  if (!pending) return null;

  return (
    <div className="flex gap-2 pb-2.5 pl-15">
      <Button
        size="sm"
        disabled={respond.isPending}
        onClick={() => {
          respond.mutate(true);
        }}
      >
        {t('common:actions.accept')}
      </Button>
      <Button
        size="sm"
        variant="secondary"
        disabled={respond.isPending}
        onClick={() => {
          respond.mutate(false);
        }}
      >
        {t('row.decline')}
      </Button>
    </div>
  );
}

function Row({ n, onGo }: { readonly n: Notification; readonly onGo: () => void }) {
  const { t } = useTranslation('notifications');
  const { t: tDecisions } = useTranslation('decisions');
  const { t: tChat } = useTranslation('chat');
  const { t: tDevelopers } = useTranslation('developers');
  const f = useFormatter();
  const navigate = useNavigate();
  // Whoever caused it, with their current profile: the notification stores the one from back then.
  const actor = useProfile(n.actor);
  // A webhook's mention has no actor: the webhook it was published as (docs/02).
  const webhook = n.actor === null ? n.data.webhook : undefined;
  const name = actor?.displayName ?? webhook?.name ?? t('row.someone');
  // A voice channel's chat is named without the hash, as in the list (docs/05).
  const isVoice = useGatewayStore(
    (state) =>
      n.channelId !== null &&
      state.servers.some((server) =>
        server.channels.some((channel) => channel.id === n.channelId && channel.type === 'voice'),
      ),
  );
  /** The name, in bold, and where it happened, dimmer: the pieces of the sentences. */
  const parts = {
    strong: <strong className="font-semibold text-primary" />,
    place: <span className="text-muted" />,
  };

  let icon: ReactNode;
  let text: ReactNode;
  let detail: ReactNode = null;
  /** The row's own buttons (answering a request): outside the row's button. */
  let actions: ReactNode = null;
  let go: (() => void) | null = null;

  switch (n.type) {
    case 'mention':
    case 'reply': {
      // Where it happened: "in #general · Game Night", or the DM.
      const key =
        n.type === 'mention'
          ? n.data.server
            ? 'row.mentionInServer'
            : 'row.mentionInDm'
          : n.data.server
            ? 'row.replyInServer'
            : 'row.replyInDm';
      text = (
        <SafeTrans
          t={t}
          i18nKey={key}
          values={{
            name,
            channel: n.data.channel ? (isVoice ? n.data.channel : `#${n.data.channel}`) : '',
            server: n.data.server ?? '',
          }}
          components={parts}
        />
      );
      // A GIF from the picker is only its clip's URL: "GIF", as the lists say (message-list-item).
      detail = !n.data.excerpt ? null : gifFromMessage(n.data.excerpt) === null ? (
        <span className="mt-1 line-clamp-2 border-l-2 border-line pl-2 text-sm text-secondary">
          {plainMessageText(n.data.excerpt, f)}
        </span>
      ) : (
        <span className="mt-1 flex items-center gap-1.5 border-l-2 border-line pl-2 text-sm text-secondary">
          <ImageIcon aria-hidden="true" className="size-3.5 text-muted" />
          {tChat('quote.gif')}
        </span>
      );
      go = () => {
        const { channelId, messageId, guildId } = n;
        if (channelId === null) return;
        if (messageId !== null) jumpToMessage(channelId, messageId);
        if (n.data.server && guildId !== null) {
          void navigate({ to: '/servers/$guildId/$channelId', params: { guildId, channelId } });
        } else {
          void navigate({ to: '/messages/$channelId', params: { channelId } });
        }
      };
      break;
    }
    case 'friend_request':
      text = <SafeTrans t={t} i18nKey="row.request" values={{ name }} components={parts} />;
      actions = <FriendRequest n={n} />;
      go = () => void navigate({ to: '/messages' });
      break;
    case 'friend_accept':
      text = <SafeTrans t={t} i18nKey="row.requestAccepted" values={{ name }} components={parts} />;
      go = () => void navigate({ to: '/messages' });
      break;
    case 'warning':
      if (n.data.leakedToken) {
        // GitHub found a bot token of yours in public and it was revoked (0.0.26, docs/12
        // 12.5): where it was, and the application's page in the portal to reset it.
        const leak = n.data.leakedToken;
        icon = (
          <span className="flex size-9 items-center justify-center rounded-full bg-danger/15 text-danger-text">
            <KeyRound aria-hidden="true" className="size-4" />
          </span>
        );
        text = (
          <strong className="font-semibold text-primary">
            {t('row.tokenLeaked', { application: leak.application })}
          </strong>
        );
        detail = (
          <>
            {leak.url ? (
              <span
                data-leak-url=""
                className="mt-1 line-clamp-2 border-l-2 border-line pl-2 text-sm break-all text-secondary"
              >
                {leak.url}
              </span>
            ) : null}
            <span className="mt-0.5 block text-sm text-accent-text">
              {t('row.tokenLeakedText')}
            </span>
          </>
        );
        go = () =>
          void navigate({
            to: '/developers/$applicationId',
            params: { applicationId: leak.applicationId },
            search: { tab: 'bot' },
          });
        break;
      }
      icon = (
        <span className="flex size-9 items-center justify-center rounded-full bg-danger/15 text-danger-text">
          <TriangleAlert aria-hidden="true" className="size-4.5" />
        </span>
      );
      text = <strong className="font-semibold text-danger-text">{t('row.staffNotice')}</strong>;
      detail = n.data.reason ? (
        <span className="mt-1 block text-sm text-secondary">{n.data.reason}</span>
      ) : null;
      break;
    case 'report_update':
      icon = (
        <span className="flex size-9 items-center justify-center rounded-full bg-accent-soft text-accent-text">
          <Flag aria-hidden="true" className="size-4" />
        </span>
      );
      text = n.data.appeal
        ? n.data.status === 'resolved'
          ? t('row.appealAccepted')
          : t('row.appealUpheld')
        : n.data.status === 'resolved'
          ? t('row.reportActioned')
          : t('row.reportNoViolation');
      // The staff's comment for whoever reported (art. 16.5 DSA, 0.0.22), as they wrote it.
      detail = n.data.comment ? (
        <span className="mt-1 line-clamp-3 border-l-2 border-line pl-2 text-sm text-secondary">
          {n.data.comment}
        </span>
      ) : null;
      break;
    case 'decision':
      // A staff decision that isn't a warning (0.0.22): without its content, like the bell says
      // it; opening it opens the notice (docs/02, notifications).
      icon = n.data.type ? <DecisionIcon type={n.data.type} size="sm" /> : null;
      text = (
        <strong className="font-semibold text-primary">
          {n.data.lifted ? tDecisions('inbox.lifted') : tDecisions('inbox.decision')}
        </strong>
      );
      detail = (
        <span className="mt-0.5 block text-sm text-accent-text">{tDecisions('inbox.open')}</span>
      );
      go = () => {
        if (n.sanctionId) showDecision(n.sanctionId);
      };
      break;
    case 'bot_beta_request':
      // One of your bots went past 100 servers and its unreviewed privileged intents were turned
      // off (Klang 0.0.30): it opens the Verification tab, where the review is asked.
      if (n.data.intentsOff) {
        const off = n.data.intentsOff;
        icon = (
          <span className="flex size-9 items-center justify-center rounded-full bg-surface-raised text-warning">
            <TriangleAlert aria-hidden="true" className="size-4" />
          </span>
        );
        text = (
          <strong className="font-semibold text-primary">
            {t('row.intentsOff', { name: off.application })}
          </strong>
        );
        detail = (
          <span className="mt-0.5 block text-sm text-secondary">
            {t('row.intentsOffText', {
              count: off.intents.length,
              intents: f.list(
                off.intents.map((intent) =>
                  tDevelopers(
                    intent === 'guildMembers'
                      ? 'bot.intents.members.title'
                      : 'bot.intents.content.title',
                  ),
                ),
              ),
            })}
          </span>
        );
        go = () =>
          void navigate({
            to: '/developers/$applicationId',
            params: { applicationId: off.applicationId },
            search: { tab: 'verification' },
          });
        break;
      }
      // The verification of one of your applications (Klang 0.0.28, D.10), which travels as the
      // beta's type: it opens the application's Verification tab. `intentsOnly` (0.0.30): the
      // review of a verified bot's intents.
      if (n.data.verification) {
        const verification = n.data.verification;
        const approved = verification.outcome === 'approved';
        icon = (
          <span
            className={cn(
              'flex size-9 items-center justify-center rounded-full',
              approved ? 'bg-accent-soft text-accent-text' : 'bg-surface-raised text-secondary',
            )}
          >
            {approved ? (
              <BadgeCheck aria-hidden="true" className="size-4" />
            ) : (
              <Code aria-hidden="true" className="size-4" />
            )}
          </span>
        );
        const intentsOnly = verification.intentsOnly === true;
        text = (
          <strong className="font-semibold text-primary">
            {intentsOnly
              ? approved
                ? t('row.intentsReviewApproved', { name: verification.application })
                : t('row.intentsReviewRejected', { name: verification.application })
              : approved
                ? t('row.verificationApproved', { name: verification.application })
                : t('row.verificationRejected', { name: verification.application })}
          </strong>
        );
        detail = approved ? (
          <span className="mt-0.5 block text-sm text-secondary">
            {intentsOnly ? t('row.intentsReviewApprovedText') : t('row.verificationApprovedText')}
          </span>
        ) : (
          <span className="mt-0.5 block text-sm text-secondary">
            {verification.rejection
              ? tDevelopers(`verification.reasons.${verification.rejection}`)
              : null}
            {n.data.reason ? (
              <span className="mt-1 line-clamp-3 block border-l-2 border-line pl-2">
                {n.data.reason}
              </span>
            ) : null}
          </span>
        );
        go = () =>
          void navigate({
            to: '/developers/$applicationId',
            params: { applicationId: verification.applicationId },
            search: { tab: 'verification' },
          });
        break;
      }
      // The answer to your request to join the bots beta (0.0.25, U15); it opens /developers.
      icon = (
        <span
          className={cn(
            'flex size-9 items-center justify-center rounded-full',
            n.data.betaRequest === 'approved'
              ? 'bg-accent-soft text-accent-text'
              : 'bg-surface-raised text-secondary',
          )}
        >
          <Code aria-hidden="true" className="size-4" />
        </span>
      );
      text = (
        <strong className="font-semibold text-primary">
          {n.data.betaRequest === 'approved' ? t('row.betaApproved') : t('row.betaRejected')}
        </strong>
      );
      detail =
        n.data.betaRequest === 'approved' ? (
          <span className="mt-0.5 block text-sm text-secondary">{t('row.betaApprovedText')}</span>
        ) : n.data.reason ? (
          <span className="mt-1 line-clamp-3 border-l-2 border-line pl-2 text-sm text-secondary">
            {n.data.reason}
          </span>
        ) : null;
      go = () => void navigate({ to: '/developers' });
      break;
  }

  return (
    <li
      className={cn(
        'rounded-ui transition-colors duration-150 ease-out has-[>button:hover]:bg-surface-hover',
        !n.read && 'bg-accent-soft/40',
      )}
    >
      <button
        type="button"
        onClick={() => {
          if (!n.read) markNotificationsRead([n.id]);
          if (go) {
            go();
            onGo();
          }
        }}
        className="flex w-full gap-3 rounded-ui px-3 py-2.5 text-left outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-hover"
      >
        {icon ?? (
          <Avatar
            name={actor?.displayName ?? webhook?.name ?? '?'}
            src={actor?.avatarUrl ?? webhook?.avatarUrl ?? null}
            accentColor={actor?.accentColor ?? null}
          />
        )}
        <span className="min-w-0 flex-1 text-base leading-snug text-secondary">
          {text}
          {detail}
          <span className="mt-0.5 block text-xs text-muted">
            {timeAgo(n.createdAt, f.language, t('row.now'))}
          </span>
        </span>
        {n.read ? null : (
          <span
            aria-label={t('row.new')}
            className="mt-1.5 size-2 shrink-0 rounded-full bg-accent"
          />
        )}
      </button>
      {actions}
    </li>
  );
}

/**
 * The inbox's "Notifications" tab (components/inbox.tsx): the list, newest first, with "Show
 * more" at the end. The first page is requested the first time it's shown after connecting
 * (and again if a reconnection empties it while it's open).
 */
export function NotificationsTab({ onNavigate }: { readonly onNavigate: () => void }) {
  const { t } = useTranslation('notifications');
  const items = useNotificationBell((s) => s.items);
  const loaded = useNotificationBell((s) => s.loaded);
  const loading = useNotificationBell((s) => s.loading);
  const hasMore = useNotificationBell((s) => s.hasMore);

  useEffect(() => {
    if (!loaded) void loadNotifications();
  }, [loaded]);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
      {!loaded ? (
        <div aria-hidden="true" className="flex flex-col gap-4 p-3">
          {[0, 1, 2].map((row) => (
            <div key={row} className="flex gap-3">
              <Skeleton className="size-8 shrink-0 rounded-full" />
              <div className="flex flex-1 flex-col gap-2 pt-1">
                <Skeleton className="h-3 w-2/3" />
                <Skeleton className="h-3 w-16" />
              </div>
            </div>
          ))}
        </div>
      ) : items.length === 0 ? (
        <InboxEmpty
          icon={<Bell aria-hidden="true" className="size-5" />}
          title={t('panel.emptyTitle')}
          text={t('panel.emptyText')}
        />
      ) : (
        <ul className="flex flex-col gap-0.5">
          {items.map((n) => (
            // A row that throws while painting is left out, not the whole inbox (docs/09).
            <RenderBoundary key={n.id} resetKey={n} fallback={null}>
              <Row n={n} onGo={onNavigate} />
            </RenderBoundary>
          ))}
        </ul>
      )}
      {loaded && hasMore ? (
        <Button
          variant="ghost"
          size="sm"
          className="mx-auto my-2 flex"
          disabled={loading}
          onClick={() => {
            void loadNotifications();
          }}
        >
          {t('panel.showMore')}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * What goes on the right of the inbox's header while "Notifications" is open, as icons (the
 * tabs take the room, and in German they're long): "Mark all as read", only with something
 * unread, and, one click away, Settings › Notifications, which decides what comes in here.
 */
export function NotificationsActions({ onClose }: { readonly onClose: () => void }) {
  const { t } = useTranslation('notifications');
  const anyUnread = useNotificationBell((s) => s.unread > 0 || s.items.some((n) => !n.read));
  return (
    <>
      {anyUnread ? (
        <IconButton
          label={t('panel.markAllRead')}
          size="sm"
          onClick={() => {
            // The button goes away with nothing unread: the focus goes to the open tab, as
            // when the inbox opens, not to the page's body. (Not to the settings button: its
            // tooltip would open, and Escape would close that instead of the inbox.)
            document
              .querySelector<HTMLElement>('[data-inbox] [role="tab"][data-state="active"]')
              ?.focus();
            markNotificationsRead();
          }}
        >
          <CheckCheck aria-hidden="true" />
        </IconButton>
      ) : null}
      <IconButton
        label={t('panel.settings')}
        size="sm"
        animation="spin"
        onClick={() => {
          onClose();
          openSettings('notifications');
        }}
      >
        <Settings aria-hidden="true" />
      </IconButton>
    </>
  );
}

/** An empty tab of the inbox: its icon in a chip, a line that invites, and how. */
export function InboxEmpty({
  icon,
  title,
  text,
}: {
  readonly icon: ReactNode;
  readonly title: string;
  readonly text: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-3 px-6 py-12 text-center">
      <span className="flex size-12 items-center justify-center rounded-full bg-surface-raised text-secondary shadow-raised">
        {icon}
      </span>
      <p className="max-w-72 text-base font-medium text-primary text-balance">{title}</p>
      <p className="max-w-72 text-sm text-muted text-pretty">{text}</p>
    </div>
  );
}
