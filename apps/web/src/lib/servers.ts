/**
 * Servers: what is requested from the API and the helpers to paint them.
 *
 * What changes the structure of a server isn't applied here by hand: the API tells the
 * gateway, and the gateway sends each one their rebuilt view (`GUILD_CREATE`). The
 * mutations only make the request; what is seen changes when the view arrives, in a few
 * tens of milliseconds, and it's the same for whoever changed it and for everyone else.
 */
import {
  addServerIfMissing,
  createServer,
  createServerFailure,
  joinServerFailure,
} from '@klang/client/add-server';
import { useGatewayStore } from '@klang/client/gateway-store';
import { createInvite } from '@klang/client/invites';
import { banMember, kickMember } from '@klang/client/moderation';
import { can } from '@klang/client/servers';
import {
  Permission,
  type MinAccountAge,
  type JoinPauseDuration,
  type SendInviteInput,
  type GuildRole,
  type Invite,
  type Message,
  type VerificationLevel,
  type ServerTemplate,
  type PresenceCount,
  type PublicUser,
  type Server,
  type ServerChannel,
  type ServerMeta,
  type TransferOwnership,
  type ImportPreview,
  type InvitePreview,
} from '@klang/shared';
import {
  queryOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';

import { activeLanguage } from '../i18n/index.js';

import { ApiRequestError, api } from './api.js';

// --- Permissions, channels and roles ---

// The view's pure helpers live in @klang/client, shared with the phone (docs/19).
export {
  can,
  channelTree,
  entryChannel,
  hex,
  orderedChannels,
  roleColor,
  toChannelBlocks,
  type ChannelBlock,
  type ChannelTreeEntry,
} from '@klang/client/servers';

/**
 * Whether there's anything to show in the server settings. Without any of these
 * permissions, the menu entry doesn't even appear: a menu with options that can't be used
 * is noise.
 */
export function managesAnything(server: Server): boolean {
  return [
    Permission.MANAGE_GUILD,
    Permission.MANAGE_ROLES,
    Permission.MANAGE_CHANNELS,
    Permission.KICK_MEMBERS,
    Permission.BAN_MEMBERS,
    Permission.VIEW_AUDIT_LOG,
  ].some((permission) => can(server.permissions, permission));
}

// --- Mutations ---

export function useCreateServer() {
  return useMutation({
    // The template's channels are created in the language the dialog shows them in.
    mutationFn: (server: { name: string; template: ServerTemplate }) =>
      createServer({ ...server, locale: activeLanguage() }),
  });
}

/**
 * Import from Discord (docs/00): the preview of a template, by its code. It's a mutation and
 * not a query because it's requested when "See what comes over" is pressed, not while typing:
 * each preview can be a request to Discord.
 */
export function useDiscordTemplatePreview() {
  return useMutation({
    mutationFn: (code: string) =>
      api.get<ImportPreview>(`/api/v1/discord-templates/${encodeURIComponent(code)}`),
  });
}

/**
 * Create the server with what the template has. It arrives through the gateway like any
 * other, but the response is the same view (`serverSchema`) and it's set right away if it
 * hasn't arrived yet: with hundreds of channels, its `GUILD_CREATE` can take a bit longer
 * than the response, and entering a server the client doesn't have yet would send you back to
 * the messages.
 */
export function useDiscordImport() {
  return useMutation({
    mutationFn: ({ code, name }: { code: string; name: string }) =>
      api.post<Server>(`/api/v1/discord-templates/${encodeURIComponent(code)}/guilds`, {
        name,
      }),
    onSuccess: addServerIfMissing,
  });
}

/**
 * Why a server couldn't be created or joined, said in a way that tells you what to do: the
 * two caps are different and are fixed differently (docs/01 and docs/06). It's a hook so
 * that the texts come from the component's `t` (namespace `servers`, `errors.*`) and
 * change with the language.
 */
export function useServerErrorMessages(): {
  readonly whyCreateFailed: (error: unknown) => string;
  readonly whyJoinFailed: (error: unknown) => string;
} {
  const { t } = useTranslation('servers');

  const createError = (error: unknown): string => {
    const failure = createServerFailure(error);
    switch (failure.kind) {
      case 'dailyLimitHours':
        return t('errors.create.dailyLimitHours', { count: failure.count });
      case 'dailyLimitMinutes':
        return t('errors.create.dailyLimitMinutes', { count: failure.count });
      case 'tooManyServers':
        return t('errors.create.tooManyServers', { max: failure.max });
      case 'asSaid':
        return failure.message;
      case 'other':
        return t('errors.create.other');
    }
  };

  /** The same when joining with an invite. */
  const joinError = (error: unknown): string => {
    const failure = joinServerFailure(error);
    switch (failure.kind) {
      case 'tooManyServers':
        return t('errors.connect.tooManyServers', { max: failure.max });
      case 'banned':
        return t('errors.connect.banned');
      case 'tooManyAttempts':
        return t('errors.connect.tooManyAttempts');
      case 'asSaid':
        return failure.message;
      case 'invalid':
        return t('join.invalid');
    }
  };

  return { whyCreateFailed: createError, whyJoinFailed: joinError };
}

// Joining with an invite is @klang/client's, shared with the phone (docs/19).
export { useJoinServer } from '@klang/client/add-server';

// Leaving a server is @klang/client's, shared with the phone (docs/19).
export { useLeaveServer } from '@klang/client/leave-server';

export function useDeleteServer() {
  return useMutation({
    mutationFn: (guildId: string) => api.delete(`/api/v1/guilds/${guildId}`),
  });
}

/**
 * Transferring the ownership (docs/02, ownership transfer), with your password (and the
 * 2FA code). What comes back is the server with its new owner: it's painted without waiting for
 * `GUILD_UPDATE` (the view with your new permissions arrives after, rebuilt by the gateway).
 */
export function useTransferOwnership(guildId: string) {
  return useMutation({
    mutationFn: (input: TransferOwnership) =>
      api.put<ServerMeta>(`/api/v1/guilds/${guildId}/owner`, input),
    onSuccess: (meta) => {
      useGatewayStore.getState().onGuildUpdate(meta);
    },
  });
}

export function useUpdateServer(guildId: string) {
  return useMutation({
    mutationFn: (changes: {
      name?: string;
      systemChannelId?: string | null;
      welcomeMessages?: boolean;
      // The server's security (docs/02, raid protection).
      verificationLevel?: VerificationLevel;
      minAccountAgeSeconds?: MinAccountAge;
      raidAlerts?: boolean;
    }) => api.patch<ServerMeta>(`/api/v1/guilds/${guildId}`, changes),
    // What comes back is already the new server: it's painted without waiting for `GUILD_UPDATE`.
    onSuccess: (meta) => {
      useGatewayStore.getState().onGuildUpdate(meta);
    },
  });
}

/**
 * Pause joins (1 h, 6 h, 24 h or, with `null`, until they're resumed) or resume them
 * (docs/02, raid protection). With `MANAGE_GUILD`; what comes back is already the
 * server.
 */
export function useJoinsPause(guildId: string) {
  return useMutation({
    mutationFn: (pause: { readonly durationSeconds: JoinPauseDuration | null } | 'resume') =>
      pause === 'resume'
        ? api.delete<ServerMeta>(`/api/v1/guilds/${guildId}/join-pause`)
        : api.put<ServerMeta>(`/api/v1/guilds/${guildId}/join-pause`, pause),
    onSuccess: (meta) => {
      useGatewayStore.getState().onGuildUpdate(meta);
    },
  });
}

export function useCreateChannel(guildId: string) {
  return useMutation({
    mutationFn: (channel: {
      type: 'text' | 'voice' | 'category';
      name: string;
      parentId?: string | null;
    }) => api.post<ServerChannel | null>(`/api/v1/guilds/${guildId}/channels`, channel),
  });
}

export function useUpdateChannel(channelId: string) {
  return useMutation({
    mutationFn: (changes: {
      name?: string;
      topic?: string | null;
      parentId?: string | null;
      /** Slowmode, in seconds (docs/02). */
      rateLimitPerUser?: number;
    }) => api.patch(`/api/v1/channels/${channelId}`, changes),
  });
}

export function useDeleteChannel() {
  return useMutation({
    mutationFn: (channelId: string) => api.delete(`/api/v1/channels/${channelId}`),
  });
}

export function useReorderChannels(guildId: string) {
  return useMutation({
    mutationFn: (items: { id: string; position: number; parentId?: string | null }[]) =>
      api.patch(`/api/v1/guilds/${guildId}/channels`, { items }),
  });
}

export interface RoleChanges {
  name?: string;
  color?: number;
  permissions?: string;
  hoist?: boolean;
  mentionable?: boolean;
}

export function useCreateRole(guildId: string) {
  return useMutation({
    mutationFn: (role: RoleChanges & { name: string }) =>
      api.post<GuildRole>(`/api/v1/guilds/${guildId}/roles`, role),
  });
}

export function useUpdateRole(guildId: string) {
  return useMutation({
    mutationFn: ({ roleId, ...changes }: RoleChanges & { roleId: string }) =>
      api.patch<GuildRole>(`/api/v1/guilds/${guildId}/roles/${roleId}`, changes),
  });
}

export function useDeleteRole(guildId: string) {
  return useMutation({
    mutationFn: (roleId: string) => api.delete(`/api/v1/guilds/${guildId}/roles/${roleId}`),
  });
}

export function useReorderRoles(guildId: string) {
  return useMutation({
    mutationFn: (items: { id: string; position: number }[]) =>
      api.patch(`/api/v1/guilds/${guildId}/roles`, { items }),
  });
}

export function useAssignRole(guildId: string) {
  return useMutation({
    mutationFn: ({
      userId,
      roleId,
      remove,
    }: {
      userId: string;
      roleId: string;
      remove: boolean;
    }) =>
      remove
        ? api.delete(`/api/v1/guilds/${guildId}/members/${userId}/roles/${roleId}`)
        : api.put(`/api/v1/guilds/${guildId}/members/${userId}/roles/${roleId}`),
  });
}

export function useKick(guildId: string) {
  return useMutation({
    mutationFn: (userId: string) => kickMember(guildId, userId),
  });
}

export function useBan(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, reason }: { userId: string; reason?: string }) =>
      banMember(guildId, userId, reason),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['servers', guildId, 'bans'] });
    },
  });
}

