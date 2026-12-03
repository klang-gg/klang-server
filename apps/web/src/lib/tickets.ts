/**
 * Tickets on the client (docs/02, tickets).
 *
 * - **In Server settings** the list of panels is requested when the section opens and kept up
 *   to date with what each change returns, like the role panels. The channel's message finds
 *   out by itself (`MESSAGE_CREATE`, `MESSAGE_UPDATE`, `MESSAGE_DELETE`).
 * - **In the conversation** the panel arrives with its message (`Message.ticketPanel`). Opening
 *   a ticket answers with the new channel, and whoever opens it is taken there; the channel
 *   arrives with the rebuilt server view (`GUILD_CREATE`), a moment later.
 * - **In the ticket's channel** the welcome (`Message.ticket`) says what state it's in and who
 *   the staff are; each action shows when the welcome comes back with its `MESSAGE_UPDATE` and
 *   the new line with its `MESSAGE_CREATE`, so the mutations don't touch anything by hand.
 * - **In the channel list** each ticket shows with its state and who handles it
 *   (`channelTickets` in the store), from the view and from `CHANNEL_TICKET_UPDATE`.
 */
import {
  Permission,
  ticketButtons,
  computePermissions,
  isTicketTeamMember,
  isTimedOut,
  has,
  whoSeesChannel,
  type OpenTicket,
  type GuildContext,
  type GuildMember,
  type MemberContext,
  type CreateTicketPanel,
  type UpdateTicketPanel,
  type StoredTicketPanel,
  type OpenTicketResponse,
  type Server,
  type MessageTicket,
} from '@klang/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { api } from './api.js';

function panelsKey(guildId: string): readonly unknown[] {
  return ['guilds', guildId, 'ticket-panels'];
}

export function useTicketPanels(guildId: string, enabled: boolean) {
  return useQuery({
    queryKey: panelsKey(guildId),
    queryFn: () => api.get<StoredTicketPanel[]>(`/api/v1/guilds/${guildId}/ticket-panels`),
    enabled,
  });
}

/** Puts or changes a panel in the cached list: newest to oldest (they go by id). */
function withPanel(list: readonly StoredTicketPanel[] | undefined, panel: StoredTicketPanel) {
  const withoutIt = (list ?? []).filter((p) => p.messageId !== panel.messageId);
  return [...withoutIt, panel].sort((a, b) => (BigInt(a.messageId) > BigInt(b.messageId) ? -1 : 1));
}

export function useSaveTicketPanel(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (
      change:
        | { readonly messageId: null; readonly panel: CreateTicketPanel }
        | { readonly messageId: string; readonly panel: UpdateTicketPanel },
    ) =>
      change.messageId === null
        ? api.post<StoredTicketPanel>(`/api/v1/guilds/${guildId}/ticket-panels`, change.panel)
        : api.patch<StoredTicketPanel>(
            `/api/v1/guilds/${guildId}/ticket-panels/${change.messageId}`,
            change.panel,
          ),
    onSuccess: (panel) => {
      queryClient.setQueryData<StoredTicketPanel[]>(panelsKey(guildId), (list) =>
        withPanel(list, panel),
      );
    },
  });
}

export function useDeleteTicketPanel(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (messageId: string) =>
      api.delete(`/api/v1/guilds/${guildId}/ticket-panels/${messageId}`),
    onSuccess: (_nothing, messageId) => {
      queryClient.setQueryData<StoredTicketPanel[]>(panelsKey(guildId), (list) =>
        (list ?? []).filter((p) => p.messageId !== messageId),
      );
    },
  });
}

/** Open a ticket from that message's panel: it answers with the new channel. */
export function useOpenTicket(channelId: string, messageId: string) {
  return useMutation({
    mutationFn: (input: OpenTicket) =>
      api.post<OpenTicketResponse>(
        `/api/v1/channels/${channelId}/ticket-panels/${messageId}/open`,
        input,
      ),
  });
}

export type TicketAction = 'claim' | 'close' | 'reopen' | 'delete';

/** Claim, close, reopen or delete a channel's ticket. */
export function useTicketAction(channelId: string) {
  return useMutation({
    mutationFn: (action: TicketAction) =>
      action === 'delete'
        ? api.delete(`/api/v1/channels/${channelId}/ticket`)
        : api.post(`/api/v1/channels/${channelId}/ticket/${action}`),
  });
}

