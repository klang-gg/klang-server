/**
 * What a server channel's conversation needs to know about its server: what everyone is
 * called and what colour they are, who can be mentioned, what can be done and a person's
 * menu.
 *
 * Used by the channel page (text or voice) and by the voice channel's chat next to the shared
 * screen (docs/05, text in voice channels): the same conversation in two places,
 * without repeating anything.
 */
import { serverChannelPermissions, serverMentionCandidates } from '@klang/client/conversation';
import {
  liveProfile,
  selectUser,
  useGatewayStore,
  useMembers,
  useServer,
} from '@klang/client/gateway-store';
import type { MentionCandidate } from '@klang/client/suggestions';
import { Permission, type PublicUser } from '@klang/shared';
import { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { channelsToMention } from '../lib/channel-mentions.js';
import { gateway } from '../lib/gateway.js';
import { useOpenProfile } from '../lib/profile-card.js';
import { usePendingServerVerification } from '../lib/raid-protection.js';
import { roleColor, can } from '../lib/servers.js';

import type { MentionContext, ConversationPermissions } from './conversation.js';
import { useLoadMembers } from './server-members.js';
import { useUserMenu } from './user-menu.js';

/**
 * Everything a server channel's conversation needs. With `thread`, for a thread of this channel
 * (docs/04, threads): the same permissions except writing, which comes from
 * `SEND_MESSAGES_IN_THREADS` (and `MANAGE_THREADS` if it's locked), as the API decides it.
 */
export function useChannelContext(
  guildId: string,
  channelId: string,
  thread?: { readonly locked: boolean },
) {
  const { t } = useTranslation('servers');
  const server = useServer(guildId);
  const channel = server?.channels.find((c) => c.id === channelId) ?? null;
  const members = useMembers(guildId);
  useLoadMembers(guildId);
  const [profile, setProfile] = useState<PublicUser | null>(null);

  // Clicking someone opens their card next to what was clicked; from a menu, their full profile.
  const onViewProfile = useOpenProfile(setProfile, guildId);
  // Right click on someone's name or avatar, with their nickname here if they have one.
  // Its user commands (right click › Apps) are used here, in this channel (or thread).
  const commandPlace = useMemo(() => ({ guildId, channelId }), [guildId, channelId]);
  const { open: openUserMenu, menu: userMenu } = useUserMenu({
    server,
    commands: commandPlace,
    onViewProfile,
  });
  const onUserMenu = useCallback(
    (user: PublicUser, x: number, y: number) => {
      openUserMenu(user, x, y, members[user.id]?.nickname);
    },
    [openUserMenu, members],
  );

  const roles = useMemo(() => server?.roles ?? [], [server]);
  const myRoles = useMemo(() => server?.me.roleIds ?? [], [server]);
  const me = useGatewayStore(selectUser);
  const myId = me?.id;
  const myNickname = server?.me.nickname ?? null;
  const myAvatar = server?.me.avatarUrl ?? null;

  const mentions = useMemo<MentionContext>(
    () => ({
      // With the current profile on top of the member's copy, which is from when it loaded;
      // whoever renders it subscribes to that person and asks again if it changes.
      user: (id) => {
        const member = members[id];
        if (!member) return null;
        const user = liveProfile(member.user);
        return {
          name: member.nickname ?? user.displayName,
          color: roleColor(roles, member.roleIds),
          user,
        };
      },
      role: (id) => {
        const role = roles.find((r) => r.id === id);
        return role ? { name: role.name, color: role.color } : null;
      },
      // Each person's nickname in this server (docs/02, nicknames); yours also comes from the
      // server's view, in case the list hasn't loaded you yet.
      nickname: (id) => {
        const member = members[id];
        if (member) return member.nickname;
        return id === myId ? myNickname : null;
      },
      // Each person's own avatar in this server (P3), the same way: their member, or for you the
      // server's view. Someone not loaded yet shows their usual one until their member arrives.
      avatar: (id) => {
        const member = members[id];
        if (member) return member.avatarUrl ?? null;
        return id === myId ? myAvatar : null;
      },
      myRoles,
    }),
    [members, roles, myRoles, myId, myNickname, myAvatar],
  );

  const nameOf = useCallback(
    (userId: string) => {
      const member = members[userId];
      if (!member) return t('channel.someone');
      return member.nickname ?? liveProfile(member.user).displayName;
    },
    [members, t],
  );

  const authorColor = useCallback(
    (userId: string) => {
      const member = members[userId];
      return member ? roleColor(roles, member.roleIds) : null;
    },
    [members, roles],
  );

  const canMentionEveryone = can(channel?.permissions, Permission.MENTION_EVERYONE);

  /**
   * Who can be mentioned: the roles that allow it (all of them if you have permission),
   * @everyone if you have permission, and people. People are searched first among what's
   * already loaded —it shows instantly— and completed by asking the gateway.
   */
  const searchCandidates = useCallback(
    async (query: string): Promise<MentionCandidate[]> => {
      const remote = query === '' ? [] : await gateway.searchMembers(guildId, query);
      return serverMentionCandidates({
        query,
        roles,
        members: [...Object.values(members), ...remote],
        canMentionEveryone,
        everyoneDetail: t('channel.notifiesEveryone'),
        live: liveProfile,
      });
    },
    [roles, members, canMentionEveryone, guildId, t],
  );

  /** The channels that can be mentioned with #: the ones in this server that you see. */
  const searchChannels = useCallback(
    (query: string): MentionCandidate[] =>
      server
        ? channelsToMention(server, query).map((c): MentionCandidate => {
            const category = server.channels.find((p) => p.id === c.parentId)?.name;
            return {
              kind: 'channel',
              id: c.id,
              name: c.name,
              voice: c.type === 'voice',
              ...(category === undefined ? {} : { detail: category }),
            };
          })
        : [],
    [server],
  );

  // The server's verification level (docs/04): it only counts where you could write without
  // it. It takes away writing, attaching and reacting, and says why and when you'll be able to.
  const serverVerification = usePendingServerVerification(server, me);
  const permissions: ConversationPermissions = serverChannelPermissions({
    server,
    channel,
    thread,
    serverVerification,
  });

  return {
    server,
    channel,
    members,
    profile,
    setProfile,
    onViewProfile,
    onUserMenu,
    userMenu,
    mentions,
    nameOf,
    authorColor,
    searchCandidates,
    searchChannels,
    permissions,
  };
}
