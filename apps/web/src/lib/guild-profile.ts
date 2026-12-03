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
import {
  withGuildProfile,
  type GuildMember,
  type GuildProfileFields,
  type PublicUser,
  type Server,
} from '@klang/shared';
import { useMutation } from '@tanstack/react-query';
import { create } from 'zustand';

import { api } from './api.js';
import { uploadServerProfileImage } from './avatar.js';
import { useGatewayStore } from './gateway-store.js';

/** What of the store the resolver reads: the loaded members, the servers' `me` and who I am. */
interface Known {
  readonly members: Readonly<Record<string, Readonly<Record<string, GuildMember>>>>;
  readonly servers: readonly Pick<Server, 'id' | 'me'>[];
  readonly user: Pick<PublicUser, 'id'> | null;
}

/**
 * Someone's own profile in a server, from what's loaded: their member, or, if it's you and the
 * list hasn't loaded you yet, the server's `me`. `null` outside a server or if nothing is known
 * (then the global one shows).
 */
export function serverProfileOf(
  state: Known,
  guildId: string | null | undefined,
  userId: string,
): GuildProfileFields | null {
  if (!guildId) return null;
  const member = state.members[guildId]?.[userId];
  if (member) return member;
  if (userId !== state.user?.id) return null;
  return state.servers.find((server) => server.id === guildId)?.me ?? null;
}

/** Someone's avatar in a server, or null if they show the global one there. */
export function serverAvatarOf(
  state: Known,
  guildId: string | null | undefined,
  userId: string,
): string | null {
  return serverProfileOf(state, guildId, userId)?.avatarUrl ?? null;
}

/**
 * The person as they show in this server: their own avatar, banner and bio there on top of their
 * profile, each piece on its own. Outside a server (`guildId` null), the same object. Subscribed
 * to the three strings, not to the member: a role change doesn't repaint whoever uses this.
 */
export function useServerProfile<T extends PublicUser>(
  guildId: string | null | undefined,
  user: T,
): T;
export function useServerProfile<T extends PublicUser>(
  guildId: string | null | undefined,
  user: T | null | undefined,
): T | null;
export function useServerProfile<T extends PublicUser>(
  guildId: string | null | undefined,
  user: T | null | undefined,
): T | null {
  const userId = user?.id ?? '';
  const avatarUrl = useGatewayStore(
    (state) => serverProfileOf(state, guildId, userId)?.avatarUrl ?? null,
  );
  const bannerUrl = useGatewayStore(
    (state) => serverProfileOf(state, guildId, userId)?.bannerUrl ?? null,
  );
  const bio = useGatewayStore((state) => serverProfileOf(state, guildId, userId)?.bio ?? null);
  if (user === null || user === undefined) return null;
  return withGuildProfile(user, { avatarUrl, bannerUrl, bio });
}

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