// --- Overwrites ---

export interface Overwrite {
  readonly targetId: string;
  readonly targetType: 'role' | 'member';
  readonly allow: string;
  readonly deny: string;
}

/**
 * Online and members of a server, for the rail's tooltip: requested when hovering its icon
 * (there's no polling) and valid for a minute, the same as the server's cache.
 */
export const onlineCountOptions = (guildId: string) =>
  queryOptions({
    queryKey: ['servers', guildId, 'online'],
    queryFn: () => api.get<PresenceCount>(`/api/v1/guilds/${guildId}/presence-count`),
    staleTime: 60_000,
  });

export function useOnlineCount(guildId: string) {
  return useQuery(onlineCountOptions(guildId));
}

export function useOverwrites(channelId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['channel-permissions', channelId],
    queryFn: () => api.get<Overwrite[]>(`/api/v1/channels/${channelId}/permissions`),
    enabled,
  });
}

export function useSetOverwrite(channelId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (overwrite: Overwrite) =>
      api.put(`/api/v1/channels/${channelId}/permissions/${overwrite.targetId}`, {
        targetType: overwrite.targetType,
        allow: overwrite.allow,
        deny: overwrite.deny,
      }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['channel-permissions', channelId] });
    },
  });
}

export function useDeleteOverwrite(channelId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (targetId: string) =>
      api.delete(`/api/v1/channels/${channelId}/permissions/${targetId}`),
    // Its row goes at once; if the API refuses, the refetch brings it back.
    onMutate: (targetId: string) => {
      queryClient.setQueryData<Overwrite[]>(['channel-permissions', channelId], (before) =>
        before?.filter((overwrite) => overwrite.targetId !== targetId),
      );
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['channel-permissions', channelId] });
    },
  });
}

