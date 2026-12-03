/**
 * Servers: what is requested from the API and the helpers to paint them.
 *
 * What changes the structure of a server isn't applied here by hand: the API tells the
 * gateway, and the gateway sends each one their rebuilt view (`GUILD_CREATE`). The
 * mutations only make the request; what is seen changes when the view arrives, in a few
 * tens of milliseconds, and it's the same for whoever changed it and for everyone else.
 */
import {
  ErrorCode,
  MAX_SERVERS_PER_USER,
  Permission,
  has,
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
import { useGatewayStore } from './gateway-store.js';

// --- Permissions ---

/** Whether some already-resolved permissions (as they come from the server) include a given one. */
export function can(permissions: string | undefined, permission: bigint): boolean {
  return permissions !== undefined && has(BigInt(permissions), permission);
}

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

// --- Channels ---

/** What goes in the first level of the list: a loose channel, or a category with its own. */
export type ChannelTreeEntry =
  | { readonly kind: 'channel'; readonly channel: ServerChannel }
  | {
      readonly kind: 'category';
      readonly category: ServerChannel;
      readonly channels: readonly ServerChannel[];
    };

/**
 * At equal position, the loose channel goes before the category. Until the first reorder,
 * loose channels and categories were each numbered from 0 on their own, and this way the
 * servers from back then still look the same as they did.
 */
const byPosition = (a: ServerChannel, b: ServerChannel): number =>
  a.position - b.position ||
  Number(a.type === 'category') - Number(b.type === 'category') ||
  (BigInt(a.id) < BigInt(b.id) ? -1 : 1);

/**
 * The channels as they are painted.
 *
 * `position` is the order within the parent (docs/02), and at the first level the parent is
 * the server: loose channels and categories share the order, so a loose channel can go at
 * the very top or below the last category. A channel that hangs from a category that isn't
 * visible goes loose.
 */
export function channelTree(server: Server): ChannelTreeEntry[] {
  const categories = new Set(server.channels.filter((c) => c.type === 'category').map((c) => c.id));
  const sorted = [...server.channels].sort(byPosition);
  const isLoose = (c: ServerChannel) => c.parentId === null || !categories.has(c.parentId);

  return sorted
    .filter((c) => c.type === 'category' || isLoose(c))
    .map((c) =>
      c.type === 'category'
        ? {
            kind: 'category',
            category: c,
            channels: sorted.filter(
              (child) => child.type !== 'category' && child.parentId === c.id,
            ),
          }
        : { kind: 'channel', channel: c },
    );
}

export type ChannelBlock =
  | {
      readonly kind: 'loose';
      readonly channels: readonly ServerChannel[];
      /** Whether it goes below a category: it gets space above, so it doesn't look like its own. */
      readonly afterCategory: boolean;
    }
  | Extract<ChannelTreeEntry, { kind: 'category' }>;

/** The entries with consecutive loose channels together in a block: that's how they're painted. */
export function toChannelBlocks(entries: readonly ChannelTreeEntry[]): ChannelBlock[] {
  const blocks: ChannelBlock[] = [];
  for (const entry of entries) {
    if (entry.kind === 'category') {
      blocks.push(entry);
      continue;
    }
    const last = blocks.at(-1);
    if (last?.kind === 'loose') {
      blocks[blocks.length - 1] = { ...last, channels: [...last.channels, entry.channel] };
    } else {
      blocks.push({
        kind: 'loose',
        channels: [entry.channel],
        afterCategory: last !== undefined,
      });
    }
  }
  return blocks;
}

/** The channels (without categories) in the order they're seen. */
export function orderedChannels(server: Server): ServerChannel[] {
  return channelTree(server).flatMap((e) => (e.kind === 'channel' ? [e.channel] : e.channels));
}

/** The first text channel that can be read: where you land in a server. */
export function entryChannel(server: Server): ServerChannel | null {
  const system = server.channels.find((c) => c.id === server.systemChannelId);
  if (system?.type === 'text') return system;
  return orderedChannels(server).find((c) => c.type === 'text') ?? null;
}

// --- Roles ---

/** Someone's highest role with its own color: the one that tints their name. */
export function roleColor(roles: readonly GuildRole[], roleIds: readonly string[]): number | null {
  const theirs = roles.filter((role) => roleIds.includes(role.id) && role.color !== 0);
  if (theirs.length === 0) return null;
  return theirs.reduce((highest, role) => (role.position > highest.position ? role : highest))
    .color;
}

export function hex(color: number): string {
  return `#${color.toString(16).padStart(6, '0')}`;
}

// --- Mutations ---

export function useCreateServer() {
  return useMutation({
    // The template's channels are created in the language the dialog shows them in.
    mutationFn: (server: { name: string; template: ServerTemplate }) =>
      api.post<Server>('/api/v1/guilds', { ...server, locale: activeLanguage() }),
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
    onSuccess: (server) => {
      const state = useGatewayStore.getState();
      if (!state.servers.some((s) => s.id === server.id)) state.onGuildCreate(server);
    },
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
    if (error instanceof ApiRequestError) {
      if (error.code === ErrorCode.RATE_LIMITED) {
        const { retryAfterSeconds } = (error.details ?? {}) as { retryAfterSeconds?: number };
        // How long is left, said as one would say it: "in 3 hours", "in 20 minutes".
        const seconds = retryAfterSeconds ?? 24 * 3600;
        return seconds >= 3600
          ? t('errors.create.dailyLimitHours', { count: Math.ceil(seconds / 3600) })
          : t('errors.create.dailyLimitMinutes', {
              count: Math.max(1, Math.ceil(seconds / 60)),
            });
      }
      if (error.code === ErrorCode.PLAN_LIMIT_REACHED) {
        return t('errors.create.tooManyServers', { max: MAX_SERVERS_PER_USER });
      }
      if (error.status === 0) return error.message;
    }
    return t('errors.create.other');
  };

  /** The same when joining with an invite. */
  const joinError = (error: unknown): string => {
    if (error instanceof ApiRequestError) {
      if (error.code === ErrorCode.PLAN_LIMIT_REACHED) {
        return t('errors.connect.tooManyServers', { max: MAX_SERVERS_PER_USER });
      }
      if (error.code === ErrorCode.MISSING_ACCESS) return t('errors.connect.banned');
      if (error.code === ErrorCode.RATE_LIMITED) return t('errors.connect.tooManyAttempts');
      // The pause and the account age (docs/02): the error's text already says when.
      if (error.code === ErrorCode.JOINS_PAUSED || error.code === ErrorCode.ACCOUNT_TOO_NEW) {
        return error.message;
      }
      if (error.status === 0) return error.message;
    }
    return t('join.invalid');
  };

  return { whyCreateFailed: createError, whyJoinFailed: joinError };
}

export function useJoinServer() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (code: string) => api.post<Server>(`/api/v1/invites/${code}`),
    onSuccess: (_server, code) => {
      // The cards of that invite count one more (and the person who just joined).
      void queryClient.invalidateQueries({ queryKey: ['invites', code] });
    },
  });
}

