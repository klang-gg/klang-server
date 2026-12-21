import {
  selectUser,
  useChannelMuted,
  useChannelUnread,
  useGatewayStore,
  useChannelMentions,
  useChannelTicket,
  useWhoIsTyping,
} from '@klang/client/gateway-store';
import {
  Permission,
  getEntitlements,
  effectiveTier,
  type Server,
  type ServerChannel,
} from '@klang/shared';
import {
  Avatar,
  CountBadge,
  IconButton,
  Menu,
  MenuContent,
  MenuAtPoint,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Tooltip,
  onRightClick,
  cn,
} from '@klang/ui';
import {
  ChevronDown,
  FolderPlus,
  Lock,
  MessageCircle,
  Plus,
  Settings,
  UserPlus,
} from '@klang/ui/icons';
import { Link, useMatchRoute, useNavigate } from '@tanstack/react-router';
import {
  ChartColumn,
  CircleUserRound,
  DoorOpen,
  Flag,
  Gem,
  Hash,
  Ticket,
  UserRound,
  UserRoundPen,
  Volume2,
} from 'lucide-react';
import { Suspense, lazy, useCallback, useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { openServerProfileEditor } from '../lib/guild-profile.js';
import { useSellsPlans } from '../lib/instance.js';
import { startReport } from '../lib/platform-moderation.js';
import {
  entryChannel,
  channelTree,
  toChannelBlocks,
  managesAnything,
  can,
  useDeleteChannel,
  useLeaveServer,
  useReorderChannels,
} from '../lib/servers.js';
import { readItem } from '../lib/stored-item.js';
import { useOpenThread } from '../lib/threads.js';
import { joinVoice, prewarmConnection, prewarmVoice, useVoice } from '../lib/voice.js';

import { ServerBanner } from './banner.js';
import { ChangeNicknameDialog } from './change-nickname-dialog.js';
import { ChannelMenuItems, channelMenuLabel } from './channel-menu.js';
import { ChannelSettingsDialog } from './channel-settings.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { GuildPrivacyOptions } from './guild-privacy-options.js';
import { InviteDialog } from './invite-dialog.js';
import { MuteIndicator, MuteOptions, NotificationLevelOptions } from './mute.js';
import { useServerOvertureText } from './overture.js';
import { PausedJoinsStrip } from './paused-joins-strip.js';
import { CreateChannelDialog } from './server-dialogs.js';
import { ServerSettingsDialog } from './server-settings.js';
import { UpgradeServerDialog } from './subscription.js';
import { FollowedThreads } from './threads.js';
import { TypingInRow } from './typing.js';
import { useVoiceDropTarget } from './voice-drag.js';
import { VoiceStatusField, VoiceStatusText } from './voice-status.js';
import { RoomTimer, VoiceParticipants, useVoiceChannelSince, useVoiceOccupancy } from './voice.js';

/** The tree with dragging, in its own chunk: only whoever can reorder downloads it. */
const SortableChannelTree = lazy(() =>
  import('./sortable.js').then((module) => ({ default: module.SortableChannelTree })),
);

/** Collapsed categories are remembered per server, in this browser and nowhere else. */
function readCollapsed(guildId: string): Set<string> {
  try {
    const saved = readItem(localStorage, `klang:collapsed-categories:${guildId}`);
    return new Set(saved ? (JSON.parse(saved) as string[]) : []);
  } catch {
    return new Set();
  }
}

function saveCollapsed(guildId: string, collapsed: Set<string>): void {
  try {
    localStorage.setItem(`klang:collapsed-categories:${guildId}`, JSON.stringify([...collapsed]));
  } catch {
    // Without storage (private mode), categories expand again on reload.
  }
}

/**
 * The cutout of what goes over an avatar (`--avatar-cutout`): the row's colour, which follows
 * the background when it changes on hover or with its menu open. The faces of "is typing" use
 * it to separate from each other.
 */
const ROW_CUTOUT =
  '[--avatar-cutout:var(--surface-ground)] hover:[--avatar-cutout:var(--surface-raised)] group-data-menu-open/channel:[--avatar-cutout:var(--surface-raised)]';
const ROW_MENU_CUTOUT =
  '[--avatar-cutout:var(--surface-ground)] hover:[--avatar-cutout:var(--surface-raised)] group-data-menu-open/row-menu:[--avatar-cutout:var(--surface-raised)]';

/**
 * A channel row.
 *
 * Unread goes in white and with the pill on the left; mentions, with their count. Each
 * row subscribes only to its own: a message in one channel doesn't repaint the others.
 */
/**
 * A voice channel: clicking it is joining (it doesn't navigate anywhere, the call goes
 * with you while you keep reading). Below, who is inside.
 *
 * It is also a chat (docs/05, text in voice channels): the speech bubble opens it
 * without connecting you, and unread and mentions are marked as in a text row.
 */
function VoiceRow({
  server,
  channel,
  active,
  manages,
  invites,
  onEdit,
  onInvite,
  onMenu,
  editingStatus,
  onStopEditingStatus,
}: {
  readonly server: Server;
  readonly channel: ServerChannel;
  /** Whether its chat is what is open. */
  readonly active: boolean;
  readonly manages: boolean;
  /** Whether I can create invites here: an invite from here leads to this voice channel. */
  readonly invites: boolean;
  readonly onEdit: (channel: ServerChannel) => void;
  readonly onInvite: (channel: ServerChannel) => void;
  readonly onMenu: (channel: ServerChannel, x: number, y: number) => void;
  /** Whether its status is being written here (from the right click, docs/05). */
  readonly editingStatus: boolean;
  readonly onStopEditingStatus: () => void;
}) {
  const { t } = useTranslation('servers');
  const { t: tVoice } = useTranslation('voice');
  const navigate = useNavigate();
  // Muted (docs/03, muting), unread doesn't draw attention: the row dims.
  const muted = useChannelMuted(channel.id, channel.parentId);
  const unread = useChannelUnread(channel.id) && !muted;
  const mentions = useChannelMentions(channel.id);
  // The button carries its name in `aria-label`: unread and mentions are described to it
  // separately, so that the screen reader says them too.
  const unreadId = useId();
  const mentionsId = useId();
  const statusId = useId();
  const typingId = useId();
  // "Is typing" in its chat (docs/08), except with the chat open (it already says it above
  // the composer) or muted (it shows silent).
  const typing = useWhoIsTyping(channel.id).length > 0 && !active && !muted;
  // The call's status (docs/05), in a quiet line under the name. While it is being
  // written, the field below takes its place.
  const status = editingStatus ? undefined : channel.voiceStatus;
  const description =
    [
      unread && !active ? unreadId : null,
      mentions > 0 ? mentionsId : null,
      typing ? typingId : null,
      status === undefined ? null : statusId,
    ]
      .filter((id) => id !== null)
      .join(' ') || undefined;
  const connectedHere = useVoice(
    (state) => state.channelId === channel.id && state.connection !== 'out',
  );
  const occupied = useVoiceOccupancy(server.id, channel.id);
  const since = useVoiceChannelSince(server.id, channel.id);
  const limit = channel.userLimit ?? 0;
  const canJoin = can(channel.permissions, Permission.CONNECT);
  const full = limit > 0 && occupied >= limit && !connectedHere;
  // Dropping here someone dragged from another voice channel moves them (voice-drag.ts).
  const drop = useVoiceDropTarget(server.id, channel);
  // The chat bubble is always there; invite and edit, depending on permissions.
  const buttons = 1 + Number(manages) + Number(invites);
  // With its chat open, the buttons stay visible, as in the open text channel.
  const padding = buttons === 1 ? 'pr-7' : buttons === 2 ? 'pr-14' : 'pr-[5.25rem]';

  return (
    <div {...drop.props} data-drop-here={drop.highlighted ? '' : undefined}>
      <div
        className="reveal group/channel relative"
        {...onRightClick((x, y) => {
          onMenu(channel, x, y);
        })}
      >
        {unread && !active ? (
          <span
            aria-hidden="true"
            className="absolute -left-2 top-1/2 h-2 w-1 -translate-y-1/2 rounded-r-full bg-primary"
          />
        ) : null}
        <button
          type="button"
          disabled={!canJoin}
          aria-pressed={connectedHere}
          aria-describedby={description}
          aria-label={t(full ? 'sidebar.voice.fullLabel' : 'sidebar.voice.label', {
            name: channel.name,
          })}
          onClick={() => {
            void joinVoice(server.id, channel.id, server.tier);
          }}
          // Hovering (or focusing) a voice channel is almost joining: what will be needed is
          // downloaded and prepared, so that clicking doesn't have to wait for it (docs/05).
          onPointerEnter={prewarmVoice}
          onFocus={prewarmVoice}
          className={cn(
            // The same breathing room on both sides: the counter can't be stuck to the edge.
            'flex w-full flex-col justify-center rounded-ui px-2 text-left outline-none transition-[background-color,color] duration-200 ease-out',
            // With a status, two lines: the name at its usual height and the status below.
            status === undefined ? 'h-9' : 'min-h-9 py-1.5',
            'focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent-hover',
            'disabled:cursor-not-allowed disabled:opacity-60',
            connectedHere || active
              ? 'bg-surface-selected text-primary [--avatar-cutout:var(--surface-selected)]'
              : unread
                ? `text-primary hover:bg-surface-raised group-data-menu-open/channel:bg-surface-raised ${ROW_CUTOUT}`
                : `text-muted hover:bg-surface-raised hover:text-secondary group-data-menu-open/channel:bg-surface-raised group-data-menu-open/channel:text-secondary ${ROW_CUTOUT}`,
            // With someone dragged over it who can be dropped here: light and a ring, without
            // the accent (it isn't a primary action, docs/08).
            drop.highlighted && 'bg-surface-hover text-primary ring-1 ring-inset ring-line',
          )}
        >
          <span
            className={cn(
              'flex h-5 items-center gap-2 transition-[padding] duration-200 ease-out',
              // The buttons (chat, invite, edit) appear on top on hover: they get their room
              // and the counter and the limit move aside, instead of staying underneath. Only
              // on this line: the status below has no buttons on top and keeps the full width.
              active
                ? padding
                : buttons === 1
                  ? 'group-hover/channel:pr-7 group-focus-within/channel:pr-7'
                  : buttons === 2
                    ? 'group-hover/channel:pr-14 group-focus-within/channel:pr-14'
                    : 'group-hover/channel:pr-[5.25rem] group-focus-within/channel:pr-[5.25rem]',
            )}
          >
            {/* With people inside, the speaker lights up: you see at a glance where someone is. */}
            <Volume2
              aria-hidden="true"
              className={cn(
                'size-[18px] shrink-0 transition-colors duration-200',
                occupied > 0 ? 'text-online' : 'opacity-70',
              )}
            />
            <span
              className={cn(
                'min-w-0 flex-1 truncate text-base',
                unread && !active ? 'font-semibold' : 'font-medium',
                muted && !active && !connectedHere && 'opacity-60',
              )}
            >
              {channel.name}
            </span>
            <MuteIndicator scope="channel" id={channel.id} />
            {unread && !active ? (
              <span id={unreadId} className="sr-only">
                {t('sidebar.channel.unread')}
              </span>
            ) : null}
            {typing ? (
              <TypingInRow channelId={channel.id} guildId={server.id} withFaces id={typingId} />
            ) : null}
            {mentions > 0 ? (
              <CountBadge
                id={mentionsId}
                count={mentions}
                aria-label={t('sidebar.channel.mentions', { count: mentions })}
              />
            ) : null}
            {since ? <RoomTimer since={since} /> : null}
            {limit > 0 ? (
              <span
                data-tabular
                className={cn(
                  'shrink-0 rounded-full px-1.5 text-2xs font-medium',
                  full ? 'bg-danger/20 text-danger-text' : 'bg-surface-hover text-muted',
                )}
              >
                {occupied}/{limit}
              </span>
            ) : null}
          </span>
          {status === undefined ? null : (
            <span
              id={statusId}
              data-voice-status
              // Whole on hover, since in the list it is cut. It starts where the name does,
              // not under the speaker.
              title={status}
              className="truncate pl-[26px] text-xs font-normal text-muted"
            >
              <span className="sr-only">{tVoice('channelStatus.description', { status })}</span>
              <span aria-hidden="true">
                <VoiceStatusText text={status} />
              </span>
            </span>
          )}
        </button>
        <span
          className={cn(
            'absolute right-1 flex items-center',
            // With a status, at the height of the name (the first line), not between the two.
            status === undefined ? 'top-1/2 -translate-y-1/2' : 'top-0.5',
            !active && 'revealable',
          )}
        >
          <IconButton
            label={t('sidebar.voice.openChat', { name: channel.name })}
            size="xs"
            active={active}
            onClick={() => {
              // Reading its chat doesn't connect you: for that you click the name (docs/05).
              void navigate({
                to: '/servers/$guildId/$channelId',
                params: { guildId: server.id, channelId: channel.id },
              });
            }}
          >
            <MessageCircle aria-hidden="true" />
          </IconButton>
          {invites ? (
            <IconButton
              label={t('sidebar.voice.invite', { name: channel.name })}
              size="xs"
              onClick={() => {
                onInvite(channel);
              }}
            >
              <UserPlus aria-hidden="true" />
            </IconButton>
          ) : null}
          {manages ? (
            <IconButton
              label={t('sidebar.voice.edit', { name: channel.name })}
              size="xs"
              animation="spin"
              onClick={() => {
                onEdit(channel);
              }}
            >
              <Settings aria-hidden="true" />
            </IconButton>
          ) : null}
        </span>
      </div>
      {editingStatus ? (
        // Under the name, where the status is read: it is written in its place.
        <VoiceStatusField
          channel={channel}
          onDone={onStopEditingStatus}
          onFrame
          className="pb-1.5 pl-[34px] pr-1 pt-0.5"
        />
      ) : null}
      <VoiceParticipants server={server} channel={channel} />
    </div>
  );
}

/**
 * The padlock of a closed ticket, after the name: still and quiet like the bell of what is
 * muted (it says how it is, it isn't an action), with "Closed" in its tooltip and for the
 * screen reader.
 */
/**
 * A category's name in its header and, muted (Klang 0.0.24; docs/03, muting), dimmed like its
 * channels and with the struck-through bell. Apart so that muting it only repaints this.
 */
function CategoryName({ id, name }: { readonly id: string; readonly name: string }) {
  const muted = useChannelMuted(id);
  return (
    <>
      <span className={cn('truncate', muted && 'opacity-60')}>{name}</span>
      <MuteIndicator scope="channel" id={id} />
    </>
  );
}

function ClosedTicketMark() {
  const { t } = useTranslation('servers');
  return (
    <Tooltip label={t('sidebar.channel.ticket.closed')} side="top">
      <span data-still-icons data-ticket-closed="" className="flex shrink-0 text-muted">
        <Lock aria-hidden="true" className="size-3.5" />
        <span className="sr-only">{t('sidebar.channel.ticket.closed')}</span>
      </span>
    </Tooltip>
  );
}

/**
 * Who is handling a ticket, on the right of its row: their small avatar, with their name in
 * the tooltip and for the screen reader. If it's you, with the accent ring, like what is
 * yours in reactions (docs/08). Each piece subscribes to its own: their member entry in the
 * server, their current profile or you.
 */
function TicketHandler({ guildId, userId }: { readonly guildId: string; readonly userId: string }) {
  const { t } = useTranslation('servers');
  const me = useGatewayStore((state) => (state.user?.id === userId ? state.user : null));
  const member = useGatewayStore((state) => state.members[guildId]?.[userId]);
  const profile = useGatewayStore((state) => state.profiles[userId]);
  const user = me ?? profile ?? member?.user ?? null;
  const name = member?.nickname ?? user?.displayName ?? null;
  const text =
    me !== null
      ? t('sidebar.channel.ticket.handledByYou')
      : name === null
        ? t('sidebar.channel.ticket.handledBySomeone')
        : t('sidebar.channel.ticket.handledBy', { name });

  return (
    <Tooltip label={text} side="top">
      <span
        data-ticket-handler={me !== null ? 'me' : userId}
        className="flex shrink-0 items-center"
      >
        {user === null ? (
          // Still without their member entry (a big server): the silhouette, not made-up initials.
          <span
            aria-hidden="true"
            className="flex size-5 items-center justify-center rounded-full bg-surface-hover text-muted"
          >
            <UserRound className="size-3" />
          </span>
        ) : (
          <span aria-hidden="true" className="flex">
            <Avatar
              size="xs"
              name={name ?? user.displayName}
              src={user.avatarUrl}
              accentColor={user.accentColor}
              className={cn(me !== null && 'outline-[1.5px] outline-offset-1 outline-accent')}
            />
          </span>
        )}
        <span className="sr-only">{text}</span>
      </span>
    </Tooltip>
  );
}

function ChannelRow({
  server,
  channel,
  active,
  onEdit,
  onInvite,
  onMenu,
  editingStatus,
  onStopEditingStatus,
  threadOpen = false,
}: {
  readonly server: Server;
  readonly channel: ServerChannel;
  readonly active: boolean;
  /** One of its threads is open in the panel next to it: the thread's row is the marked one. */
  readonly threadOpen?: boolean;
  readonly onEdit: (channel: ServerChannel) => void;
  readonly onInvite: (channel: ServerChannel) => void;
  readonly onMenu: (channel: ServerChannel, x: number, y: number) => void;
  readonly editingStatus: boolean;
  readonly onStopEditingStatus: () => void;
}) {
  const { t } = useTranslation('servers');
  // Muted (docs/03, muting), unread doesn't draw attention: the row dims.
  const muted = useChannelMuted(channel.id, channel.parentId);
  const unread = useChannelUnread(channel.id) && !muted;
  const mentions = useChannelMentions(channel.id);
  // A ticket (docs/08, tickets): its icon, dimmed with the padlock when closed, and who
  // handles it. From the store and not from `channel`: claiming or passing it repaints only
  // this row.
  const ticket = useChannelTicket(channel.id);
  const closed = ticket?.status === 'closed';
  const dimmed = (muted || closed) && !active;
  const manages = can(server.permissions, Permission.MANAGE_CHANNELS);
  const invites = can(channel.permissions, Permission.CREATE_INVITE);

  const classes = cn(
    'reveal group/channel relative flex h-9 items-center gap-2 rounded-ui pl-2 pr-1 outline-none transition-[background-color,color] duration-150 ease-out',
    'focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent-hover',
    active && threadOpen
      ? // Its open thread, just below, is the one fully marked: the channel stays, softer.
        'bg-surface-raised text-primary [--avatar-cutout:var(--surface-raised)]'
      : active
        ? 'bg-surface-selected text-primary [--avatar-cutout:var(--surface-selected)]'
        : unread
          ? `text-primary hover:bg-surface-raised group-data-menu-open/row-menu:bg-surface-raised ${ROW_MENU_CUTOUT}`
          : `text-muted hover:bg-surface-raised hover:text-secondary group-data-menu-open/row-menu:bg-surface-raised group-data-menu-open/row-menu:text-secondary ${ROW_MENU_CUTOUT}`,
  );

  if (channel.type === 'voice') {
    return (
      <VoiceRow
        server={server}
        channel={channel}
        active={active}
        manages={manages}
        invites={invites}
        onEdit={onEdit}
        onInvite={onInvite}
        onMenu={onMenu}
        editingStatus={editingStatus}
        onStopEditingStatus={onStopEditingStatus}
      />
    );
  }

  return (
    <div
      className="group/row-menu relative"
      {...onRightClick((x, y) => {
        onMenu(channel, x, y);
      })}
    >
      {unread && !active ? (
        <span
          aria-hidden="true"
          className="absolute -left-2 top-1/2 h-2 w-1 -translate-y-1/2 rounded-r-full bg-primary"
        />
      ) : null}
      <Link
        to="/servers/$guildId/$channelId"
        params={{ guildId: server.id, channelId: channel.id }}
        aria-current={active ? 'page' : undefined}
        // A link's native drag cancels the pointer events, and with them the reordering
        // one: in this list, dragging a channel is moving it.
        draggable={false}
        className={classes}
      >
        {ticket ? (
          <Ticket
            aria-hidden="true"
            data-ticket-icon=""
            className={cn('size-[18px] shrink-0', dimmed ? 'opacity-40' : 'opacity-70')}
          />
        ) : (
          <Hash
            aria-hidden="true"
            className={cn('size-[18px] shrink-0', dimmed ? 'opacity-40' : 'opacity-70')}
          />
        )}
        <span
          className={cn(
            'min-w-0 flex-1 truncate text-base',
            unread || active ? 'font-semibold' : 'font-medium',
            dimmed && 'opacity-60',
          )}
        >
          {channel.name}
        </span>
        <MuteIndicator scope="channel" id={channel.id} />
        {closed ? <ClosedTicketMark /> : null}
        {unread && !active ? <span className="sr-only">{t('sidebar.channel.unread')}</span> : null}
        {/* "Is typing", with the faces of whoever is typing (docs/08). Not in the open
            channel, which says it above the composer, nor in a muted one. */}
        {active || muted ? null : (
          <TypingInRow channelId={channel.id} guildId={server.id} withFaces />
        )}

        {mentions > 0 ? (
          <CountBadge
            count={mentions}
            aria-label={t('sidebar.channel.mentions', { count: mentions })}
          />
        ) : null}
        {/* Who handles it, while it is open: once closed nobody handles it any more. */}
        {ticket && !closed && ticket.claimedBy !== null ? (
          <TicketHandler guildId={server.id} userId={ticket.claimedBy} />
        ) : null}

        {/* They open little by little (in width and fading in) on hover; in the open
            channel, always. */}
        <span className="revealable-width" data-open={active ? '' : undefined}>
          <span className="flex items-center">
            {invites ? (
              <IconButton
                label={t('sidebar.channel.invite', { name: channel.name })}
                size="xs"
                onClick={(event) => {
                  event.preventDefault();
                  onInvite(channel);
                }}
              >
                <UserPlus aria-hidden="true" />
              </IconButton>
            ) : null}
            {manages ? (
              <IconButton
                label={t('sidebar.channel.edit', { name: channel.name })}
                animation="spin"
                size="xs"
                onClick={(event) => {
                  event.preventDefault();
                  onEdit(channel);
                }}
              >
                <Settings aria-hidden="true" />
              </IconButton>
            ) : null}
          </span>
        </span>
      </Link>
    </div>
  );
}

/**
 * The server's tier, next to its name.
 *
 * It is a badge and not an action, so it doesn't carry the accent (docs/08): it is the same
 * diamond as "Upgrade server", in the interface's grey. Tier 1 goes outlined and Tier 2
 * filled and lighter: they are told apart by shape, not only by colour. Clicking it leads to
 * upgrading the server, where what each one brings is listed.
 */
function TierMark({
  tier,
  until,
  fromOverture,
  overImage,
  onPress,
}: {
  readonly tier: number;
  readonly until: string | null;
  /** Who gives it Tier 1 for life (Overture Pass), in one sentence. */
  readonly fromOverture: string | null;
  /** On top of the banner it goes in white, like the name. */
  readonly overImage: boolean;
  readonly onPress: () => void;
}) {
  const { t } = useTranslation('servers');
  const f = useFormatter();
  // "November 12", as in "Upgrade server": a tier ends before a year.
  const label = until
    ? t('sidebar.tier.labelUntil', {
        tier,
        date: f.date(until, { day: 'numeric', month: 'long' }),
      })
    : t('sidebar.tier.label', { tier });
  const text = fromOverture === null ? label : `${label}. ${fromOverture}`;
  return (
    <Tooltip label={text} side="bottom">
      <button
        type="button"
        aria-label={text}
        onClick={onPress}
        className={cn(
          'absolute left-3 top-1/2 z-10 flex size-7 -translate-y-1/2 animate-[pop-in_200ms_var(--ease-out)] items-center justify-center rounded-full outline-none transition-[color,scale] duration-150 ease-out hover:text-primary focus-visible:outline-2 focus-visible:outline-accent-hover active:scale-[0.94]',
          overImage
            ? cn(
                'drop-shadow-[0_1px_2px_rgb(0_0_0/0.45)] hover:text-white',
                tier === 2 ? 'text-white' : 'text-white/80',
              )
            : tier === 2
              ? 'text-primary'
              : 'text-secondary',
        )}
      >
        <Gem
          aria-hidden="true"
          className={cn('size-4', tier === 2 && 'fill-current [fill-opacity:0.28]')}
        />
      </button>
    </Tooltip>
  );
}

/**
 * A server's column: its name with the menu, and the channels by category.
 *
 * It takes the same place as the direct messages list: the rail decides which one shows.
 */
export function ServerSidebar({ server }: { readonly server: Server }) {
  const { t } = useTranslation('servers');
  const { t: tMenus } = useTranslation('menus');
  const { t: tSettings } = useTranslation(['serverSettings', 'common']);
  const matchRoute = useMatchRoute();
  const navigate = useNavigate();
  const leave = useLeaveServer();
  const reorder = useReorderChannels(server.id);
  const me = useGatewayStore(selectUser);

  // With voice channels, the connection to the voice server (DNS and TLS) is pre-warmed when
  // entering the server: an empty request, once a minute at most (docs/05).
  const hasVoice = server.channels.some((channel) => channel.type === 'voice');
  useEffect(() => {
    if (hasVoice) prewarmConnection();
  }, [server.id, hasVoice]);

  const [collapsed, setCollapsed] = useState(() => readCollapsed(server.id));
  const [dialog, setDialog] = useState<
    | { kind: 'invite'; channelId: string | null }
    | { kind: 'create-channel'; parentId: string | null }
    | { kind: 'create-category' }
    | { kind: 'settings' }
    | { kind: 'upgrade' }
    | { kind: 'channel'; channel: ServerChannel }
    | { kind: 'leave' }
    | { kind: 'nickname' }
    | { kind: 'delete'; channel: ServerChannel }
    | null
  >(null);
  // The right-click menu of a channel or a category, where it was clicked.
  const [channelMenu, setChannelMenu] = useState<{
    channel: ServerChannel;
    x: number;
    y: number;
  } | null>(null);
  const openChannelMenu = useCallback((channel: ServerChannel, x: number, y: number) => {
    setChannelMenu({ channel, x, y });
  }, []);
  // Right click on the empty space of the list (not on a channel): create a channel or a
  // category, as in Discord. Rows stop their own right click, so this one only comes from the gap.
  const [gapMenu, setGapMenu] = useState<{ x: number; y: number } | null>(null);
  // The voice channel whose status is being written under its name (from the right click).
  const [editingStatus, setEditingStatus] = useState<string | null>(null);
  const stopEditingStatus = useCallback(() => {
    setEditingStatus(null);
  }, []);
  const deleteChannel = useDeleteChannel();

  const entries = channelTree(server);
  const managesChannels = can(server.permissions, Permission.MANAGE_CHANNELS);
  const onGapContextMenu = managesChannels
    ? onRightClick((x, y) => {
        setGapMenu({ x, y });
      }).onContextMenu
    : undefined;
  const inviteChannel = entryChannel(server);
  const canInvite =
    inviteChannel !== null && can(inviteChannel.permissions, Permission.CREATE_INVITE);
  // The owner can't leave: they would first have to delete the server.
  const isOwner = server.ownerId === me?.id;
  const tier = effectiveTier(server);
  const fromOverture = useServerOvertureText(server.id, server.overture);
  // Tiers are only sold in Klang Cloud: a self-hosted install has no upgrading (docs/14).
  const billing = useSellsPlans();
  // Without a tier the banner isn't shown, but it stays saved: it comes back on its own with
  // the tier (docs/06).
  const bannerUrl = getEntitlements(server).guildBanner ? server.bannerUrl : null;
  // Whether the banner has already fully passed under the name while scrolling.
  const [bannerCovered, setBannerCovered] = useState(false);
  const observeBanner = useCallback((banner: HTMLDivElement | null) => {
    if (!banner) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        setBannerCovered(entry ? !entry.isIntersecting : false);
      },
      // The line is the bottom edge of the name (h-14): above it, it is already covered.
      { root: banner.closest('[data-scrollable]'), rootMargin: '-56px 0px 0px 0px' },
    );
    observer.observe(banner);
    return () => {
      observer.disconnect();
      setBannerCovered(false);
    };
  }, []);

  const toggle = (categoryId: string): void => {
    const next = new Set(collapsed);
    if (next.has(categoryId)) next.delete(categoryId);
    else next.add(categoryId);
    setCollapsed(next);
    saveCollapsed(server.id, next);
  };

  const close = (open: boolean): void => {
    if (!open) setDialog(null);
  };

  // The thread open in its panel, if it's from this server: its row in the list is the selected one.
  const openThreadId = useOpenThread((state) =>
    state.open?.guildId === server.id ? state.open.threadId : null,
  );
  // The channel that thread hangs from: while it's in view, both rows are marked.
  const openThreadParent = useGatewayStore((state) =>
    openThreadId === null ? null : (state.threads[openThreadId]?.parentId ?? null),
  );

  const isActive = (channel: ServerChannel): boolean =>
    Boolean(
      matchRoute({
        to: '/servers/$guildId/$channelId',
        params: { guildId: server.id, channelId: channel.id },
      }),
    );

  /**
   * A channel's row, or null if it is inside a collapsed category and isn't the open one:
   * collapsed, it keeps showing the open channel, because losing sight of it when collapsing
   * is losing where you are.
   */
  const row = (channel: ServerChannel, isCollapsed: boolean) =>
    isCollapsed && !isActive(channel) ? null : (
      <>
        <ChannelRow
          server={server}
          channel={channel}
          active={isActive(channel)}
          onEdit={(target) => {
            setDialog({ kind: 'channel', channel: target });
          }}
          onInvite={(target) => {
            setDialog({ kind: 'invite', channelId: target.id });
          }}
          onMenu={openChannelMenu}
          editingStatus={editingStatus === channel.id}
          onStopEditingStatus={stopEditingStatus}
          threadOpen={openThreadParent === channel.id}
        />
        {/* The active threads you follow, under their channel (docs/02, threads). The open one
            is only selected while its channel is the one in view: elsewhere its panel doesn't
            show, so marking it would say you're somewhere you aren't. */}
        {channel.type === 'category' ? null : (
          <FollowedThreads
            server={server}
            parentId={channel.id}
            activeThreadId={isActive(channel) ? openThreadId : null}
          />
        )}
      </>
    );

  const header = (category: ServerChannel) => {
    const isCollapsed = collapsed.has(category.id);
    return (
      <div
        className="reveal group/category flex h-7 items-center pr-1"
        {...onRightClick((x, y) => {
          openChannelMenu(category, x, y);
        })}
      >
        <button
          type="button"
          aria-expanded={!isCollapsed}
          onClick={() => {
            toggle(category.id);
          }}
          className="flex min-w-0 flex-1 items-center gap-1 rounded-ui px-1 text-xs font-medium text-muted outline-none transition-colors duration-150 ease-out hover:text-secondary group-data-menu-open/category:text-secondary focus-visible:outline-2 focus-visible:outline-accent-hover"
        >
          <ChevronDown
            aria-hidden="true"
            className={cn(
              'size-3 shrink-0 transition-transform duration-200 ease-out',
              isCollapsed && '-rotate-90',
            )}
          />
          <CategoryName id={category.id} name={category.name} />
        </button>
        {managesChannels ? (
          <>
            {/* Its name, its permissions or deleting it: channel settings know about categories. */}
            <IconButton
              label={t('sidebar.category.edit', { name: category.name })}
              size="xs"
              className="revealable"
              onClick={() => {
                setDialog({ kind: 'channel', channel: category });
              }}
            >
              <Settings aria-hidden="true" />
            </IconButton>
            <IconButton
              label={t('sidebar.category.createChannel', { name: category.name })}
              size="xs"
              className="revealable"
              onClick={() => {
                setDialog({ kind: 'create-channel', parentId: category.id });
              }}
            >
              <Plus aria-hidden="true" />
            </IconButton>
          </>
        ) : null}
      </div>
    );
  };

  /** The tree without dragging: the one for whoever doesn't manage channels, and while the other loads. */
  const staticTree = (
    <div className="pt-1">
      {toChannelBlocks(entries).map((block) => {
        const list = (channels: readonly ServerChannel[], isCollapsed: boolean) =>
          channels.map((channel) => {
            const content = row(channel, isCollapsed);
            return content === null ? null : <li key={channel.id}>{content}</li>;
          });

        if (block.kind === 'loose') {
          return (
            <ul
              key={`loose:${block.channels[0]?.id ?? ''}`}
              className={cn('flex flex-col gap-0.5', block.afterCategory && 'pt-4')}
            >
              {list(block.channels, false)}
            </ul>
          );
        }

        return (
          <section key={block.category.id} className="pt-4">
            {header(block.category)}
            <ul className="flex flex-col gap-0.5">
              {list(block.channels, collapsed.has(block.category.id))}
            </ul>
          </section>
        );
      })}
    </div>
  );

  // The channel in the settings, live: if someone renames it while it is open, it shows.
  const channelInSettings =
    dialog?.kind === 'channel'
      ? (server.channels.find((c) => c.id === dialog.channel.id) ?? dialog.channel)
      : null;

  // The name is a button like the rows below: rounded and with room around it, not a block
  // that lights up from edge to edge. The tier mark goes on top of the button and not inside
  // (a button can't go inside another), but the whole row lights up as well when hovering
  // it. Over the banner it goes in white, and on hover it darkens instead of lightening: a
  // light grey on top of a photo reads as a patch.
  const serverHeader = (overImage: boolean) => (
    <div className="group/row relative flex h-14 shrink-0 items-center px-2">
      {tier > 0 ? (
        <TierMark
          tier={tier}
          until={server.tierExpiresAt}
          fromOverture={fromOverture}
          overImage={overImage}
          onPress={() => {
            setDialog({ kind: 'upgrade' });
          }}
        />
      ) : null}
      <Menu>
        <MenuTrigger asChild>
          <button
            type="button"
            className={cn(
              'group/header flex h-10 w-full items-center gap-2 px-2 text-left outline-none transition-colors duration-150 ease-out focus-visible:outline-2 focus-visible:outline-accent-hover',
              overImage
                ? // The same radius as the banner: they go corner to corner.
                  'rounded-card text-white [text-shadow:0_1px_2px_rgb(0_0_0/0.45)] group-hover/row:bg-black/25 data-[state=open]:bg-black/35'
                : 'rounded-ui group-hover/row:bg-surface-hover data-[state=open]:bg-surface-selected',
              tier > 0 && 'pl-9',
            )}
          >
            <span className="min-w-0 flex-1 truncate text-lg font-semibold tracking-tight">
              {server.name}
            </span>
            <MuteIndicator
              scope="guild"
              id={server.id}
              className={overImage ? 'text-white/80' : undefined}
            />
            <ChevronDown
              aria-hidden="true"
              className={cn(
                'size-4 shrink-0 transition-[transform,color] duration-200 ease-out group-data-[state=open]/header:rotate-180',
                overImage
                  ? 'text-white/80 group-hover/header:text-white'
                  : 'text-muted group-hover/header:text-secondary group-data-[state=open]/header:text-primary',
              )}
            />
          </button>
        </MenuTrigger>
        {/* The same width as the name: it reads as its continuation. */}
        <MenuContent align="start" className="w-(--radix-dropdown-menu-trigger-width)">
          {canInvite ? (
            <MenuItem
              onSelect={() => {
                setDialog({ kind: 'invite', channelId: inviteChannel.id });
              }}
            >
              <UserPlus aria-hidden="true" />
              {t('sidebar.menu.invite')}
            </MenuItem>
          ) : null}
          {billing ? (
            <MenuItem
              onSelect={() => {
                setDialog({ kind: 'upgrade' });
              }}
            >
              <Gem aria-hidden="true" />
              {t('sidebar.menu.upgrade')}
            </MenuItem>
          ) : null}
          <MenuSeparator />
          <MuteOptions scope="guild" id={server.id} target="server" />
          <NotificationLevelOptions guildId={server.id} />
          <GuildPrivacyOptions guildId={server.id} />
          {can(server.permissions, Permission.CHANGE_NICKNAME) ? (
            <MenuItem
              onSelect={() => {
                setDialog({ kind: 'nickname' });
              }}
            >
              <UserRoundPen aria-hidden="true" />
              {t('sidebar.menu.nickname')}
            </MenuItem>
          ) : null}
          <MenuItem
            onSelect={() => {
              openServerProfileEditor(server.id);
            }}
          >
            <CircleUserRound aria-hidden="true" />
            {t('sidebar.menu.serverProfile')}
          </MenuItem>
          {managesAnything(server) ? (
            <MenuItem
              onSelect={() => {
                setDialog({ kind: 'settings' });
              }}
            >
              <Settings aria-hidden="true" />
              {t('sidebar.menu.settings')}
            </MenuItem>
          ) : null}
          {can(server.permissions, Permission.VIEW_GUILD_INSIGHTS) ? (
            <MenuItem
              onSelect={() => {
                void navigate({ to: '/servers/$guildId/stats', params: { guildId: server.id } });
              }}
            >
              <ChartColumn aria-hidden="true" />
              {t('sidebar.menu.stats')}
            </MenuItem>
          ) : null}
          {managesChannels ? (
            <>
              <MenuItem
                onSelect={() => {
                  setDialog({ kind: 'create-channel', parentId: null });
                }}
              >
                <Plus aria-hidden="true" />
                {t('sidebar.menu.createChannel')}
              </MenuItem>
              <MenuItem
                onSelect={() => {
                  setDialog({ kind: 'create-category' });
                }}
              >
                <FolderPlus aria-hidden="true" />
                {t('sidebar.menu.createCategory')}
              </MenuItem>
            </>
          ) : null}
          {isOwner ? null : (
            <>
              <MenuSeparator />
              <MenuItem
                danger
                onSelect={() => {
                  setDialog({ kind: 'leave' });
                }}
              >
                <DoorOpen aria-hidden="true" />
                {t('sidebar.menu.logOut')}
              </MenuItem>
              <MenuItem
                danger
                onSelect={() => {
                  startReport({ targetType: 'guild', guildId: server.id, name: server.name });
                }}
              >
                <Flag aria-hidden="true" />
                {t('sidebar.menu.report')}
              </MenuItem>
            </>
          )}
        </MenuContent>
      </Menu>
    </div>
  );

  // Whoever manages channels can drag them; the drag module is only downloaded then, and
  // while it arrives the usual tree is shown.
  const tree = managesChannels ? (
    <Suspense fallback={staticTree}>
      <SortableChannelTree
        entries={entries}
        isCollapsed={(categoryId) => collapsed.has(categoryId)}
        renderRow={row}
        renderHeader={header}
        onReorder={(items) => {
          useGatewayStore.getState().onChannelsReordered(server.id, items);
          reorder.mutate(items);
        }}
      />
    </Suspense>
  ) : (
    staticTree
  );

  return (
    <div className="flex w-full shrink-0 flex-col md:w-sidebar">
      {bannerUrl === null ? (
        <>
          {serverHeader(false)}
          <nav
            aria-label={t('sidebar.channels', { name: server.name })}
            className="min-h-0 flex-1 overflow-y-auto px-2 pb-3"
            onContextMenu={onGapContextMenu}
          >
            {tree}
          </nav>
        </>
      ) : (
        // With a banner, as in Discord: the image goes behind the name and leaves with the
        // channels when scrolling; the name stays on top and, when the image is no longer
        // underneath, the frame's background is put on so the channels don't cross it.
        <div data-scrollable="" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
          <div
            className={cn(
              'sticky top-0 z-10 transition-[background-color,box-shadow] duration-150 ease-out',
              bannerCovered && 'bg-surface-ground shadow-[0_1px_0_var(--border)]',
            )}
          >
            {serverHeader(!bannerCovered)}
          </div>
          <div className="-mt-14 px-2 pt-2">
            <div
              ref={observeBanner}
              data-server-banner=""
              className="relative aspect-video overflow-hidden rounded-card bg-surface-raised"
            >
              <ServerBanner src={bannerUrl} />
            </div>
          </div>
          <nav
            aria-label={t('sidebar.channels', { name: server.name })}
            className="flex-1 px-2 pb-3 pt-1"
            onContextMenu={onGapContextMenu}
          >
            {tree}
          </nav>
        </div>
      )}

      {/* Paused joins, for whoever can resume them (docs/02). */}
      <PausedJoinsStrip server={server} />

      {dialog?.kind === 'invite' ? (
        <InviteDialog server={server} channelId={dialog.channelId} open onOpenChange={close} />
      ) : null}
      {dialog?.kind === 'create-channel' ? (
        <CreateChannelDialog server={server} parentId={dialog.parentId} open onOpenChange={close} />
      ) : null}
      {dialog?.kind === 'create-category' ? (
        <CreateChannelDialog server={server} isCategory open onOpenChange={close} />
      ) : null}
      {dialog?.kind === 'upgrade' ? (
        <UpgradeServerDialog
          server={server}
          open
          onOpenChange={close}
          onReopen={() => {
            setDialog({ kind: 'upgrade' });
          }}
        />
      ) : null}
      {dialog?.kind === 'settings' ? (
        <ServerSettingsDialog
          server={server}
          open
          onOpenChange={close}
          onUpgrade={
            billing
              ? () => {
                  setDialog({ kind: 'upgrade' });
                }
              : undefined
          }
        />
      ) : null}
      {dialog?.kind === 'channel' ? (
        <ChannelSettingsDialog
          server={server}
          channel={channelInSettings ?? dialog.channel}
          open
          onOpenChange={close}
        />
      ) : null}

      {gapMenu ? (
        <MenuAtPoint
          x={gapMenu.x}
          y={gapMenu.y}
          label={t('sidebar.channels', { name: server.name })}
          onClose={() => {
            setGapMenu(null);
          }}
        >
          <MenuItem
            onSelect={() => {
              setDialog({ kind: 'create-channel', parentId: null });
            }}
          >
            <Plus aria-hidden="true" />
            {t('sidebar.menu.createChannel')}
          </MenuItem>
          <MenuItem
            onSelect={() => {
              setDialog({ kind: 'create-category' });
            }}
          >
            <FolderPlus aria-hidden="true" />
            {t('sidebar.menu.createCategory')}
          </MenuItem>
        </MenuAtPoint>
      ) : null}

      {channelMenu ? (
        <MenuAtPoint
          x={channelMenu.x}
          y={channelMenu.y}
          label={tMenus('channel.label', { name: channelMenuLabel(channelMenu.channel) })}
          onClose={() => {
            setChannelMenu(null);
          }}
        >
          <ChannelMenuItems
            server={server}
            channel={channelMenu.channel}
            collapsed={collapsed.has(channelMenu.channel.id)}
            onInvite={(target) => {
              setDialog({ kind: 'invite', channelId: target.id });
            }}
            onEdit={(target) => {
              setDialog({ kind: 'channel', channel: target });
            }}
            onCreateChannel={(category) => {
              setDialog({ kind: 'create-channel', parentId: category.id });
            }}
            onToggleCollapse={(category) => {
              toggle(category.id);
            }}
            onDelete={(target) => {
              setDialog({ kind: 'delete', channel: target });
            }}
            onSetStatus={(target) => {
              setEditingStatus(target.id);
            }}
          />
        </MenuAtPoint>
      ) : null}

      <ConfirmDialog
        open={dialog?.kind === 'delete'}
        onOpenChange={(open) => {
          close(open);
          if (!open) deleteChannel.reset();
        }}
        title={
          dialog?.kind === 'delete'
            ? dialog.channel.type === 'category'
              ? tSettings('channel.confirmCategoryTitle', { name: dialog.channel.name })
              : tSettings('channel.confirmChannelTitle', { name: dialog.channel.name })
            : ''
        }
        action={tSettings('common:actions.delete')}
        pending={deleteChannel.isPending}
        onConfirm={() => {
          if (dialog?.kind !== 'delete') return;
          const target = dialog.channel;
          const wasInside = isActive(target);
          deleteChannel.mutate(target.id, {
            onSuccess: () => {
              setDialog(null);
              // If it was the open one, to the server's entry.
              if (wasInside) {
                void navigate({ to: '/servers/$guildId', params: { guildId: server.id } });
              }
            },
          });
        }}
      >
        <p>
          {dialog?.kind === 'delete' && dialog.channel.type === 'category'
            ? tSettings('channel.confirmCategoryText')
            : tSettings('channel.confirmChannelText')}
        </p>
      </ConfirmDialog>

      {dialog?.kind === 'nickname' && me ? (
        <ChangeNicknameDialog server={server} user={me} onOpenChange={close} />
      ) : null}

      <ConfirmDialog
        open={dialog?.kind === 'leave'}
        onOpenChange={close}
        title={t('sidebar.logOut.title', { name: server.name })}
        action={t('sidebar.menu.logOut')}
        pending={leave.isPending}
        onConfirm={() => {
          leave.mutate(server.id, {
            onSuccess: () => {
              setDialog(null);
              void navigate({ to: '/messages' });
            },
          });
        }}
      >
        <p>{t('sidebar.logOut.text')}</p>
      </ConfirmDialog>
    </div>
  );
}
