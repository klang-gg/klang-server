/**
 * The per-server profile on the client (Klang 0.0.28, P3; docs/02, "Perfil y privacidad"): which
 * avatar, banner and bio show where, and the requests to change yours.
 *
 * **Where something of a server shows** (its messages, its member list, its mentions, the profile
 * opened from there, its voice), the person's own in that server; elsewhere, the global one. The
 * client knows it from what it already has: the members it has loaded (`GUILD_MEMBER_ADD`,
 * `UPDATE` and the member pages) and, for yourself, the server's `me`. Messages don't carry it
 * (sending stays as it was, docs/01): an author whose member isn't loaded yet shows the global
 * one, and their own appears as soon as their member arrives.
 *
 * The server decides (only yours, only in servers, animated with a plan); here we ask and paint.
 */
import { useGatewayStore } from '@klang/client/gateway-store';
import type { GuildMember } from '@klang/shared';
import { useMutation } from '@tanstack/react-query';
import { create } from 'zustand';

import { api } from './api.js';
import { uploadServerProfileImage } from './avatar.js';

// Which avatar, banner and bio show where is @klang/client's, shared with the phone (docs/19).
export { serverAvatarOf, serverProfileOf, useServerProfile } from '@klang/client/guild-profile';

/** The answer of every change: my member, straight into the list and into the server's `me`. */
function applyOwnMember(member: GuildMember): void {
  const store = useGatewayStore.getState();
  store.onMemberUpsert(member, false);
  store.onOwnGuildProfile(member.guildId, member);
}

/** Setting, replacing or removing your avatar or banner in a server, and your bio there. */
export function useEditServerProfile(guildId: string) {
  const image = useMutation({
    mutationFn: ({ kind, file }: { kind: 'avatar' | 'banner'; file: File | null }) =>
      file === null
        ? api.delete<GuildMember>(`/api/v1/guilds/${guildId}/members/@me/${kind}`)
        : uploadServerProfileImage(guildId, kind, file),
    onSuccess: applyOwnMember,
  });
  const bio = useMutation({
    mutationFn: (text: string | null) =>
      api.patch<GuildMember>(`/api/v1/guilds/${guildId}/members/@me/profile`, { bio: text }),
    onSuccess: applyOwnMember,
  });
  return { image, bio };
}

/**
 * The editor of your profile in a server: one for the whole app, opened from the server's menu
 * and from your card inside it (`ServerProfileEditor`, in the frame).
 */
export const useServerProfileEditor = create<{ readonly guildId: string | null }>(() => ({
  guildId: null,
}));

export function openServerProfileEditor(guildId: string): void {
  useServerProfileEditor.setState({ guildId });
}

export function closeServerProfileEditor(): void {
  useServerProfileEditor.setState({ guildId: null });
}
