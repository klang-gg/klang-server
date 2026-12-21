import {
  selectRelationships,
  useIsConversationPinned,
  useConversationUnread,
  useStatusOf,
  useGatewayStore,
  useGuildMuted,
  useConversationOrder,
  useWhoIsTyping,
} from '@klang/client/gateway-store';
import { sameOrder, holdDmListOrder, type DmListOrder } from '@klang/client/sidebar-order';
import { Avatar, CountBadge, IconButton, onRightClick, cn } from '@klang/ui';
import { Users } from '@klang/ui/icons';
import { Link, useMatchRoute } from '@tanstack/react-router';
import { Pin, X } from 'lucide-react';
import { memo, useId, useState, type AnimationEvent, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';

import { conversationName as nameOf, usePrivateChannel } from '../lib/conversations.js';
import { useInboxInBar } from '../lib/inbox.js';
import { useSellsPlans } from '../lib/instance.js';
import { openSettings, usePlan } from '../lib/subscription.js';

import { UserGameLine } from './activity.js';
import { BotTagFor } from './bot-tag.js';
import { useConversationMenu } from './conversation-menu.js';
import { InboxButton } from './inbox.js';
import { MessageRequestsRow } from './message-requests.js';
import { MuteIndicator } from './mute.js';
import { PlanGem, PlanShine } from './plan-gem.js';
import { QuickSwitcherButton } from './quick-switcher.js';
import { TypingInRow } from './typing.js';

/**
 * What's selected is marked with light and not with the accent. The presence cutout is a mask
 * (0.0.28.1): what shows through it is the row itself, whatever its state.
 */
const ROW =
  'flex h-11 items-center gap-3 rounded-ui px-2 outline-none transition-[background-color,color] duration-150 ease-out ' +
  'focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent-hover';
const ROW_ACTIVE = 'bg-surface-selected text-primary';
const ROW_IDLE =
  'text-secondary hover:bg-surface-raised hover:text-primary ' +
  // With its right-click menu open, lit as on hover.
  'group-data-menu-open/conversation:bg-surface-raised group-data-menu-open/conversation:text-primary';
/**
 * In a conversation, the light belongs to the whole row and not just the link: with the
 * pointer over its X (which goes next to it, not inside) the row stays lit.
 */
const ROW_IDLE_CONVERSATION = `${ROW_IDLE} group-hover/conversation:bg-surface-raised group-hover/conversation:text-primary`;

/** A list section's heading: lowercase, 12 px, weight 500 and dimmed (docs/08). */
const SECTION_LABEL = 'px-2 pb-1.5 pt-5 text-xs font-medium text-muted';

/** The first ten come in staggered; from there on, all at once. */
function staggerDelay(index: number): CSSProperties {
  return { animationDelay: `${String(Math.min(index, 10) * 25)}ms` };
}

/**
 * A conversation in the list.
 *
 * It subscribes to its own things and nothing else —its conversation with the people as they
 * are now, whether it has anything unread, the other person's presence—: a message, a name
 * change or a connection repaints its row, not the list. And the list, when it reorders,
 * doesn't repaint it: the only thing that changes is its place (`memo` doesn't look at
 * `index`, which only matters on entry).
 */
const ConversationEntry = memo(
  function ConversationEntry({
    channelId,
    active,
    index,
    onMenu,
    onLeave,
  }: {
    readonly channelId: string;
    readonly active: boolean;
    /** Its place when the list is first painted: its stagger comes from it. */
    readonly index: number;
    /** The right click: always the same function, so `memo` doesn't look at it. */
    readonly onMenu: (channelId: string, x: number, y: number) => void;
    /** The X: leaving the group or closing the DM, with confirmation. Also always the same. */
    readonly onLeave: (channelId: string) => void;
  }) {
    const channel = usePrivateChannel(channelId);
    const unread = useConversationUnread(channelId);
    // Muted (docs/03, muting), what's unread doesn't call attention: it's dimmed.
    const muted = useGuildMuted(channel?.guildId);
    const pinned = useIsConversationPinned(channel?.guildId);
    const status = useStatusOf(channel?.type === 'dm' ? channel.recipients[0] : undefined);
    // The staggered entry is for the first time it's painted (docs/08), and it's removed when
    // it ends: when reordering, React moves the rows around in the DOM, and a CSS animation
    // starts over when its element moves. Without this, each new message made half the list
    // come in again.
    const [entering, setEntering] = useState(true);
    const [delay] = useState(() => staggerDelay(index));
    if (!channel) return null;

    return (
      <ConversationRow
        channel={channel}
        active={active}
        unread={unread && !muted}
        muted={muted}
        pinned={pinned}
        status={status}
        entering={entering}
        delay={delay}
        onEntered={(event) => {
          if (event.target === event.currentTarget) setEntering(false);
        }}
        onMenu={onMenu}
        onLeave={onLeave}
      />
    );
  },
  (before, after) => before.channelId === after.channelId && before.active === after.active,
);

function ConversationRow({
  channel,
  active,
  unread,
  muted,
  pinned,
  status,
  entering,
  delay,
  onEntered,
  onMenu,
  onLeave,
}: {
  readonly channel: NonNullable<ReturnType<typeof usePrivateChannel>>;
  readonly active: boolean;
  readonly unread: boolean;
  /** Muted: dimmed, without the unread mark and with the crossed-out bell. */
  readonly muted: boolean;
  /** Pinned at the top of the list: the pin, still and dimmed, next to the name. */
  readonly pinned: boolean;
  readonly status: ReturnType<typeof useStatusOf>;
  readonly entering: boolean;
  readonly delay: CSSProperties;
  readonly onEntered: (event: AnimationEvent<HTMLLIElement>) => void;
  readonly onMenu: (channelId: string, x: number, y: number) => void;
  readonly onLeave: (channelId: string) => void;
}) {
  const { t } = useTranslation(['people', 'chat']);
  const other = channel.recipients[0];
  const isGroup = channel.type === 'group';
  // "Is typing" (docs/08), in the place of the unread dot. Not in the open one, which already
  // says it above its composer, nor in a muted one, which shows silent.
  const typing = useWhoIsTyping(channel.channelId).length > 0 && !active && !muted;

  return (
    <li
      className={cn(
        'reveal group/conversation relative',
        entering && 'animate-[rise-in_320ms_var(--ease-out)_both]',
      )}
      style={entering ? delay : undefined}
      onAnimationEnd={onEntered}
      {...onRightClick((x, y) => {
        onMenu(channel.channelId, x, y);
      })}
    >
      <Link
        to="/messages/$channelId"
        params={{ channelId: channel.channelId }}
        aria-current={active ? 'page' : undefined}
        // On the right, the X's slot (and the unread dot's, which goes in the same place):
        // always reserved, so when it appears it doesn't move anything or cut the name.
        className={`${ROW} pr-10 ${active ? ROW_ACTIVE : ROW_IDLE_CONVERSATION}`}
      >
        <Avatar
          name={nameOf(channel)}
          src={isGroup ? channel.iconUrl : other?.avatarUrl}
          accentColor={isGroup ? null : other?.accentColor}
          shape={isGroup ? 'square' : 'round'}
          // Presence only makes sense when there's one person on the other side.
          status={!isGroup && other && other.bot !== true ? status : undefined}
          className={muted && !active ? 'opacity-60' : undefined}
        />

        <span className={cn('min-w-0 flex-1 leading-tight', muted && !active && 'opacity-60')}>
          <span className="flex items-center gap-1.5">
            <span
              className={`min-w-0 truncate text-base ${unread ? 'font-semibold text-primary' : 'font-medium'}`}
            >
              {nameOf(channel)}
            </span>
            {isGroup ? null : <BotTagFor user={other} tooltip={false} />}
            {/* It says how it is, it's not an action: still and dimmed, like the crossed-out
                bell (docs/08, status icons never animate). */}
            {pinned ? (
              <span
                role="img"
                aria-label={t('list.pinnedOne')}
                data-still-icons
                className="flex shrink-0 items-center text-muted"
              >
                <Pin aria-hidden="true" className="size-3.5" />
              </span>
            ) : null}
            <MuteIndicator scope="guild" id={channel.guildId} />
          </span>
          {isGroup ? (
            <span className="block truncate text-xs text-muted">
              {t('list.people', { count: channel.recipients.length + 1 })}
            </span>
          ) : other ? (
            <UserGameLine userId={other.id} />
          ) : null}
        </span>

        {/* A dot, not a number: how many messages are unread doesn't change what you're going
            to do, and the number of mentions —which does— comes with the mentions. */}
        {unread ? (
          <span
            aria-label={t('list.unread')}
            className={cn(
              'absolute right-[18px] top-1/2 size-2 -translate-y-1/2 animate-[pop-in_200ms_var(--ease-out)] rounded-full bg-accent-text',
              // The X takes its place on hover: the name in semibold still says it.
              'transition-opacity duration-150 group-focus-within/conversation:opacity-0 group-hover/conversation:opacity-0',
              // While someone is typing, its place belongs to the dots; the unread is still
              // said by the name in semibold, and to the screen reader, by the label.
              typing && 'opacity-0',
            )}
          />
        ) : null}
        {typing ? (
          // The dots, centred where the unread dot and the X go. Without faces: a DM's row is
          // already that person, and in a group's they don't fit without truncating the name;
          // who it is gets said by the screen reader.
          <span className="absolute right-[13px] top-1/2 -translate-y-1/2 text-secondary transition-opacity duration-150 group-focus-within/conversation:opacity-0 group-hover/conversation:opacity-0">
            <TypingInRow
              channelId={channel.channelId}
              guildId={channel.guildId}
              people={channel.recipients}
            />
          </span>
        ) : null}
      </Link>

      {/* Next to the link and not inside: a button inside a link can't be focused or announced
          properly. It shows on hover or with focus in the row. */}
      <IconButton
        size="xs"
        animation={false}
        label={isGroup ? t('chat:private.leaveGroup') : t('chat:private.closeDm')}
        className="revealable absolute right-2 top-1/2 -translate-y-1/2"
        onClick={() => {
          onLeave(channel.channelId);
        }}
      >
        <X aria-hidden="true" />
      </IconButton>
    </li>
  );
}

/**
 * 264 px column with the conversations (docs/08).
 *
 * Who you are doesn't go here but in `UserPanel`, below this column and the rail at the same
 * time: it's not one more conversation and mustn't read as one.
 */
export function ConversationList() {
  const { t } = useTranslation('people');
  const order = useConversationOrder();
  const relationships = useGatewayStore(selectRelationships);
  const matchRoute = useMatchRoute();
  const open = matchRoute({ to: '/messages/$channelId' });
  // With the pointer over it, the order stays as it was on entering (`holdDmListOrder`):
  // if a row moved up right when you're about to click it, you'd click the one next to it. On
  // leaving, each one to its place. Pinning or unpinning does show right away, and the current
  // one becomes the held one (in render, without an effect: it's adjusting a state to what
  // changed).
  const [held, setHeld] = useState<DmListOrder | null>(null);
  if (held !== null && !sameOrder(held.pinned, order.pinned)) setHeld(order);
  const visible = held ? holdDmListOrder(held, order) : order;
  // The staggered entry is for the first time the list is painted (docs/08): a row that comes
  // in later (the one you pin, which changes section) comes in without waiting its turn.
  const [firstTime, setFirstTime] = useState(true);
  const id = useId();

  const pending = relationships.filter((item) => item.type === 'pending_incoming').length;
  const onFriends = Boolean(matchRoute({ to: '/messages' }));
  const plan = usePlan();
  const billing = useSellsPlans();
  const { open: openMenu, menu, requestLeave } = useConversationMenu();
  const inboxInBar = useInboxInBar();

  return (
    <div className="flex w-full shrink-0 flex-col md:w-sidebar">
      <header className="flex h-14 shrink-0 items-center justify-between gap-2 pl-4 pr-2">
        <p className="text-lg font-semibold tracking-tight">{t('list.title')}</p>
        <span className="flex items-center gap-1">
          {/* The quick switcher, for whoever doesn't know Ctrl+K (and on touch screens). */}
          <QuickSwitcherButton />
          {/* On a phone there's no top bar: the inbox opens from here (docs/07). */}
          {inboxInBar ? null : <InboxButton placement="header" />}
        </span>
      </header>

      <nav
        aria-label={t('list.conversations')}
        className="min-h-0 flex-1 overflow-y-auto px-2 pb-3"
      >
        {/* Between rows, the same room as in every list (docs/08): without it, what's selected
            and what's under the pointer touched and looked like one piece. */}
        <div className="flex flex-col gap-0.5">
          <Link
            to="/messages"
            aria-current={onFriends ? 'page' : undefined}
            className={`${ROW} ${onFriends ? ROW_ACTIVE : ROW_IDLE}`}
          >
            <span className="flex size-8 items-center justify-center">
              <Users aria-hidden="true" className="size-[18px]" />
            </span>
            <span className="flex-1 text-base font-medium">{t('list.friends')}</span>
            {/* Someone is waiting for an answer: a number, so in the counters' red (docs/08). */}
            {pending > 0 ? <CountBadge count={pending} /> : null}
          </Link>

          {/* Message requests (R2): only when there are some, with how many. */}
          <MessageRequestsRow />

          {/* Upgrade, always at hand and without accent. The whole row shines with the gem's
              colors (docs/08, the plan gem): a tint, a light that crosses it and a border
              with a glow going round, all behind the label, which keeps the row's color. Only
              where plans are sold: not in a self-hosted install (docs/14). */}
          {billing ? (
            <button
              type="button"
              onClick={() => {
                openSettings('subscription');
              }}
              className={`${ROW} ${ROW_IDLE} plan-shine w-full text-left`}
            >
              <PlanShine />
              <span className="flex size-8 items-center justify-center">
                <PlanGem className="size-[18px]" />
              </span>
              <span className="flex-1 text-base font-medium">
                {plan === 'free'
                  ? t('list.upgradeToPlus')
                  : plan === 'pro'
                    ? t('list.yourPro')
                    : t('list.yourPlus')}
              </span>
            </button>
          ) : null}
        </div>

        {visible.pinned.length === 0 && visible.rest.length === 0 ? (
          <>
            <h2 className={SECTION_LABEL}>{t('list.directMessages')}</h2>
            <p className="px-2 py-1 text-sm text-muted">{t('list.empty')}</p>
          </>
        ) : (
          // Both sections hold together: going from one to the other doesn't release the order.
          <div
            onPointerEnter={() => {
              setHeld(order);
            }}
            onPointerLeave={() => {
              setHeld(null);
            }}
            onAnimationEnd={() => {
              if (firstTime) setFirstTime(false);
            }}
          >
            {/* What's pinned, in its section and at the top (docs/02, pinned conversations):
                the last one you pinned first. Without pinned ones, there's no section. */}
            {visible.pinned.length > 0 ? (
              <section aria-labelledby={`${id}-pinned`}>
                <h2 id={`${id}-pinned`} className={SECTION_LABEL}>
                  {t('list.pinned')}
                </h2>
                <ul className="flex flex-col gap-0.5">
                  {visible.pinned.map((channelId, index) => (
                    <ConversationEntry
                      key={channelId}
                      channelId={channelId}
                      index={firstTime ? index : 0}
                      active={open ? open.channelId === channelId : false}
                      onMenu={openMenu}
                      onLeave={requestLeave}
                    />
                  ))}
                </ul>
              </section>
            ) : null}
            {visible.rest.length > 0 ? (
              <section aria-labelledby={`${id}-rest`}>
                <h2 id={`${id}-rest`} className={SECTION_LABEL}>
                  {t('list.directMessages')}
                </h2>
                <ul className="flex flex-col gap-0.5">
                  {visible.rest.map((channelId, index) => (
                    <ConversationEntry
                      key={channelId}
                      channelId={channelId}
                      index={firstTime ? visible.pinned.length + index : 0}
                      active={open ? open.channelId === channelId : false}
                      onMenu={openMenu}
                      onLeave={requestLeave}
                    />
                  ))}
                </ul>
              </section>
            ) : null}
          </div>
        )}
      </nav>
      {menu}
    </div>
  );
}
