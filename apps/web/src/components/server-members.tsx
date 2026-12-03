import { whoSeesChannel, type GuildMember, type Server } from '@klang/shared';
import { IconButton, onRightClick, cn } from '@klang/ui';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Crown, MoreHorizontal } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { formatterFor, useFormatter } from '../i18n/format.js';
import { shownPresence } from '../lib/bots.js';
import {
  useMembersCursor,
  useGatewayStore,
  useMembers,
  usePresence,
} from '../lib/gateway-store.js';
import { gateway } from '../lib/gateway.js';
import type { OpenProfile } from '../lib/profile-card.js';
import { roleColor, hex } from '../lib/servers.js';

import { UserGameLine } from './activity.js';
import { BotTagFor } from './bot-tag.js';
import { LiveAvatar, LiveName } from './live-profile.js';
import { TimedOutBadge } from './moderation-notices.js';
import { useUserMenu } from './user-menu.js';

/**
 * Requests the first page of a server's members, once.
 *
 * Used by the panel and also by the channel view: without members loaded, mentions have no
 * name and authors don't have their role's color.
 */
export function useLoadMembers(guildId: string): void {
  const cursor = useMembersCursor(guildId);
  const status = useGatewayStore((state) => state.status);

  useEffect(() => {
    if (cursor === undefined && status === 'ready') gateway.requestMembers({ guildId });
  }, [guildId, cursor, status]);
}

type Row =
  | {
      readonly kind: 'group';
      readonly key: string;
      readonly title: string;
      readonly count: number;
    }
  | {
      readonly kind: 'member';
      readonly key: string;
      readonly member: GuildMember;
      readonly dimmed: boolean;
    };

const GROUP_HEIGHT = 36;
const MEMBER_HEIGHT = 44;
/**
 * The space between rows, the same as in every list (docs/08). It goes in the virtualizer
 * and not in CSS: the rows are positioned by hand, and this way their positions and the
 * total height already account for it.
 */
const ROW_GAP = 2;

/** How much is left below the view to request the next page. */
const FETCH_MARGIN = 400;

/**
 * Someone offline, dimmed: the avatar and the icons at half, back to full on hover. Not the
 * name: at half opacity it measured 3.4:1 on the light panel, under the 4.5:1 floor
 * (docs/08). The name goes to `text-muted`, which passes in both themes (tokens.test.ts).
 */
export const DIMMED = 'opacity-50 transition-opacity duration-150 group-hover/user:opacity-100';
export const DIMMED_NAME =
  'text-muted transition-colors duration-150 group-hover/user:text-primary';

/**
 * A server channel's member list: whoever sees it, as in Discord.
 *
 * Virtualized and loaded on demand: it arrives in pages with
 * `REQUEST_MEMBERS` and requests the next one when getting close to the end. It's grouped as
 * in any community app: first the hoisted roles, then the rest of the online ones and at the
 * end the offline ones, dimmed.
 *
 * Only those with `VIEW_CHANNEL` in the channel show up (`whoSeesChannel`, with the
 * category's inheritance); the groups and their numbers only count those people. In a
 * private channel the filtered list may not fill the panel even if there are pages left:
 * then they're requested on their own, one after another, until it's full or they run out.
 */
