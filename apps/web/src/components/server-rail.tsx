import {
  selectServers,
  useGatewayStore,
  useServerMentions,
  useUnreadPrivateChannels,
  useServerUnread,
  type UnreadPrivateChannel,
} from '@klang/client/gateway-store';
import type { Server } from '@klang/shared';
import { Avatar, AnimatedImage, CountBadge, Tooltip, onRightClick, cn } from '@klang/ui';
import { MessageCircle, Plus } from '@klang/ui/icons';
import { useQueryClient } from '@tanstack/react-query';
import { Link, useMatchRoute } from '@tanstack/react-router';
import { Compass, Download } from 'lucide-react';
import { Suspense, lazy, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { conversationName, usePrivateChannel } from '../lib/conversations.js';
import { shouldOfferDesktopApp, downloadsUrl } from '../lib/download-app.js';
import { useDiscoveryOn } from '../lib/instance.js';
import { saveRailOrder } from '../lib/rail-order.js';
import { onlineCountOptions, useOnlineCount } from '../lib/servers.js';

import { useConversationMenu } from './conversation-menu.js';
import { CreateServerDialog } from './create-server-dialog.js';
import { useServerMenu } from './server-menu.js';
import type { IconDragHandle } from './sortable-rail.js';

/**
 * The servers with drag and drop, in their own chunk: `@dnd-kit` doesn't go into what is
 * downloaded to paint the app. Until it arrives, the rail is the same one, static.
 */
const SortableServers = lazy(() =>
  import('./sortable-rail.js').then((module) => ({ default: module.SortableServers })),
);

/**
 * A rail button, with its pill.
 *
 * The white pill on the left says where you are —tall if you are inside, short if there
 * is something unread, halfway on hover— and the icon goes from circle to rounded square.
 */
function RailButton({
  active,
  unread = false,
  mentions = 0,
  counts = 'mentions',
  changesShape = true,
  label,
  tooltip,
  noTooltip = false,
  children,
  link,
}: {
  readonly active: boolean;
  readonly unread?: boolean;
  readonly mentions?: number;
  /** What the number says, for the screen reader (an i18n key suffix). */
  readonly counts?: 'mentions' | 'unreadMessages';
  /**
   * Whether it goes from circle to square when entering. Avatars don't: a person is a
   * circle and a group a square, wherever you are.
   */
  readonly changesShape?: boolean;
  readonly label: string;
  /** What shows on hover, if it is more than the name (a server's). */
  readonly tooltip?: ReactNode;
  /** While a server is being dragged, the others' names don't show on hover. */
  readonly noTooltip?: boolean;
  readonly children: (shape: string) => ReactNode;
  readonly link: (className: string, content: ReactNode) => ReactNode;
}) {
  const { t } = useTranslation('people');
  const content = (
    <>
      <span
        aria-hidden="true"
        className={cn(
          'absolute -left-3.5 w-1 rounded-r-full bg-primary transition-[height,opacity] duration-200 ease-out',
          active
            ? 'h-9 opacity-100'
            : unread
              ? 'h-2 opacity-100 group-hover/rail:h-5 group-data-menu-open/rail:h-5'
              : 'h-2 opacity-0 group-hover/rail:h-5 group-hover/rail:opacity-100 group-data-menu-open/rail:h-5 group-data-menu-open/rail:opacity-100',
        )}
      />
      {children(
        cn(
          'transition-[border-radius,background-color,color,transform] duration-200 ease-out group-active/rail:scale-95',
          'group-focus-visible/rail:outline-2 group-focus-visible/rail:outline-offset-2 group-focus-visible/rail:outline-accent-hover',
          changesShape &&
            (active
              ? 'rounded-[14px]'
              : 'rounded-[22px] group-hover/rail:rounded-[14px] group-data-menu-open/rail:rounded-[14px]'),
        ),
      )}
      {mentions > 0 ? (
        <CountBadge
          count={mentions}
          aria-label={t(`rail.${counts}`, { count: mentions })}
          className="absolute -bottom-1 -right-1 px-1 ring-[3px] ring-surface-ground"
        />
      ) : null}
    </>
  );

  return (
    <Tooltip {...(tooltip === undefined ? { label } : { content: tooltip })} hidden={noTooltip}>
      {link('group/rail relative flex items-center justify-center outline-none', content)}
    </Tooltip>
  );
}

/**
 * A server's face in the rail: its icon or, without one, its initials. An animated icon
 * only moves with the pointer or the focus on its link (docs/08, animated media).
 */
function ServerFace({
  server,
  shape,
  active,
}: {
  readonly server: Server;
  readonly shape: string;
  readonly active: boolean;
}) {
  if (server.iconUrl) {
    return (
      <AnimatedImage
        src={server.iconUrl}
        className={cn('size-11 object-cover outline-1 -outline-offset-1 outline-line', shape)}
      />
    );
  }
  const initials = server.name
    .split(/\s+/)
    .map((word) => word.charAt(0))
    .join('')
    .slice(0, 3);
  return (
    <span
      className={cn(
        'flex size-11 items-center justify-center text-sm font-semibold',
        shape,
        active
          ? 'bg-accent text-on-accent'
          : 'bg-surface-raised text-secondary group-hover/rail:bg-accent group-hover/rail:text-on-accent',
      )}
    >
      {initials}
    </span>
  );
}

/**
 * What you hold in your hand when dragging a server: its face, already square (as on
 * hover) and lifted with the shadow of floating things.
 */
function ServerInHand({ server }: { readonly server: Server }) {
  return <ServerFace server={server} active shape="rounded-[14px] shadow-overlay scale-105" />;
}

/** A server's tooltip: its name, and how many are online and how many members. */
function ServerTooltip({ server }: { readonly server: Server }) {
  const { t } = useTranslation('people');
  const { data } = useOnlineCount(server.id);
  // If the number arrives with the tooltip already open, it comes in widening its way; if
  // it was already there (requested on hover, or less than a minute ago), it shows still,
  // with no animation.
  const [alreadyThere] = useState(() => data !== undefined);
  return (
    <span className="flex flex-col gap-1">
      <span className="font-semibold">{server.name}</span>
      <span data-tabular className="flex items-center gap-3 text-xs text-secondary">
        {data ? (
          <span
            className={cn(
              'flex items-center gap-1.5 whitespace-nowrap',
              !alreadyThere && 'animate-[grow-width-in_220ms_var(--ease-out)] overflow-hidden',
            )}
          >
            <span aria-hidden="true" className="size-2 rounded-full bg-online" />
            {t('rail.online', { count: data.onlineCount })}
          </span>
        ) : null}
        <span className="flex items-center gap-1.5 whitespace-nowrap">
          <span aria-hidden="true" className="size-2 rounded-full bg-muted" />
          {t('rail.members', { count: data?.memberCount ?? server.memberCount })}
        </span>
      </span>
    </span>
  );
}

function ServerIcon({
  server,
  handle,
  onMenu,
}: {
  readonly server: Server;
  /** With the sortable rail loaded, where it is grabbed from. */
  readonly handle?: IconDragHandle;
  /** Right click (or the menu key): the server's menu without entering it. */
  readonly onMenu: (server: Server, x: number, y: number) => void;
}) {
  const matchRoute = useMatchRoute();
  const active = Boolean(
    matchRoute({ to: '/servers/$guildId', params: { guildId: server.id }, fuzzy: true }),
  );
  const unread = useServerUnread(server.id);
  const mentions = useServerMentions(server.id);
  const queryClient = useQueryClient();

  return (
    <RailButton
      active={active}
      unread={unread}
      mentions={mentions}
      label={server.name}
      tooltip={<ServerTooltip server={server} />}
      noTooltip={handle?.dragging ?? false}
      link={(className, content) => (
        <Link
          ref={handle?.activator}
          // Fetched on hover: when the tooltip opens, the numbers are already there.
          onPointerEnter={() => {
            queryClient.query(onlineCountOptions(server.id)).catch(() => undefined);
          }}
          to="/servers/$guildId"
          params={{ guildId: server.id }}
          aria-current={active ? 'page' : undefined}
          aria-label={server.name}
          aria-describedby={handle?.describedBy}
          {...onRightClick((x, y) => {
            onMenu(server, x, y);
          }, handle?.onKeyDown)}
          className={className}
        >
          {content}
        </Link>
      )}
    >
      {(shape) => <ServerFace server={server} shape={shape} active={active} />}
    </RailButton>
  );
}

/**
 * An unread private conversation, below the direct messages.
 *
 * It only subscribes to its own conversation: a message in another one doesn't re-render it.
 */
function PrivateChannelInRail({
  channelId,
  messages,
  onMenu,
}: UnreadPrivateChannel & { readonly onMenu: (channelId: string, x: number, y: number) => void }) {
  const channel = usePrivateChannel(channelId);
  if (!channel) return null;

  const isGroup = channel.type === 'group';
  const other = channel.recipients[0];
  const name = conversationName(channel);

  // Only on appearing, and removed when it ends: when another unread one moves in front,
  // React moves this one in the DOM, and a CSS animation restarts when its element moves
  // (it closed and opened again).
  const [entering, setEntering] = useState(true);
  return (
    // It makes room while it grows: the servers below move aside, they don't jump.
    <div
      className={cn(
        'h-[52px] shrink-0 pt-2',
        entering && 'animate-[rail-in_200ms_var(--ease-out)]',
      )}
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget) setEntering(false);
      }}
    >
      <RailButton
        active={false}
        // With a number, the number already says it; without one (a call notice), the pill.
        unread={messages === 0}
        mentions={messages}
        counts="unreadMessages"
        changesShape={false}
        label={name}
        link={(className, content) => (
          <Link
            to="/messages/$channelId"
            params={{ channelId }}
            aria-label={name}
            {...onRightClick((x, y) => {
              onMenu(channelId, x, y);
            })}
            className={className}
          >
            {content}
          </Link>
        )}
      >
        {(shape) => (
          <Avatar
            name={name}
            src={isGroup ? channel.iconUrl : other?.avatarUrl}
            accentColor={isGroup ? null : other?.accentColor}
            shape={isGroup ? 'square' : 'round'}
            size="lg"
            className={cn(shape, 'size-11', isGroup && 'rounded-[14px]')}
          />
        )}
      </RailButton>
    </div>
  );
}