// --- Invites ---

export type { InvitePreview };

/**
 * Where an invite leads. The key is the code: ten cards of the same invite in a channel are
 * a single request, and coming back to the channel doesn't repeat it for a minute (what the
 * count of who's online lasts in the API).
 *
 * Without a session (the invite page for someone who doesn't have an account yet) it goes
 * through the public route, which is the same view with its per-IP limit. The key tells them
 * apart: when you sign in it's requested again with the session, instead of keeping the
 * previous one.
 */
export function useInvitePreview(
  code: string,
  {
    withSession = true,
    enabled = true,
  }: { readonly withSession?: boolean; readonly enabled?: boolean } = {},
) {
  return useQuery({
    queryKey: ['invites', code, withSession],
    queryFn: () =>
      api.get<InvitePreview>(
        withSession ? `/api/v1/invites/${code}` : `/api/v1/public/invites/${code}`,
      ),
    enabled,
    staleTime: 60_000,
    gcTime: 10 * 60_000,
    // A 404 is an answer (expired or revoked), not a failure to retry.
    retry: (attempts, error) =>
      attempts < 2 &&
      !(error instanceof ApiRequestError && error.status >= 400 && error.status < 500),
  });
}

/** Send the dialog's invite by DM, to a friend or to a group. */
export function useSendInvite(code: string | undefined) {
  return useMutation({
    mutationFn: (target: SendInviteInput) =>
      api.post<{ channelId: string; message: Message }>(
        `/api/v1/invites/${code ?? ''}/messages`,
        target,
      ),
  });
}

