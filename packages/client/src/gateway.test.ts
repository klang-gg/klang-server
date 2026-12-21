import { CloseCode, HEARTBEAT_INTERVAL } from '@klang/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { backoffDelay, type GatewayEffects } from './gateway.js';

/**
 * The backoff is what separates a polite reconnection from knocking the gateway down right
 * when it has just come up, so it's worth keeping it pinned.
 */
describe('backoffDelay', () => {
  it('grows exponentially and stays at 60 s', () => {
    // Without jitter (random = 1) to be able to read the progression.
    const delays = [0, 1, 2, 3, 4, 5, 6, 7, 10].map((attempt) => backoffDelay(attempt, 1));
    expect(delays).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000]);
  });

  it('never reconnects immediately', () => {
    for (let attempt = 0; attempt < 12; attempt++) {
      expect(backoffDelay(attempt, 0), String(attempt)).toBeGreaterThanOrEqual(500);
    }
  });

  it('the jitter spreads the retries over the upper half of the interval', () => {
    // If all the clients waited the same, they would come back at once and knock it down.
    expect(backoffDelay(3, 0)).toBe(4000);
    expect(backoffDelay(3, 1)).toBe(8000);
    expect(backoffDelay(3, 0.5)).toBe(6000);
  });
});

/**
 * The modules, fresh for each test (the store is a module singleton), with the test platform
 * set (testing.ts): its sockets are `TestSocket`s.
 */
async function fresh() {
  vi.resetModules();
  const testing = await import('./testing.js');
  const handles = testing.useTestPlatform();
  const gatewayModule = await import('./gateway.js');
  const { useGatewayStore } = await import('./gateway-store.js');
  return { ...handles, ...gatewayModule, useGatewayStore, TestSocket: testing.TestSocket };
}

/**
 * Opening asks the API for a ticket, and that takes time. If in that gap it's closed and
 * opened again (StrictMode in development; signing out and in with another account in
 * production), only one socket can remain: with two, every event would arrive twice.
 */
describe('GatewayClient.connect', () => {
  it('closing and opening again while the ticket arrives leaves a single socket', async () => {
    const { GatewayClient, TestSocket } = await fresh();
    const tickets: ((ticket: { token: string }) => void)[] = [];
    const requestTicket = () =>
      new Promise<{ token: string }>((resolve) => {
        tickets.push(resolve);
      });

    const client = new GatewayClient({}, { requestTicket });
    client.connect();
    client.disconnect();
    client.connect();
    await vi.waitFor(() => {
      expect(tickets).toHaveLength(2);
    });

    // The second opening's ticket arrives before the first one's, or the other way round: it doesn't matter.
    tickets[1]?.({ token: 'b' });
    tickets[0]?.({ token: 'a' });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(TestSocket.all).toHaveLength(1);
    client.disconnect();
  });
});

const INTERVAL = 41_250;

/**
 * What happened when opening the laptop: heartbeats that stayed alive from previous
 * connections, a dead connection that took more than a minute to be taken as such, and
 * retries that waited a minute even though the network had already come back.
 */
