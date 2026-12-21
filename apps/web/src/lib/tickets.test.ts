import { withChannelTickets, useGatewayStore } from '@klang/client/gateway-store';
import {
  DEFAULT_EVERYONE_PERMISSIONS,
  Permission,
  type GuildMember,
  type Server,
  type ServerChannel,
  type ChannelTicket,
} from '@klang/shared';
import { beforeEach, describe, expect, it } from 'vitest';

import { transferCandidates } from './tickets.js';

/**
 * Tickets on the client: what the channel list paints (each channel's ticket, which only
 * changes its row) and who is offered to take over a ticket.
 */
const SERVER = '100';
const EVERYONE = '100';
const SUPPORT = '200';
const MODS = '300';
const ADMIN = '400';
const CHANNEL = '10';

const ticket = (partial: Partial<ChannelTicket> = {}): ChannelTicket => ({
  number: 1,
  status: 'open',
  claimedBy: null,
  openedBy: '9',
  ...partial,
});

function channel(id: string, extra: Partial<ServerChannel> = {}): ServerChannel {
  return {
    id,
    guildId: SERVER,
    type: 'text',
    name: `channel-${id}`,
    topic: null,
    position: 0,
    parentId: null,
    lastMessageId: null,
    userLimit: null,
    permissions: '0',
    ...extra,
  };
}

const server = (channels: ServerChannel[]): Server =>
  ({ id: SERVER, channels }) as unknown as Server;

describe('each channel ticket in the store', () => {
  beforeEach(() => {
    useGatewayStore.setState({ servers: [], channelTickets: {} });
  });

  it('the view brings the tickets; what does not change keeps its object', () => {
    const { onGuildCreate } = useGatewayStore.getState();
    onGuildCreate(server([channel('1'), channel('2', { ticket: ticket() })]));
    const first = useGatewayStore.getState().channelTickets;
    expect(Object.keys(first)).toEqual(['2']);

    // The same view again (a GUILD_CREATE for something else): the same record, nothing to
    // repaint.
    onGuildCreate(server([channel('1'), channel('2', { ticket: ticket() })]));
    expect(useGatewayStore.getState().channelTickets).toBe(first);
  });

  it('a channel that stops being visible, or being a ticket, goes; the one of another server, not', () => {
    useGatewayStore.setState({ channelTickets: { '99': ticket({ number: 99 }) } });
    const { onGuildCreate, onGuildDelete } = useGatewayStore.getState();
    onGuildCreate(server([channel('2', { ticket: ticket() }), channel('3', { ticket: ticket() })]));
    onGuildCreate(server([channel('2', { ticket: ticket() })]));
    expect(Object.keys(useGatewayStore.getState().channelTickets).sort()).toEqual(['2', '99']);

    onGuildDelete(SERVER);
    expect(Object.keys(useGatewayStore.getState().channelTickets)).toEqual(['99']);
  });

  it('CHANNEL_TICKET_UPDATE changes only that ticket, and the same again changes nothing', () => {
    const { onGuildCreate, onChannelTicket } = useGatewayStore.getState();
    onGuildCreate(server([channel('2', { ticket: ticket() }), channel('3', { ticket: ticket() })]));
    const before = useGatewayStore.getState().channelTickets;

    onChannelTicket('2', ticket({ claimedBy: '7' }));
    const after = useGatewayStore.getState().channelTickets;
    expect(after['2']?.claimedBy).toBe('7');
    // The other channel's one is the same object: its row isn't repainted.
    expect(after['3']).toBe(before['3']);
    // The servers aren't touched: the whole list isn't repainted.
    expect(useGatewayStore.getState().servers[0]?.channels).toBeDefined();

    onChannelTicket('2', ticket({ claimedBy: '7' }));
    expect(useGatewayStore.getState().channelTickets).toBe(after);
  });

  it('without previous servers, conTicketsDe starts from zero', () => {
    expect(withChannelTickets({}, [server([channel('5', { ticket: ticket() })])])).toEqual({
      '5': ticket(),
    });
  });
});

describe('who a ticket can be handed to', () => {
  const role = (id: string, permissions: bigint, extra: Record<string, unknown> = {}) => ({
    id,
    guildId: SERVER,
    name: id,
    color: 0,
    permissions: permissions.toString(),
    position: Number(id) / 100,
    hoist: false,
    mentionable: false,
    isEveryone: false,
    ...extra,
  });
  // The ticket's channel: `@everyone` doesn't see it; the support role does (as when opened).
  const guild = {
    ownerId: '1',
    roles: [
      role(EVERYONE, DEFAULT_EVERYONE_PERMISSIONS, { isEveryone: true, position: 0 }),
      role(SUPPORT, 0n),
      role(MODS, Permission.MANAGE_CHANNELS),
      role(ADMIN, Permission.ADMINISTRATOR),
    ],
    channels: [channel(CHANNEL, { viewOverwrites: { allow: [SUPPORT, '9'], deny: [EVERYONE] } })],
  } as unknown as Server;

  const member = (id: string, roleIds: string[], timedOutUntil?: number): GuildMember =>
    ({
      guildId: SERVER,
      user: { id, username: `u${id}`, displayName: `U${id}` },
      roleIds,
      nickname: null,
      joinedAt: new Date(0).toISOString(),
      communicationDisabledUntil:
        timedOutUntil === undefined ? null : new Date(timedOutUntil).toISOString(),
    }) as unknown as GuildMember;

  const now = Date.now();
  const candidates = (members: GuildMember[], claimedBy: string | null = null, myId = '2') =>
    transferCandidates({
      server: guild,
      channelId: CHANNEL,
      supportRoleIds: [SUPPORT],
      members,
      claimedBy,
      myId,
      now,
    }).map((m) => m.user.id);

  it('the staff who see it: the support role, the owner and an administrator', () => {
    expect(
      candidates([
        member('1', []),
        member('3', [SUPPORT]),
        member('4', [ADMIN]),
        member('9', []),
        member('5', []),
      ]),
    ).toEqual(['1', '3', '4']);
  });

  it('without whoever already handles it, without you and without timed-out people', () => {
    expect(
      candidates(
        [
          member('2', [SUPPORT]),
          member('3', [SUPPORT]),
          member('6', [SUPPORT]),
          member('7', [SUPPORT], now + 60_000),
          // Someone who was timed out but no longer is, yes.
          member('8', [SUPPORT], now - 60_000),
        ],
        '6',
      ),
    ).toEqual(['3', '8']);
  });

  it('MANAGE_CHANNELS without seeing the channel is not enough (the server would say they are not staff)', () => {
    expect(candidates([member('5', [MODS])])).toEqual([]);
  });
});