export function useLeaveServer() {
  return useMutation({
    mutationFn: (guildId: string) => api.delete(`/api/v1/guilds/${guildId}/members/@me`),
  });
}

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
    mutationFn: (userId: string) => api.delete(`/api/v1/guilds/${guildId}/members/${userId}`),
  });
}

export function useBan(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, reason }: { userId: string; reason?: string }) =>
      api.put(`/api/v1/guilds/${guildId}/bans/${userId}`, reason ? { reason } : {}),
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
 * The link that shows when Invite opens, per channel and settings: opening the dialog again
 * (or React's double mount in development) doesn't create another invite, which would spend
 * the server's quota (10 every 10 min) on identical links. Valid for a day: the default ones
 * last seven, so the reused one is never about to expire.
 */
const RECENT_LINKS = new Map<
  string,
  { readonly invite: Promise<Invite>; readonly since: number }
>();
const REUSE_MS = 24 * 3600 * 1000;

export function useCreateInvite() {
  return useMutation({
    mutationFn: ({
      channelId,
      maxUses,
      maxAgeSeconds,
      reuse = false,
    }: {
      channelId: string;
      maxUses: number;
      maxAgeSeconds: number;
      /** When the dialog opens, yes; when asking for one with other settings, no: a new one is wanted. */
      reuse?: boolean;
    }) => {
      const key = [channelId, maxUses, maxAgeSeconds].join(':');
      const recent = RECENT_LINKS.get(key);
      if (reuse && recent && Date.now() - recent.since < REUSE_MS) {
        return recent.invite;
      }
      const invite = api.post<Invite>(`/api/v1/channels/${channelId}/invites`, {
        maxUses,
        maxAgeSeconds,
      });
      RECENT_LINKS.set(key, { invite, since: Date.now() });
      // If it fails, it isn't kept: next time it's tried again.
      invite.catch(() => {
        if (RECENT_LINKS.get(key)?.invite === invite) RECENT_LINKS.delete(key);
      });
      return invite;
    },
  });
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