describe('GatewayClient, reconnection', () => {
  let requestTicket: ReturnType<typeof vi.fn<() => Promise<{ token: string }>>>;

  async function makeClient() {
    const modules = await fresh();
    requestTicket = vi.fn(() => Promise.resolve({ token: 't' }));
    return {
      ...modules,
      client: new modules.GatewayClient({}, { requestTicket }),
      ackTimeoutMs: modules.ACK_TIMEOUT_MS,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('an unanswered heartbeat lets the connection go within the deadline, without waiting for its close', async () => {
    const { client: gateway, ackTimeoutMs, TestSocket } = await makeClient();
    gateway.connect();
    await vi.advanceTimersByTimeAsync(0);
    const first = TestSocket.all[0];
    if (!first) throw new Error('no socket');
    first.answers = false;
    first.hello(INTERVAL);

    // The first heartbeat goes out at most one interval later; its ack doesn't arrive.
    while (first.heartbeats() === 0) await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(ackTimeoutMs - 200);
    expect(first.closes).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(first.closes.length).toBeGreaterThan(0);

    // The browser hasn't reported the close (`fireClose` isn't called): even so, it reconnects
    // with the first wait, of at most one second.
    await vi.advanceTimersByTimeAsync(1000);
    expect(TestSocket.all).toHaveLength(2);
    gateway.disconnect();
  });

  it('the heartbeats of a connection that drops do not keep beating in the next one', async () => {
    const { client: gateway, TestSocket } = await makeClient();
    gateway.connect();
    await vi.advanceTimersByTimeAsync(0);

    // It drops before its first heartbeat, several times in a row: that's how they slipped in.
    for (let round = 0; round < 3; round++) {
      const socket = TestSocket.all.at(-1);
      socket?.hello(INTERVAL);
      socket?.fireClose(4000);
      const before = TestSocket.all.length;
      while (TestSocket.all.length === before) await vi.advanceTimersByTimeAsync(100);
    }

    const last = TestSocket.all.at(-1);
    last?.hello(INTERVAL);
    await vi.advanceTimersByTimeAsync(INTERVAL * 10);

    // One heartbeat per interval, plus the first: with the old ones alive they'd be double or more.
    expect(last?.heartbeats()).toBeLessThanOrEqual(11);
    expect(last?.closes).toHaveLength(0);
    gateway.disconnect();
  });

  it('when the network comes back it reconnects at once, without waiting for the due retry', async () => {
    const { client: gateway, setOnline, TestSocket } = await makeClient();

    // Without network: the ticket doesn't go out, and the wait between attempts keeps growing.
    requestTicket.mockImplementation(() => Promise.reject(new Error('no network')));
    gateway.connect();
    await vi.advanceTimersByTimeAsync(15_000);
    const attempts = requestTicket.mock.calls.length;
    expect(attempts).toBeGreaterThan(1);

    requestTicket.mockImplementation(() => Promise.resolve({ token: 't' }));
    setOnline(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(requestTicket.mock.calls.length).toBe(attempts + 1);
    expect(TestSocket.all).toHaveLength(1);
    gateway.disconnect();
  });

  it('back in front after a long while, it checks the connection with a heartbeat', async () => {
    // The first heartbeat as late as its jitter allows, so only the probe can send one.
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    const { client: gateway, foreground, TestSocket } = await makeClient();
    gateway.connect();
    await vi.advanceTimersByTimeAsync(0);
    const socket = TestSocket.all[0];
    if (!socket) throw new Error('no socket');
    socket.hello(HEARTBEAT_INTERVAL * 10);
    socket.receive({ op: 0, t: 'RESUMED', s: 1, d: {} });

    // Right after a frame, nothing: the connection has just spoken.
    foreground();
    expect(socket.heartbeats()).toBe(0);

    // Longer than a heartbeat interval without a frame: a probe goes out now.
    await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL + 1);
    expect(socket.heartbeats()).toBe(0);
    foreground();
    expect(socket.heartbeats()).toBe(1);
    vi.restoreAllMocks();
    gateway.disconnect();
  });

  it('paused (the phone’s app in the background), it stays closed and comes back with a new session', async () => {
    const {
      client: gateway,
      setOnline,
      foreground,
      useGatewayStore,
      TestSocket,
    } = await makeClient();
    gateway.connect();
    await vi.advanceTimersByTimeAsync(0);
    const first = TestSocket.all[0];
    if (!first) throw new Error('no socket');
    first.hello(INTERVAL);
    first.receive({
      op: 0,
      t: 'READY',
      s: 7,
      d: {
        sessionId: 'session-1',
        user: { id: '1', status: 'online' },
        settings: {},
        relationships: [],
        privateChannels: [],
        readStates: [],
        guilds: [],
        voiceStates: [],
        calls: [],
      },
    });

    gateway.pause();
    expect(first.closes).toEqual([[1000, 'background']]);
    expect(useGatewayStore.getState().status).toBe('disconnected');

    // Neither the network, the heartbeat nor the backoff open it again while it's paused.
    first.fireClose(1000);
    setOnline(false);
    setOnline(true);
    foreground();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(TestSocket.all).toHaveLength(1);

    gateway.unpause();
    await vi.advanceTimersByTimeAsync(0);
    const second = TestSocket.all[1];
    if (!second) throw new Error('no second socket');
    second.hello(INTERVAL);
    // Not a RESUME: the gateway let the session go with the clean close, and what happened
    // meanwhile was never buffered for it (`pause`).
    expect(second.sent).toContainEqual({ op: 2, d: { token: 't' } });
    expect(second.sent.some((frame) => (frame as { op?: number }).op === 6)).toBe(false);
    gateway.disconnect();
  });

  it('a sanctioned account is told to the app and stays disconnected', async () => {
    const { client: gateway, told, useGatewayStore, TestSocket } = await makeClient();
    gateway.connect();
    await vi.advanceTimersByTimeAsync(0);
    const socket = TestSocket.all[0];
    socket?.hello(INTERVAL);
    socket?.fireClose(CloseCode.ACCOUNT_SANCTIONED);
    expect(told).toEqual(['sanctioned']);
    expect(useGatewayStore.getState().status).toBe('disconnected');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(TestSocket.all).toHaveLength(1);
    gateway.disconnect();
  });
});

/** A connected client, with the effects given and a query cache attached. */
async function connected(effects: GatewayEffects = {}) {
  const modules = await fresh();
  const { QueryClient } = await import('@tanstack/react-query');
  const queryClient = new QueryClient();
  const gateway = new modules.GatewayClient(effects, {
    requestTicket: () => Promise.resolve({ token: 't' }),
  });
  gateway.attach(queryClient);
  gateway.connect();
  await vi.waitFor(() => {
    expect(modules.TestSocket.all).toHaveLength(1);
  });
  const socket = modules.TestSocket.all[0];
  if (!socket) throw new Error('no socket');
  socket.hello();
  return { ...modules, gateway, socket, queryClient };
}

/**
 * The `GUILD_MEMBER_UPDATE` of a nickname (docs/03): the new member record goes to that
 * server's member list and, if it's mine, also to my `me.nickname`.
 */
describe('GatewayClient, GUILD_MEMBER_UPDATE with a nickname', () => {
  it('puts the nickname in the member record and, if it is mine, in my view of the server', async () => {
    const { gateway, socket, useGatewayStore } = await connected();
    useGatewayStore.setState({
      user: { id: '1' } as never,
      servers: [{ id: '100', memberCount: 2, me: { roleIds: [], nickname: null } }] as never,
      members: {},
    });

    const member = (id: string, nickname: string | null) => ({
      guildId: '100',
      user: { id, username: `p${id}`, displayName: `P${id}`, avatarUrl: null, status: 'online' },
      roleIds: [],
      nickname,
      joinedAt: new Date(0).toISOString(),
      communicationDisabledUntil: null,
    });
    socket.receive({ op: 0, t: 'GUILD_MEMBER_UPDATE', s: 1, d: member('2', 'Dos') });
    socket.receive({ op: 0, t: 'GUILD_MEMBER_UPDATE', s: 2, d: member('1', 'Yo') });

    const state = useGatewayStore.getState();
    expect(state.members['100']?.['2']?.nickname).toBe('Dos');
    expect(state.members['100']?.['1']?.nickname).toBe('Yo');
    expect(state.servers[0]?.me.nickname).toBe('Yo');
    gateway.disconnect();
  });
});

/**
 * What arrives from another session of the same person (docs/03, multiple sessions): what's
 * read, and the order in which the app hears about each event.
 */
describe('GatewayClient, several sessions of the same person', () => {
  it('MESSAGE_ACK turns off the dot and the mentions; its echo changes nothing', async () => {
    const { gateway, socket, useGatewayStore } = await connected();
    useGatewayStore.setState({
      user: { id: '1' } as never,
      servers: [],
      privateChannels: [],
      lastMessages: { '500': '520' },
      readStates: { '500': { lastReadMessageId: '510', mentionCount: 2 } },
    });

    socket.receive({ op: 0, t: 'MESSAGE_ACK', s: 1, d: { channelId: '500', messageId: '520' } });
    expect(useGatewayStore.getState().readStates['500']).toEqual({
      lastReadMessageId: '520',
      mentionCount: 0,
    });

    // The echo (or an old one arriving late): it neither moves back nor touches the state.
    const before = useGatewayStore.getState();
    socket.receive({ op: 0, t: 'MESSAGE_ACK', s: 2, d: { channelId: '500', messageId: '520' } });
    socket.receive({ op: 0, t: 'MESSAGE_ACK', s: 3, d: { channelId: '500', messageId: '505' } });
    expect(useGatewayStore.getState()).toBe(before);
    gateway.disconnect();
  });

  it('a manual MESSAGE_ACK (marked unread) takes the pointer back and holds it; reading lets go', async () => {
    const { gateway, socket, useGatewayStore } = await connected();
    useGatewayStore.setState({
      user: { id: '1' } as never,
      servers: [],
      privateChannels: [],
      lastMessages: { '500': '520' },
      readStates: { '500': { lastReadMessageId: '520', mentionCount: 0 } },
      unreadMarks: {},
    });

    // Marked unread in another session, from 511: backwards, with the recomputed counter.
    socket.receive({
      op: 0,
      t: 'MESSAGE_ACK',
      s: 1,
      d: { channelId: '500', messageId: '510', manual: true, mentionCount: 2 },
    });
    expect(useGatewayStore.getState().readStates['500']).toEqual({
      lastReadMessageId: '510',
      mentionCount: 2,
    });
    expect(useGatewayStore.getState().unreadMarks).toEqual({ '500': '510' });

    // Its echo changes nothing.
    const before = useGatewayStore.getState();
    socket.receive({
      op: 0,
      t: 'MESSAGE_ACK',
      s: 2,
      d: { channelId: '500', messageId: '510', manual: true, mentionCount: 2 },
    });
    expect(useGatewayStore.getState()).toBe(before);

    // Read again in another session: forward, and nothing is held any more.
    socket.receive({ op: 0, t: 'MESSAGE_ACK', s: 3, d: { channelId: '500', messageId: '520' } });
    expect(useGatewayStore.getState().readStates['500']).toEqual({
      lastReadMessageId: '520',
      mentionCount: 0,
    });
    expect(useGatewayStore.getState().unreadMarks).toEqual({});
    gateway.disconnect();
  });

  it('MESSAGE_ACK_BULK marks all its channels at once', async () => {
    const { gateway, socket, useGatewayStore } = await connected();
    useGatewayStore.setState({
      user: { id: '1' } as never,
      servers: [],
      privateChannels: [],
      lastMessages: { '500': '520', '600': '650' },
      readStates: {
        '500': { lastReadMessageId: null, mentionCount: 1 },
        '600': { lastReadMessageId: '640', mentionCount: 3 },
      },
    });
    let notifications = 0;
    const unsubscribe = useGatewayStore.subscribe(() => {
      notifications += 1;
    });
    socket.receive({
      op: 0,
      t: 'MESSAGE_ACK_BULK',
      s: 1,
      d: {
        readStates: [
          { channelId: '500', messageId: '520' },
          { channelId: '600', messageId: '650' },
        ],
      },
    });
    unsubscribe();
    expect(notifications).toBe(1);
    expect(useGatewayStore.getState().readStates).toEqual({
      '500': { lastReadMessageId: '520', mentionCount: 0 },
      '600': { lastReadMessageId: '650', mentionCount: 0 },
    });
    gateway.disconnect();
  });

  it('a poll’s end notice on my behalf stays unread for me, and mentions nobody', async () => {
    const { gateway, socket, useGatewayStore } = await connected();
    useGatewayStore.setState({
      user: { id: '1' } as never,
      servers: [
        { id: '100', channels: [{ id: '600' }], me: { roleIds: [], nickname: null } },
      ] as never,
      privateChannels: [],
      lastMessages: { '600': '640' },
      readStates: { '600': { lastReadMessageId: '640', mentionCount: 0 } },
    });
    const message = (id: string, type: string) => ({
      id,
      channelId: '600',
      guildId: '100',
      author: { id: '1' },
      type,
      content: '',
      replyToId: '630',
      mentionsEveryone: false,
      mentionUserIds: [],
      mentionRoleIds: [],
      flags: 0,
      attachments: [],
      reactions: [],
      embeds: [],
      editedAt: null,
      deletedAt: null,
      createdAt: new Date(0).toISOString(),
      call: null,
      pinnedAt: null,
      automod: null,
    });

    // The sweep ended my poll while I was elsewhere: the channel is unread, without a mention.
    socket.receive({ op: 0, t: 'MESSAGE_CREATE', s: 1, d: message('650', 'poll_result') });
    let state = useGatewayStore.getState();
    expect(state.lastMessages['600']).toBe('650');
    expect(state.readStates['600']).toEqual({ lastReadMessageId: '640', mentionCount: 0 });

    // What I write myself, yes, is read.
    socket.receive({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: message('660', 'reply') });
    state = useGatewayStore.getState();
    expect(state.readStates['600']).toEqual({ lastReadMessageId: '660', mentionCount: 0 });
    gateway.disconnect();
  });

  it('a message in a request neither counts, sounds nor notifies; once accepted, it does', async () => {
    // Message requests (Klang 0.0.28, R2): the sound and the system notification are the app's,
    // through `onNotifiableMessage`, which is spied on here.
    const onNotifiableMessage = vi.fn();
    const { gateway, socket, useGatewayStore } = await connected({ onNotifiableMessage });
    const conversation = {
      guildId: '700',
      channelId: '710',
      type: 'dm',
      name: null,
      iconUrl: null,
      ownerId: null,
      recipients: [{ id: '2', username: 'dos', displayName: 'Dos', avatarUrl: null }],
    };
    useGatewayStore.setState({
      user: { id: '1' } as never,
      servers: [],
      privateChannels: [
        { ...conversation, lastMessageId: null, requestSince: '2026-11-27T10:00:00.000Z' },
      ] as never,
      lastMessages: {},
      readStates: {},
    });
    const message = (id: string) => ({
      id,
      channelId: '710',
      guildId: '700',
      author: { id: '2' },
      type: 'default',
      content: 'hola',
      replyToId: null,
      mentionsEveryone: false,
      mentionUserIds: [],
      mentionRoleIds: [],
      flags: 0,
      attachments: [],
      reactions: [],
      embeds: [],
      editedAt: null,
      deletedAt: null,
      createdAt: new Date(0).toISOString(),
      call: null,
      pinnedAt: null,
      automod: null,
    });

    socket.receive({ op: 0, t: 'MESSAGE_CREATE', s: 1, d: message('720') });
    let state = useGatewayStore.getState();
    expect(state.privateChannels[0]?.lastMessageId).toBe('720');
    expect(state.readStates['710']?.mentionCount ?? 0).toBe(0);
    expect(onNotifiableMessage).not.toHaveBeenCalled();

    // Accepted in another tab: from now on, as any DM.
    socket.receive({
      op: 0,
      t: 'CHANNEL_UPDATE',
      s: 2,
      d: { ...conversation, requestSince: null },
    });
    socket.receive({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: message('730') });
    state = useGatewayStore.getState();
    expect(state.readStates['710']?.mentionCount).toBe(1);
    expect(onNotifiableMessage).toHaveBeenCalledTimes(1);
    gateway.disconnect();
  });

  it('USER_GUILD_PRIVACY_UPDATE changes your server view’s allowDms', async () => {
    const { gateway, socket, useGatewayStore } = await connected();
    useGatewayStore.setState({
      servers: [{ id: '100', channels: [], me: { roleIds: [], nickname: null } }] as never,
    });
    socket.receive({
      op: 0,
      t: 'USER_GUILD_PRIVACY_UPDATE',
      s: 1,
      d: { guildId: '100', allowDms: false },
    });
    expect(useGatewayStore.getState().servers[0]?.me.allowDms).toBe(false);
    gateway.disconnect();
  });

  it('the app hears each event after the store has it, and also those only it knows', async () => {
    const seen: [string, string | undefined][] = [];
    const { gateway, socket, useGatewayStore } = await connected({
      onEvent: (event) => {
        seen.push([event, useGatewayStore.getState().relationships[0]?.user.id]);
      },
    });
    useGatewayStore.setState({ relationships: [] });

    socket.receive({
      op: 0,
      t: 'RELATIONSHIP_ADD',
      s: 1,
      d: { user: { id: '2', username: 'dos' }, type: 'pending_incoming', since: '' },
    });
    socket.receive({ op: 0, t: 'SOMETHING_ONLY_THE_APP_KNOWS', s: 2, d: {} });
    expect(seen).toEqual([
      ['RELATIONSHIP_ADD', '2'],
      ['SOMETHING_ONLY_THE_APP_KNOWS', '2'],
    ]);
    gateway.disconnect();
  });

  it('a new relationship is told once, not again with its repetition', async () => {
    const onNewRelationship = vi.fn();
    const { gateway, socket, useGatewayStore } = await connected({ onNewRelationship });
    useGatewayStore.setState({ relationships: [] });
    const request = { user: { id: '2', username: 'dos' }, type: 'pending_incoming', since: '' };

    socket.receive({ op: 0, t: 'RELATIONSHIP_ADD', s: 1, d: request });
    socket.receive({ op: 0, t: 'RELATIONSHIP_UPDATE', s: 2, d: request });
    expect(onNewRelationship).toHaveBeenCalledTimes(1);
    gateway.disconnect();
  });
});

/**
 * Who is online first (Klang 0.0.32, docs/03, `REQUEST_MEMBERS`): opening a server's list asks
 * for its first page and who is online, once; whoever connects later without being loaded is
 * requested by id, gathered per server; and a gateway from before 0.0.32 isn't asked by id.
 */
describe('GatewayClient, the member list', () => {
  const SERVER = '100';
  const requests = (socket: { sent: { op: number }[] }) =>
    socket.sent
      .filter((frame) => frame.op === 13)
      .map((frame) => (frame as { op: number; d?: unknown }).d);
  const presence = (userId: string, status = 'online', guildIds = [SERVER]) => ({
    op: 0,
    t: 'PRESENCE_UPDATE',
    d: { userId, status, guildIds, activity: null },
  });
  const page = (members: string[], extra: object = {}) => ({
    op: 0,
    t: 'GUILD_MEMBERS_CHUNK',
    d: {
      guildId: SERVER,
      members: members.map((id) => ({
        guildId: SERVER,
        user: { id, status: 'online' },
        roleIds: [],
        nickname: null,
        joinedAt: new Date(0).toISOString(),
        communicationDisabledUntil: null,
      })),
      nextCursor: null,
      query: null,
      nonce: null,
      activities: [],
      ...extra,
    },
  });

  async function open() {
    const modules = await connected();
    modules.useGatewayStore.setState({
      user: { id: '1' } as never,
      members: {},
      membersCursor: {},
    });
    modules.socket.receive({ op: 0, t: 'RESUMED', s: 1 });
    return modules;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks for the first page and who is online at once, and only once', async () => {
    const { gateway, socket } = await open();
    gateway.loadMembers(SERVER);
    gateway.loadMembers(SERVER);
    const [first, online] = requests(socket);
    expect(requests(socket)).toHaveLength(2);
    expect(first).toEqual({ guildId: SERVER });
    expect(online).toMatchObject({ guildId: SERVER, online: true });

    // With its pages here, nothing either.
    socket.receive(page(['2'], { nextCursor: '2' }));
    gateway.loadMembers(SERVER);
    expect(requests(socket)).toHaveLength(2);
    gateway.disconnect();
  });

  it('whoever comes online without being loaded is requested by id, gathered', async () => {
    const { gateway, socket } = await open();
    gateway.loadMembers(SERVER);
    const onlineNonce = (requests(socket)[1] as { nonce: string }).nonce;
    socket.receive(page(['2'], { nextCursor: '2' }));
    socket.receive(page(['3'], { online: true, nonce: onlineNonce }));

    vi.useFakeTimers();
    socket.receive(presence('7'));
    socket.receive(presence('8'));
    // Loaded, offline, or in a server whose list isn't open: not requested.
    socket.receive(presence('3'));
    socket.receive(presence('9', 'offline'));
    socket.receive(presence('10', 'online', ['555']));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(requests(socket).slice(2)).toEqual([{ guildId: SERVER, userIds: ['7', '8'] }]);

    // The next one waits for the interval.
    socket.receive(presence('11'));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(requests(socket)).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(requests(socket).slice(3)).toEqual([{ guildId: SERVER, userIds: ['11'] }]);
    gateway.disconnect();
  });

  it('a gateway from before 0.0.32 (online answered as a page) is not asked by id', async () => {
    const { gateway, socket, useGatewayStore } = await open();
    gateway.loadMembers(SERVER);
    const onlineNonce = (requests(socket)[1] as { nonce: string }).nonce;
    socket.receive(page(['2'], { nextCursor: '2' }));
    // The old gateway strips `online` and answers the first page, with the nonce.
    socket.receive(page(['2'], { nextCursor: '2', nonce: onlineNonce }));
    expect(useGatewayStore.getState().membersCursor[SERVER]).toBe('2');

    vi.useFakeTimers();
    socket.receive(presence('7'));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(requests(socket)).toHaveLength(2);
    gateway.disconnect();
  });
});
