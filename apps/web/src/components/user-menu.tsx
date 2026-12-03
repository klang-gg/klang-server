/**
 * A person's menu (docs/08, right-click menus): the same one in the member list, on a
 * message's author, in friends, in direct messages and on the people in a group. Click,
 * their profile; right click (or the menu key), this.
 *
 * It is mounted **once per list**, not once per row: `useUserMenu` gives `abrir` for
 * the rows and the menu with its confirmations to render it once. The confirmations live
 * outside the menu because the menu closes on selecting.
 */
import { TIMEOUT_DURATIONS, type PublicUser, type Server } from '@klang/shared';
import {
  Avatar,
  showToast,
  MenuCheckboxItem,
  MenuAtPoint,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
} from '@klang/ui';
import { AtSign, Ban, Clock, Copy, MessageCircle, UserRound, UserRoundPlus } from '@klang/ui/icons';
import { useMutation } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  Crown,
  Flag,
  Gavel,
  IdCard,
  Send,
  Shield,
  UserRoundCheck,
  UserRoundMinus,
  UserRoundPen,
  UserRoundX,
} from 'lucide-react';
import { Fragment, useCallback, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { api } from '../lib/api.js';
import { useRouteCommandPlace } from '../lib/context-commands.js';
import { useOpenDirectMessage, useRemoveRecipient } from '../lib/conversations.js';
import { useFriendshipState } from '../lib/friendship.js';
import { selectUser, useGatewayStore } from '../lib/gateway-store.js';
import type { CommandPlace } from '../lib/interactions.js';
import {
  notifyFailure,
  copyWithNotice,
  copyableId,
  canMention,
  requestMention,
} from '../lib/menu-actions.js';
import { userMenuEntries, serversToInvite } from '../lib/menus.js';
import { startReport } from '../lib/platform-moderation.js';
import {
  entryChannel,
  hex,
  useAssignRole,
  useBan,
  useCreateInvite,
  useKick,
} from '../lib/servers.js';
import { isMemberTimedOutNow, useTimeout } from '../lib/timeout.js';

import { AppsSubmenu } from './apps-menu.js';
import { ChangeNicknameDialog } from './change-nickname-dialog.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { TransferOwnershipDialog } from './transfer-ownership-dialog.js';

/** Where the menu opens, besides the person. */
export interface UserMenuContext {
  /** The server it is seen in (the member list, a channel): roles and moderation. */
  readonly server?: Server | null | undefined;
  /** The group it is seen in: its owner can remove people. */
  readonly group?: { readonly channelId: string; readonly ownerId: string | null } | undefined;
  /**
   * Where its user commands are used (right click › Apps, U8): the conversation it opens from.
   * Without it, the channel of the address, if the person is known to be in that server.
   */
  readonly commands?: CommandPlace | undefined;
}

/**
 * What can be changed about the relationship with someone from their menu. The values
 * are the ones `userMenuEntries` (lib/menus.ts) gives in `amistad`, so they stay as they are.
 */
type RelationshipAction = 'add' | 'accept' | 'cancel' | 'remove' | 'block' | 'unblock';

type Confirmation = {
  readonly kind: 'kick' | 'ban' | 'removeFriend';
  readonly user: PublicUser;
} | null;

interface OpenMenu {
  readonly user: PublicUser;
  /** The name they are seen with here: their nickname in the server, if they have one. */
  readonly name: string;
  readonly x: number;
  readonly y: number;
}

function UserOptions({
  user,
  name,
  server,
  group,
  onViewProfile,
  onMessage,
  onConfirm,
  onBlock,
  onFriendship,
  onRemoveFromGroup,
  onTimeout,
  onInviteToServer,
  onNickname,
  onTransferOwnership,
  before,
  after,
  inProfile = false,
  commands,
}: {
  readonly user: PublicUser;
  readonly name: string;
  readonly server: Server | null;
  readonly group: UserMenuContext['group'];
  readonly onViewProfile: (user: PublicUser) => void;
  readonly onMessage: (user: PublicUser) => void;
  readonly onConfirm: (confirmation: Confirmation) => void;
  readonly onBlock: (user: PublicUser, block: boolean) => void;
  readonly onFriendship: (user: PublicUser, action: 'add' | 'accept' | 'cancel') => void;
  readonly onRemoveFromGroup: (user: PublicUser) => void;
  /** Time them out for `seconds`, or remove the timeout with `null` (docs/04, timeouts). */
  readonly onTimeout: (user: PublicUser, name: string, seconds: number | null) => void;
  /** Send them by DM an invite to one of your servers (its entry channel). */
  readonly onInviteToServer: (user: PublicUser, server: Server, channelId: string) => void;
  /** Change their nickname in this server (docs/02, nicknames), or yours. */
  readonly onNickname: (user: PublicUser) => void;
  /** Hand them the server (docs/02, ownership transfer): it asks for your password. */
  readonly onTransferOwnership: (user: PublicUser, name: string) => void;
  /** What whoever uses this inside another menu adds: at the top, after the name, and at the end. */
  readonly before?: ReactNode;
  readonly after?: ReactNode;
  /**
   * Inside that person's profile (its "⋯"): without "Profile", which is already open, nor
   * "Message", which is the button next to it, nor "Mention", which would type behind it.
   */
  readonly inProfile?: boolean;
  readonly commands: CommandPlace | undefined;
}) {
  const { t } = useTranslation(['menus', 'servers', 'people', 'chat', 'common']);
  // Right click › Apps: the conversation's place, or the address's if they're known to be there.
  const routePlace = useRouteCommandPlace();
  const knownThere = useGatewayStore((state) =>
    routePlace === undefined
      ? false
      : state.servers.some((candidate) => candidate.id === routePlace.guildId)
        ? state.members[routePlace.guildId]?.[user.id] !== undefined
        : true,
  );
  const appsPlace = commands ?? (knownThere ? routePlace : undefined);
  const me = useGatewayStore(selectUser);
  const friendship = useFriendshipState(user.id);
  // Their roles in this server, live: ticking one shows in the checkbox right away.
  const theirRoles = useGatewayStore((state) =>
    server ? (state.members[server.id]?.[user.id]?.roleIds ?? null) : null,
  );
  const assign = useAssignRole(server?.id ?? '');
  // If they are already timed out: then what shows is removing it. Checked when the menu opens.
  const timedOut = useGatewayStore((state) =>
    server ? isMemberTimedOutNow(state.members[server.id]?.[user.id]) : false,
  );
  const f = useFormatter();
  // Two stable reads of the state (not a new array on every render), and the list is
  // worked out here: with hundreds of servers, the submenu scrolls.
  const myServers = useGatewayStore((state) => state.servers);
  const members = useGatewayStore((state) => state.members);
  const invitable = serversToInvite({
    candidates: myServers.map((s) => ({ server: s, channel: entryChannel(s) })),
    userId: user.id,
    myId: me?.id,
    isMember: (id) => members[id]?.[user.id] !== undefined,
  });

  const e = userMenuEntries({
    myId: me?.id,
    userId: user.id,
    friendship,
    canMention: canMention(),
    isAnonymous: user.isAnonymous,
    isBot: user.bot === true,
    ...(server ? { inServer: { server, theirRoles } } : {}),
  });
  const removeFromGroup = group !== undefined && group.ownerId === me?.id && user.id !== me.id;

  const block = (...pieces: ReactNode[]) => pieces.filter((p) => p !== null && p !== false);
  const first = block(
    inProfile ? null : (
      <MenuItem
        key="profile"
        onSelect={() => {
          onViewProfile(user);
        }}
      >
        <UserRound aria-hidden="true" />
        {t('person.profile')}
      </MenuItem>
    ),
    e.mention && !inProfile ? (
      <MenuItem
        key="mention"
        onSelect={() => {
          requestMention({ id: user.id, name });
        }}
      >
        <AtSign aria-hidden="true" />
        {t('person.mention')}
      </MenuItem>
    ) : null,
    e.message && !inProfile ? (
      <MenuItem
        key="message"
        onSelect={() => {
          onMessage(user);
        }}
      >
        <MessageCircle aria-hidden="true" />
        {t('person.message')}
      </MenuItem>
    ) : null,
    invitable.length > 0 ? (
      <MenuSub key="invite">
        <MenuSubTrigger>
          <Send aria-hidden="true" />
          {t('person.invite')}
        </MenuSubTrigger>
        <MenuSubContent className="max-h-80 w-60">
          {invitable.map(({ server: target, channelId }) => (
            <MenuItem
              key={target.id}
              onSelect={() => {
                onInviteToServer(user, target, channelId);
              }}
            >
              <Avatar name={target.name} src={target.iconUrl} shape="square" size="xs" />
              <span className="min-w-0 truncate">{target.name}</span>
            </MenuItem>
          ))}
        </MenuSubContent>
      </MenuSub>
    ) : null,
  );

  const relationship = block(
    e.friendship === 'add' ? (
      <MenuItem
        key="add"
        onSelect={() => {
          onFriendship(user, 'add');
        }}
      >
        <UserRoundPlus aria-hidden="true" />
        {t('person.add')}
      </MenuItem>
    ) : e.friendship === 'accept' ? (
      <MenuItem
        key="accept"
        onSelect={() => {
          onFriendship(user, 'accept');
        }}
      >
        <UserRoundCheck aria-hidden="true" />
        {t('person.accept')}
      </MenuItem>
    ) : e.friendship === 'cancel' ? (
      <MenuItem
        key="cancel"
        onSelect={() => {
          onFriendship(user, 'cancel');
        }}
      >
        <UserRoundX aria-hidden="true" />
        {t('person.cancel')}
      </MenuItem>
    ) : e.friendship === 'remove' ? (
      // The destructive part of friendship: in red and with its confirmation, as in Discord.
      <MenuItem
        key="remove"
        danger
        onSelect={() => {
          onConfirm({ kind: 'removeFriend', user });
        }}
      >
        <UserRoundMinus aria-hidden="true" />
        {t('person.remove')}
      </MenuItem>
    ) : null,
  );

  const roles =
    e.roles.length > 0 && server ? (
      <MenuSub>
        <MenuSubTrigger>
          <Shield aria-hidden="true" />
          {t('person.roles')}
        </MenuSubTrigger>
        <MenuSubContent>
          {e.roles.map((role) => {
            const has = theirRoles?.includes(role.id) ?? false;
            return (
              <MenuCheckboxItem
                key={role.id}
                checked={has}
                onCheckedChange={(checked) => {
                  assign.mutate(
                    { userId: user.id, roleId: role.id, remove: !checked },
                    {
                      onError: (error) => {
                        notifyFailure(error, t('common:notices.roleFailed'));
                      },
                    },
                  );
                }}
              >
                <span
                  aria-hidden="true"
                  className="size-3 shrink-0 rounded-full"
                  style={{ backgroundColor: role.color ? hex(role.color) : 'var(--text-muted)' }}
                />
                <span className="min-w-0 truncate">{role.name}</span>
              </MenuCheckboxItem>
            );
          })}
        </MenuSubContent>
      </MenuSub>
    ) : null;

  // Their things in this server: their nickname (or yours) and their roles, together, as in Discord.
  const inServer = block(
    e.nickname && server ? (
      <MenuItem
        key="nickname"
        onSelect={() => {
          onNickname(user);
        }}
      >
        <UserRoundPen aria-hidden="true" />
        {t('person.changeNickname')}
      </MenuItem>
    ) : null,
    roles === null ? null : <Fragment key="roles">{roles}</Fragment>,
    e.transferOwnership ? (
      <MenuItem
        key="transfer"
        onSelect={() => {
          onTransferOwnership(user, name);
        }}
      >
        <Crown aria-hidden="true" />
        {t('person.transferOwnership')}
      </MenuItem>
    ) : null,
  );

  // What whoever moderates here does: remove them from the group, or time them out, kick
  // them or ban them from the server. It only shows if you can.
  const moderation = block(
    removeFromGroup ? (
      <MenuItem
        key="group"
        danger
        onSelect={() => {
          onRemoveFromGroup(user);
        }}
      >
        <UserRoundMinus aria-hidden="true" />
        {t('chat:private.removeFromGroup', { name })}
      </MenuItem>
    ) : null,
    e.timeout && timedOut ? (
      <MenuItem
        key="untimeout"
        onSelect={() => {
          onTimeout(user, name, null);
        }}
      >
        <Clock aria-hidden="true" />
        {t('servers:timeout.remove')}
      </MenuItem>
    ) : e.timeout ? (
      <MenuSub key="timeout">
        <MenuSubTrigger>
          <Clock aria-hidden="true" />
          {t('servers:timeout.timeout')}
        </MenuSubTrigger>
        <MenuSubContent>
          <MenuLabel>{t('servers:timeout.howLong')}</MenuLabel>
          {TIMEOUT_DURATIONS.map((seconds) => (
            <MenuItem
              key={seconds}
              onSelect={() => {
                onTimeout(user, name, seconds);
              }}
            >
              {f.duration(seconds)}
            </MenuItem>
          ))}
        </MenuSubContent>
      </MenuSub>
    ) : null,
    e.kick ? (
      <MenuItem
        key="kick"
        danger
        onSelect={() => {
          onConfirm({ kind: 'kick', user });
        }}
      >
        <UserRoundX aria-hidden="true" />
        {t('servers:members.kick.title', { name })}
      </MenuItem>
    ) : null,
    e.ban ? (
      <MenuItem
        key="ban"
        danger
        onSelect={() => {
          onConfirm({ kind: 'ban', user });
        }}
      >
        <Gavel aria-hidden="true" />
        {t('servers:members.ban.title', { name })}
      </MenuItem>
    ) : null,
  );

  // What you do if this person bothers you: block them and report them, together.
  const protection = block(
    e.block ? (
      <MenuItem
        key="block"
        onSelect={() => {
          onBlock(user, e.block === 'block');
        }}
      >
        <Ban aria-hidden="true" />
        {e.block === 'block' ? t('people:profile.block') : t('people:profile.unblock')}
      </MenuItem>
    ) : null,
    e.report ? (
      <MenuItem
        key="report"
        danger
        onSelect={() => {
          // A bot is reported as its application (Klang 0.0.28): the staff sees it with its owner.
          startReport(
            user.bot === true
              ? { targetType: 'application', applicationId: user.id, displayName: user.displayName }
              : { targetType: 'user', userId: user.id, displayName: user.displayName },
          );
        }}
      >
        <Flag aria-hidden="true" />
        {t('people:profile.report')}
      </MenuItem>
    ) : null,
  );

  return (
    <>
      <MenuLabel>{name}</MenuLabel>
      {before}
      {first}
      <AppsSubmenu place={appsPlace} type={2} targetId={user.id} />
      {relationship.length > 0 ? <MenuSeparator /> : null}
      {relationship}
      {inServer.length > 0 ? <MenuSeparator /> : null}
      {inServer}
      {moderation.length > 0 ? <MenuSeparator /> : null}
      {moderation}
      {protection.length > 0 ? <MenuSeparator /> : null}
      {protection}
      <MenuSeparator />
      <MenuItem
        onSelect={() => {
          copyWithNotice(user.username, t('common:notices.usernameCopied'));
        }}
      >
        <Copy aria-hidden="true" />
        {t('person.copyUsername')}
      </MenuItem>
      <MenuItem
        onSelect={() => {
          copyWithNotice(copyableId(user.id), t('common:notices.idCopied'));
        }}
      >
        <IdCard aria-hidden="true" />
        {t('person.copyId')}
      </MenuItem>
      {after}
    </>
  );
}

/**
 * A person's options to put inside another menu (`useUserMenu().optionsFor`): a private
 * conversation's, the profile's "⋯", a call's tile. `before` goes right after their name.
 */
export type UserMenuOptions = (
  user: PublicUser,
  name?: string,
  extra?: { before?: ReactNode; after?: ReactNode; inProfile?: boolean },
) => ReactNode;

/**
 * The menu for the people in a list. `abrir(user, x, y, nickname?)` goes on each row's
 * right click (with `onRightClick`); `menu`, once, anywhere.
 */
export function useUserMenu({
  server,
  group,
  commands,
  onViewProfile,
}: UserMenuContext & { readonly onViewProfile: (user: PublicUser) => void }) {
  const { t } = useTranslation(['menus', 'servers', 'common']);
  const navigate = useNavigate();
  const [openMenu, setOpenMenu] = useState<OpenMenu | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation>(null);
  // Whose nickname is being changed (docs/02, nicknames): the dialog lives outside the menu.
  const [nicknameOf, setNicknameOf] = useState<PublicUser | null>(null);
  // To whom the server is being handed (docs/02): the dialog, like the nickname's, lives outside.
  const [transferTo, setTransferTo] = useState<{ user: PublicUser; name: string } | null>(null);

  const openDm = useOpenDirectMessage();
  const kick = useKick(server?.id ?? '');
  const ban = useBan(server?.id ?? '');
  const removeFromGroup = useRemoveRecipient(group?.channelId ?? '');
  // Timeout (docs/04, timeouts): it can be undone from the same menu, so it doesn't ask
  // for confirmation; a toast says what happened.
  const timeout = useTimeout(server?.id ?? '');
  const f = useFormatter();
  // Inviting from the menu: the entry channel's usual link (7 days, no limit, reused if it
  // was just created) and the same DM delivery as the Invite dialog.
  const createInvite = useCreateInvite();
  const inviteToServer = useMutation({
    mutationFn: async ({
      user,
      channelId,
    }: {
      user: PublicUser;
      server: Server;
      channelId: string;
    }) => {
      const { code } = await createInvite.mutateAsync({
        channelId,
        maxUses: 0,
        maxAgeSeconds: 7 * 24 * 3600,
        reuse: true,
      });
      await api.post(`/api/v1/invites/${code}/messages`, { userId: user.id });
    },
    onSuccess: (_, { user, server: target }) => {
      showToast(
        t('common:notices.inviteSent', {
          name: user.displayName,
          server: target.name,
        }),
      );
    },
    onError: (error) => {
      notifyFailure(error, t('common:notices.inviteFailed'));
    },
  });
  // The same calls as the profile and the friends page. The menu closes on selecting, so
  // a toast says what happened (docs/08, toasts): the row doesn't change in view, or it
  // changes on another screen.
  const relationship = useMutation({
    mutationFn: ({ user, action }: { user: PublicUser; action: RelationshipAction }) =>
      action === 'add'
        ? api.post('/api/v1/users/@me/relationships', { username: user.username })
        : action === 'accept'
          ? api.put(`/api/v1/users/@me/relationships/${user.id}`, { type: 'friend' })
          : action === 'block'
            ? api.put(`/api/v1/users/@me/relationships/${user.id}`, { type: 'blocked' })
            : api.delete(`/api/v1/users/@me/relationships/${user.id}`),
    onSuccess: (_, { user, action }) => {
      const name = user.displayName;
      showToast(
        action === 'add'
          ? t('common:notices.requestSent', { name })
          : action === 'accept'
            ? t('common:notices.nowFriends', { name })
            : action === 'cancel'
              ? t('common:notices.requestCanceled')
              : action === 'remove'
                ? t('common:notices.friendRemoved', { name })
                : action === 'block'
                  ? t('common:notices.locked', { name })
                  : t('common:notices.unblocked', { name }),
      );
    },
    onError: (error) => {
      notifyFailure(error, t('common:notices.friendshipFailed'));
    },
  });

  const open = useCallback((user: PublicUser, x: number, y: number, nickname?: string | null) => {
    setOpenMenu({ user, name: nickname ?? user.displayName, x, y });
  }, []);

  const closeConfirmation = (stillOpen: boolean): void => {
    if (!stillOpen) {
      setConfirmation(null);
      kick.reset();
      ban.reset();
    }
  };

  const confirmedName = confirmation?.user.displayName ?? '';

  /**
   * A person's options, to put them in another menu (a private conversation's, which is
   * with someone): with this one's same confirmations.
   */
  const optionsFor: UserMenuOptions = (user, name = user.displayName, extra = {}) => (
    <UserOptions
      user={user}
      name={name}
      server={server ?? null}
      group={group}
      onViewProfile={onViewProfile}
      before={extra.before}
      after={extra.after}
      inProfile={extra.inProfile ?? false}
      commands={commands}
      onMessage={(target) => {
        openDm.mutate(target.id, {
          onSuccess: (channel) => {
            void navigate({
              to: '/messages/$channelId',
              params: { channelId: channel.channelId },
            });
          },
          // If they can't be messaged, their profile says why and what to do.
          onError: () => {
            onViewProfile(target);
          },
        });
      }}
      onConfirm={setConfirmation}
      onBlock={(target, block) => {
        relationship.mutate({ user: target, action: block ? 'block' : 'unblock' });
      }}
      onFriendship={(target, action) => {
        relationship.mutate({ user: target, action });
      }}
      onTimeout={(target, targetName, seconds) => {
        timeout.mutate(
          { userId: target.id, seconds },
          {
            onSuccess: () => {
              showToast(
                seconds === null
                  ? t('servers:timeout.removed', { name: targetName })
                  : t('servers:timeout.done', {
                      name: targetName,
                      duration: f.duration(seconds),
                    }),
              );
            },
            onError: (error) => {
              notifyFailure(error, t('servers:timeout.error'));
            },
          },
        );
      }}
      onInviteToServer={(target, targetServer, channelId) => {
        inviteToServer.mutate({ user: target, server: targetServer, channelId });
      }}
      onNickname={setNicknameOf}
      onTransferOwnership={(target, targetName) => {
        setTransferTo({ user: target, name: targetName });
      }}
      onRemoveFromGroup={(target) => {
        removeFromGroup.mutate(target.id, {
          onError: (error) => {
            notifyFailure(error, t('common:notices.groupFailed'));
          },
        });
      }}
    />
  );

  const menu = (
    <>
      {nicknameOf && server ? (
        <ChangeNicknameDialog
          server={server}
          user={nicknameOf}
          onOpenChange={(stillOpen) => {
            if (!stillOpen) setNicknameOf(null);
          }}
        />
      ) : null}
      {server ? (
        <TransferOwnershipDialog
          server={server}
          target={transferTo}
          open={transferTo !== null}
          onOpenChange={(stillOpen) => {
            if (!stillOpen) setTransferTo(null);
          }}
        />
      ) : null}
      {openMenu ? (
        <MenuAtPoint
          x={openMenu.x}
          y={openMenu.y}
          label={t('person.label', { name: openMenu.name })}
          onClose={() => {
            setOpenMenu(null);
          }}
        >
          {optionsFor(openMenu.user, openMenu.name)}
        </MenuAtPoint>
      ) : null}

      <ConfirmDialog
        open={confirmation?.kind === 'kick'}
        onOpenChange={closeConfirmation}
        title={t('servers:members.kick.title', { name: confirmedName })}
        action={t('servers:members.kick.action')}
        pending={kick.isPending}
        error={kick.isError ? t('servers:members.kick.error') : null}
        onConfirm={() => {
          if (!confirmation) return;
          kick.mutate(confirmation.user.id, {
            onSuccess: () => {
              setConfirmation(null);
            },
          });
        }}
      >
        <p>{t('servers:members.kick.text')}</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={confirmation?.kind === 'ban'}
        onOpenChange={closeConfirmation}
        title={t('servers:members.ban.title', { name: confirmedName })}
        action={t('servers:members.ban.action')}
        pending={ban.isPending}
        error={ban.isError ? t('servers:members.ban.error') : null}
        onConfirm={() => {
          if (!confirmation) return;
          ban.mutate(
            { userId: confirmation.user.id },
            {
              onSuccess: () => {
                setConfirmation(null);
              },
            },
          );
        }}
      >
        <p>{t('servers:members.ban.text')}</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={confirmation?.kind === 'removeFriend'}
        onOpenChange={closeConfirmation}
        title={t('person.removeFriend.title', { name: confirmedName })}
        action={t('person.remove')}
        pending={relationship.isPending}
        onConfirm={() => {
          if (!confirmation) return;
          relationship.mutate(
            { user: confirmation.user, action: 'remove' },
            {
              onSuccess: () => {
                setConfirmation(null);
              },
            },
          );
        }}
      >
        <p>{t('person.removeFriend.text')}</p>
      </ConfirmDialog>
    </>
  );

  return { open, menu, optionsFor };
}