/**
 * The unread private conversations, as in Discord: they appear when a message arrives,
 * the most recent on top, and they go away once read.
 *
 * They also show while in the direct messages: the rail is the same everywhere, and if
 * they hid there the servers would move up and down when switching views. The open
 * conversation doesn't show, because it is being read.
 *
 * In its own component so that the server rail doesn't subscribe to any of this: a
 * private message re-renders this part and nothing else.
 */
function UnreadPrivateChannels() {
  const matchRoute = useMatchRoute();
  const open = matchRoute({ to: '/messages/$channelId' });
  const privateChannels = useUnreadPrivateChannels(open ? open.channelId : null);
  const { open: openMenu, menu } = useConversationMenu();

  return (
    // Each one adds the gap above itself: that way, with none, there is no double gap.
    <div className="-mt-2 flex flex-col items-center">
      {privateChannels.map((privateChannel) => (
        <PrivateChannelInRail
          key={privateChannel.channelId}
          {...privateChannel}
          onMenu={openMenu}
        />
      ))}
      {menu}
    </div>
  );
}

/**
 * Server rail, 72 px (docs/08).
 *
 * At the top the direct messages, a line, the servers and the button to add one.
 * It is part of the frame: same background as the list, with no line between the two.
 */
export function ServerRail() {
  const { t, i18n } = useTranslation('people');
  const matchRoute = useMatchRoute();
  const servers = useGatewayStore(selectServers);
  const [adding, setAdding] = useState(false);
  const inMessages = Boolean(matchRoute({ to: '/messages', fuzzy: true }));
  const inDiscovery = Boolean(matchRoute({ to: '/discover' }));
  const { t: tDiscovery } = useTranslation('discovery');
  // Optional in a self-hosted install (docs/14): without it, no compass.
  const discoveryOn = useDiscoveryOn();
  const { open: openMenu, menu } = useServerMenu();
  // The same that the sortable rail paints, without being grabbable yet: while its chunk
  // arrives, and with a single server. Each one in its box, as there, so it doesn't jump.
  const staticIcons = servers.map((server) => (
    <div key={server.id} className="relative">
      <ServerIcon server={server} onMenu={openMenu} />
    </div>
  ));

  return (
    <nav
      aria-label={t('rail.servers')}
      className="flex w-rail shrink-0 flex-col items-center gap-2 overflow-y-auto py-3 [scrollbar-width:none]"
    >
      <RailButton
        active={inMessages}
        label={t('rail.directMessages')}
        link={(className, content) => (
          <Link
            to="/messages"
            aria-current={inMessages ? 'page' : undefined}
            aria-label={t('rail.directMessages')}
            className={className}
          >
            {content}
          </Link>
        )}
      >
        {(shape) => (
          <span
            className={cn(
              'flex size-11 items-center justify-center',
              shape,
              inMessages
                ? 'bg-accent text-on-accent shadow-highlight'
                : 'bg-surface-raised text-secondary group-hover/rail:bg-accent group-hover/rail:text-on-accent',
            )}
          >
            <MessageCircle aria-hidden="true" className="size-5" strokeWidth={2} />
          </span>
        )}
      </RailButton>

      <UnreadPrivateChannels />

      <span aria-hidden="true" className="h-px w-6 shrink-0 rounded-full bg-line" />

      {servers.length < 2 ? (
        // With only one there is nothing to sort, nor anything to download for it.
        staticIcons
      ) : (
        <Suspense fallback={staticIcons}>
          <SortableServers
            servers={servers}
            renderServer={(server, handle) => (
              <ServerIcon server={server} handle={handle} onMenu={openMenu} />
            )}
            renderDragPreview={(server) => <ServerInHand server={server} />}
            onReorder={saveRailOrder}
          />
        </Suspense>
      )}

      <RailButton
        active={false}
        label={t('rail.addServer')}
        link={(className, content) => (
          <button
            type="button"
            aria-label={t('rail.addServer')}
            onClick={() => {
              setAdding(true);
            }}
            className={className}
          >
            {content}
          </button>
        )}
      >
        {(shape) => (
          <span
            className={cn(
              'flex size-11 items-center justify-center bg-surface-raised text-secondary group-hover/rail:bg-accent group-hover/rail:text-on-accent',
              shape,
            )}
          >
            <Plus aria-hidden="true" className="size-5" />
          </span>
        )}
      </RailButton>

      {/* Discovery, like Discord's compass: right below adding one. */}
      {discoveryOn ? (
        <RailButton
          active={inDiscovery}
          label={tDiscovery('rail')}
          link={(className, content) => (
            <Link
              to="/discover"
              aria-current={inDiscovery ? 'page' : undefined}
              aria-label={tDiscovery('rail')}
              className={className}
            >
              {content}
            </Link>
          )}
        >
          {(shape) => (
            <span
              className={cn(
                'flex size-11 items-center justify-center',
                shape,
                inDiscovery
                  ? 'bg-accent text-on-accent shadow-highlight'
                  : 'bg-surface-raised text-secondary group-hover/rail:bg-accent group-hover/rail:text-on-accent',
              )}
            >
              <Compass aria-hidden="true" className="size-5" />
            </span>
          )}
        </RailButton>
      ) : null}

      {/* Download the app, like Discord: only in a computer's browser (not from the app
          itself nor on a phone). It leads to the landing's downloads page, in the app's
          language. */}
      {shouldOfferDesktopApp() ? (
        <RailButton
          active={false}
          label={t('rail.download')}
          link={(className, content) => (
            <a
              href={downloadsUrl(i18n.resolvedLanguage ?? i18n.language)}
              target="_blank"
              rel="noreferrer"
              aria-label={t('rail.download')}
              className={className}
            >
              {content}
            </a>
          )}
        >
          {(shape) => (
            <span
              className={cn(
                'flex size-11 items-center justify-center bg-surface-raised text-secondary group-hover/rail:bg-accent group-hover/rail:text-on-accent',
                shape,
              )}
            >
              <Download aria-hidden="true" className="size-5" />
            </span>
          )}
        </RailButton>
      ) : null}

      <CreateServerDialog open={adding} onOpenChange={setAdding} />
      {menu}
    </nav>
  );
}