/** Hand a channel's ticket over to another staff member. */
export function useTransferTicket(channelId: string) {
  return useMutation({
    mutationFn: (userId: string) =>
      api.post(`/api/v1/channels/${channelId}/ticket/transfer`, { userId }),
  });
}

/**
 * Who a ticket can be handed to, among the members the client has: what the API checks
 * (`transferRefusalReason`) with what is known here. Staff (a support role, or
 * `MANAGE_CHANNELS` through their roles: the owner and `ADMINISTRATOR` too), who see the
 * channel (`whoSeesChannel`, exact with the view overwrites) and aren't timed out; neither
 * whoever already handles it nor you. A channel overwrite that gave someone `MANAGE_CHANNELS`
 * can't be seen from here: it's enough for painting, and the API checks again when handing it.
 */
export function transferCandidates(input: {
  readonly server: Pick<Server, 'ownerId' | 'roles' | 'channels'>;
  readonly channelId: string;
  readonly supportRoleIds: readonly string[];
  readonly members: readonly GuildMember[];
  readonly claimedBy: string | null;
  readonly myId: string | undefined;
  readonly now: number;
}): GuildMember[] {
  const { server } = input;
  const everyone = server.roles.find((role) => role.isEveryone);
  if (!everyone) return [];
  const guild: GuildContext = {
    type: 'server',
    ownerId: server.ownerId,
    everyoneRole: { id: everyone.id, permissions: BigInt(everyone.permissions), position: 0 },
  };
  const roles = new Map(
    server.roles
      .filter((role) => !role.isEveryone)
      .map((role) => [
        role.id,
        { id: role.id, permissions: BigInt(role.permissions), position: role.position },
      ]),
  );
  const seesChannel = whoSeesChannel(server, input.channelId);

  return input.members.filter((guildMember) => {
    const id = guildMember.user.id;
    if (id === input.myId || id === input.claimedBy) return false;
    if (!seesChannel(id, guildMember.roleIds)) return false;
    const member: MemberContext = {
      userId: id,
      roles: guildMember.roleIds.flatMap((roleId) => {
        const role = roles.get(roleId);
        return role ? [role] : [];
      }),
      timedOutUntil:
        guildMember.communicationDisabledUntil == null
          ? null
          : new Date(guildMember.communicationDisabledUntil).getTime(),
    };
    const permissions = computePermissions({ member, guild, now: input.now });
    if (isTimedOut(member, input.now) && !has(permissions, Permission.ADMINISTRATOR)) {
      return false;
    }
    return isTicketTeamMember({
      channelPermissions: permissions,
      ownRoles: guildMember.roleIds,
      supportRoles: input.supportRoleIds,
    });
  });
}

/** Add someone to a channel's ticket, or remove them. */
export function useTicketMember(channelId: string) {
  return useMutation({
    mutationFn: ({ userId, remove }: { readonly userId: string; readonly remove: boolean }) =>
      remove
        ? api.delete(`/api/v1/channels/${channelId}/ticket/members/${userId}`)
        : api.put(`/api/v1/channels/${channelId}/ticket/members/${userId}`),
  });
}

/**
 * What the viewer can do with a ticket, with what the client knows: their permissions in
 * the channel, their roles and the staff ones the welcome brings. It's what the API decides
 * (`canActOnTicket`), for painting; it checks again on each action.
 */
export function myTicketActions(input: {
  readonly ticket: MessageTicket;
  readonly server: Pick<Server, 'permissions' | 'me'> | undefined;
  readonly channelPermissions: string | undefined;
  readonly myId: string | undefined;
  readonly now: number;
}): {
  readonly isStaff: boolean;
  readonly buttons: ('claim' | 'close' | 'reopen' | 'delete')[];
} {
  const { ticket, server, myId } = input;
  const permissions =
    input.channelPermissions === undefined ? 0n : BigInt(input.channelPermissions);
  const isStaff = isTicketTeamMember({
    channelPermissions: permissions,
    ownRoles: server?.me.roleIds ?? [],
    supportRoles: ticket.supportRoleIds,
  });
  const until = server?.me.communicationDisabledUntil;
  const timedOut =
    until != null &&
    new Date(until).getTime() > input.now &&
    !has(BigInt(server?.permissions ?? '0'), Permission.ADMINISTRATOR);
  return {
    isStaff: isStaff && !timedOut,
    buttons: ticketButtons({
      status: ticket.status,
      isTeam: isStaff,
      isOpener: myId !== undefined && ticket.openedBy === myId,
      handledByMe: myId !== undefined && ticket.claimedBy === myId,
      timedOut,
    }),
  };
}