/**
 * Creates an invite, or reuses the one asked for with the same settings less than a day ago
 * (`reuse`): @klang/client's `createInvite`, shared with the phone (docs/19).
 */
export function useCreateInvite() {
  return useMutation({ mutationFn: createInvite });
}

export function useInvites(guildId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['servers', guildId, 'invites'],
    queryFn: () => api.get<Invite[]>(`/api/v1/guilds/${guildId}/invites`),
    enabled,
  });
}

export function useRevokeInvite(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (code: string) => api.delete(`/api/v1/invites/${code}`),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['servers', guildId, 'invites'] });
    },
  });
}

// --- Moderation ---

export interface Ban {
  readonly user: PublicUser;
  readonly reason: string | null;
  readonly createdAt: string;
}

export function useBans(guildId: string, enabled: boolean) {
  return useQuery({
    queryKey: ['servers', guildId, 'bans'],
    queryFn: () => api.get<Ban[]>(`/api/v1/guilds/${guildId}/bans`),
    enabled,
  });
}

export function useUnban(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (userId: string) => api.delete(`/api/v1/guilds/${guildId}/bans/${userId}`),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['servers', guildId, 'bans'] });
    },
  });
}

export interface AuditLogEntry {
  readonly id: string;
  readonly actor: PublicUser | null;
  readonly action: string;
  readonly targetId: string | null;
  readonly changes: unknown;
  readonly createdAt: string;
}

const AUDIT_LOG_PAGE = 50;

/** The log, from newest backwards, in pages with a cursor. */
export function useAuditLog(guildId: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: ['servers', guildId, 'audit-log'],
    queryFn: ({ pageParam }) =>
      api.get<AuditLogEntry[]>(
        `/api/v1/guilds/${guildId}/audit-logs?limit=${String(AUDIT_LOG_PAGE)}${
          pageParam === null ? '' : `&before=${pageParam}`
        }`,
      ),
    initialPageParam: null as string | null,
    getNextPageParam: (last) =>
      last.length < AUDIT_LOG_PAGE ? undefined : (last.at(-1)?.id ?? undefined),
    enabled,
  });
}
