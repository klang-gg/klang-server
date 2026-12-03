/**
 * Nicknames on the client (docs/02, nicknames): the request and who is shown with which name.
 *
 * The server decides (the permission, the hierarchy, AutoMod); here we ask and paint.
 * The member it returns goes straight into the list (without waiting for the
 * `GUILD_MEMBER_UPDATE`, which arrives right after with the same thing and repaints nothing new).
 */
import type { GuildMember } from '@klang/shared';
import { useMutation } from '@tanstack/react-query';

import { api } from './api.js';
import { useGatewayStore } from './gateway-store.js';

/** Change someone's nickname in a server (yours, with your id), or remove it with `null`. */
export function useChangeNickname(guildId: string) {
  return useMutation({
    mutationFn: ({ userId, nick }: { userId: string; nick: string | null }) => {
      const store = useGatewayStore.getState();
      const who = userId === store.user?.id ? '@me' : userId;
      return api.patch<GuildMember>(`/api/v1/guilds/${guildId}/members/${who}`, { nick });
    },
    onSuccess: (member) => {
      const store = useGatewayStore.getState();
      store.onMemberUpsert(member, false);
      if (member.user.id === store.user?.id) store.onOwnNickname(member.guildId, member.nickname);
    },
  });
}

/**
 * Someone's nickname in a server, if known: from their loaded member and, if it's yours,
 * from the view of the server (which carries it even if the list hasn't loaded you yet).
 */
export function useNickname(guildId: string | null | undefined, userId: string): string | null {
  return useGatewayStore((state) => {
    if (!guildId) return null;
    const member = state.members[guildId]?.[userId];
    if (member) return member.nickname;
    if (userId !== state.user?.id) return null;
    return state.servers.find((server) => server.id === guildId)?.me.nickname ?? null;
  });
}