export function ServerMembers({
  server,
  channelId,
  onViewProfile,
}: {
  readonly server: Server;
  readonly channelId: string;
  readonly onViewProfile: OpenProfile;
}) {
  const { t } = useTranslation('servers');
  // Only the language: `useFormatter`'s object is new on every render and would rebuild the list.
  const { language } = useFormatter();
  const members = useMembers(server.id);
  const cursor = useMembersCursor(server.id);
  const presenceOf = usePresence();
  const scrollRef = useRef<HTMLDivElement>(null);
  const requestedRef = useRef<string | null>(null);

  // Click, their profile; right click, what can be done with that person (menu-de-persona).
  const { open: openMenu, menu } = useUserMenu({ server, onViewProfile });

  useLoadMembers(server.id);

  // Who sees this channel: prepared when the channel or the server view changes (roles,
  // overwrites; it arrives whole with each `GUILD_CREATE`), not with each message or presence.
  const seesChannel = useMemo(() => whoSeesChannel(server, channelId), [server, channelId]);
  // And which of the loaded ones it leaves out: when someone joins or leaves, or their roles
  // change (`GUILD_MEMBER_*`), it's rebuilt here and nowhere else.
  const visible = useMemo(
    () => Object.values(members).filter((member) => seesChannel(member.user.id, member.roleIds)),
    [members, seesChannel],
  );

  const rows = useMemo<Row[]>(() => {
    const hoisted = server.roles
      .filter((role) => role.hoist && !role.isEveryone)
      .sort((a, b) => b.position - a.position);

    const groups = new Map<string, GuildMember[]>();
    const online: GuildMember[] = [];
    const offline: GuildMember[] = [];

    for (const member of visible) {
      // A bot has no presence of its own yet (docs/08, "The BOT tag"): it goes with the
      // connected ones, never dimmed among the offline.
      const status = member.user.bot === true ? 'online' : presenceOf(member.user);
      if (status === 'offline' || status === 'invisible') {
        offline.push(member);
        continue;
      }
      const role = hoisted.find((r) => member.roleIds.includes(r.id));
      if (role) groups.set(role.id, [...(groups.get(role.id) ?? []), member]);
      else online.push(member);
    }

    const name = (m: GuildMember) => m.nickname ?? m.user.displayName;
    const { compare } = formatterFor(language);
    const byName = (a: GuildMember, b: GuildMember) => compare(name(a), name(b));

    const result: Row[] = [];
    const block = (key: string, title: string, list: GuildMember[], dimmed: boolean) => {
      if (list.length === 0) return;
      result.push({ kind: 'group', key: `g:${key}`, title, count: list.length });
      for (const member of list.sort(byName)) {
        result.push({ kind: 'member', key: `m:${member.user.id}`, member, dimmed });
      }
    };

    for (const role of hoisted) block(role.id, role.name, groups.get(role.id) ?? [], false);
    block('online', t('members.online'), online, false);
    block('offline', t('members.offline'), offline, true);
    return result;
  }, [visible, server.roles, presenceOf, language, t]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (index) => (rows[index]?.kind === 'group' ? GROUP_HEIGHT : MEMBER_HEIGHT),
    gap: ROW_GAP,
    overscan: 10,
    getItemKey: (index) => rows[index]?.key ?? index,
  });

  /** When getting close to the end, the next page. Only once per cursor. */
  const fetchIfNeeded = useCallback((): void => {
    const element = scrollRef.current;
    if (!element || typeof cursor !== 'string' || requestedRef.current === cursor) return;
    if (element.scrollHeight - element.scrollTop - element.clientHeight < FETCH_MARGIN) {
      requestedRef.current = cursor;
      gateway.requestMembers({ guildId: server.id, after: cursor });
    }
  }, [cursor, server.id]);

  // The same without waiting for scroll: if what's there doesn't fill the panel (a private
  // channel of a big server, where almost nobody on the page sees it), the next one right
  // away. Each page that arrives brings its cursor and checks again; it stops when it's full
  // or nothing is left. It's an effect and not a computation: what it does is request from
  // the network, not derive state. The list's height comes from the number of rows (each
  // kind has its own): that's enough.
  useEffect(() => {
    fetchIfNeeded();
  }, [fetchIfNeeded, rows.length]);

  return (
    <aside
      aria-label={t('members.panel')}
      className="flex w-members shrink-0 flex-col border-l border-line bg-surface-base max-lg:absolute max-lg:bottom-0 max-lg:right-0 max-lg:top-14 max-lg:z-20 max-lg:animate-[fade-in_160ms_var(--ease-out)] max-lg:shadow-overlay"
    >
      <div ref={scrollRef} onScroll={fetchIfNeeded} className="min-h-0 flex-1 overflow-y-auto p-3">
        {rows.length === 0 ? (
          <p className="px-2 py-1 text-sm text-muted">{t('members.loading')}</p>
        ) : (
          <ul style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualizer.getVirtualItems().map((item) => {
              const row = rows[item.index];
              if (!row) return null;

              const style = {
                position: 'absolute' as const,
                top: 0,
                left: 0,
                width: '100%',
                height: item.size,
                transform: `translateY(${String(item.start)}px)`,
              };

              if (row.kind === 'group') {
                return (
                  <li key={item.key} style={style} className="flex items-end px-2 pb-1.5">
                    <h2 className="truncate text-xs font-medium text-muted">
                      {row.title}{' '}
                      <span data-tabular>— {formatterFor(language).number(row.count)}</span>
                    </h2>
                  </li>
                );
              }

              const { member, dimmed } = row;
              const color = roleColor(server.roles, member.roleIds);
              const isOwner = server.ownerId === member.user.id;
              const openHere = (x: number, y: number): void => {
                openMenu(member.user, x, y, member.nickname);
              };

              return (
                <li
                  key={item.key}
                  style={style}
                  {...onRightClick(openHere)}
                  data-animates-images
                  className="reveal group/user flex items-center gap-1 rounded-ui pr-1 transition-colors duration-150 ease-out hover:bg-surface-raised data-menu-open:bg-surface-raised"
                >
                  <button
                    type="button"
                    onClick={(event) => {
                      onViewProfile(member.user, event.currentTarget);
                    }}
                    className="flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-ui px-2 text-left outline-none focus-visible:outline-2 focus-visible:outline-accent-hover"
                  >
                    {/* Their face, their name and their current game: each piece subscribes
                        to this person, and a change of theirs doesn't repaint the list. */}
                    <span className={cn('shrink-0', dimmed && DIMMED)}>
                      <LiveAvatar
                        user={member.user}
                        serverAvatar={member.avatarUrl}
                        status={shownPresence(member.user, presenceOf)}
                      />
                    </span>
                    <span className="min-w-0 flex-1 leading-tight">
                      <span className="flex min-w-0 items-center gap-1">
                        <span
                          className={cn(
                            'min-w-0 truncate text-base font-medium',
                            dimmed && (color === null ? DIMMED_NAME : DIMMED),
                          )}
                          style={color === null ? undefined : { color: hex(color) }}
                        >
                          <LiveName user={member.user} nickname={member.nickname} />
                        </span>
                        <BotTagFor user={member.user} />
                        {isOwner ? (
                          <Crown
                            aria-label={t('members.owner')}
                            className={cn('size-3.5 shrink-0 text-warning', dimmed && DIMMED)}
                          />
                        ) : null}
                        <TimedOutBadge until={member.communicationDisabledUntil} />
                      </span>
                      <UserGameLine userId={member.user.id} />
                    </span>
                  </button>

                  {/* With a mouse there are no dots, as in Discord: right click opens the
                      menu. On a touch screen there's no right click, so they stay. */}
                  <IconButton
                    label={t('members.options', { name: member.user.displayName })}
                    tooltip={false}
                    size="xs"
                    className="pointer-fine:hidden"
                    onClick={(event) => {
                      const box = event.currentTarget.getBoundingClientRect();
                      openHere(box.left, box.bottom);
                    }}
                  >
                    <MoreHorizontal aria-hidden="true" />
                  </IconButton>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {menu}
    </aside>
  );
}
