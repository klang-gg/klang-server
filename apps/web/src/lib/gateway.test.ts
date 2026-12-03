import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { backoffDelay } from './gateway.js';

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
 * Opening asks the API for a ticket, and that takes time. If in that gap it's closed and
 * opened again (StrictMode in development; signing out and in with another account in
 * production), only one socket can remain: with two, every event would arrive twice.
 */
describe('GatewayClient.connect', () => {
  it('closing and opening again while the ticket arrives leaves a single socket', async () => {
    vi.resetModules();
    const tickets: ((ticket: { token: string }) => void)[] = [];
    vi.doMock('./api.js', () => ({
      api: {
        post: () =>
          new Promise<{ token: string }>((resolve) => {
            tickets.push(resolve);
          }),
      },
    }));
    const sockets: FakeSocket[] = [];
    class FakeSocket {
      static OPEN = 1;
      readyState = 0;
      constructor() {
        sockets.push(this);
      }
      // What the client calls on the socket; here it doesn't have to do anything.
      addEventListener = vi.fn();
      close = vi.fn();
      send = vi.fn();
    }
    vi.stubGlobal('WebSocket', FakeSocket);

    const { GatewayClient } = await import('./gateway.js');
    const client = new GatewayClient();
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

    expect(sockets).toHaveLength(1);
    client.disconnect();
    vi.unstubAllGlobals();
    vi.doUnmock('./api.js');
  });
});

/** A fake WebSocket to which frames and closes can be delivered. */
class TestSocket {
  static OPEN = 1;
  static all: TestSocket[] = [];
  readyState = 0;
  readonly sent: { op: number }[] = [];
  readonly close = vi.fn();
  private readonly listeners = new Map<string, ((event: unknown) => void)[]>();
  /** Whether the "server" answers each heartbeat. */
  answers = true;

  constructor() {
    TestSocket.all.push(this);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(text: string): void {
    const frame = JSON.parse(text) as { op: number };
    this.sent.push(frame);
    if (frame.op === 1 && this.answers) this.receive({ op: 11 });
  }

  receive(frame: unknown): void {
    for (const listener of this.listeners.get('message') ?? []) {
      listener({ data: JSON.stringify(frame) });
    }
  }

  fireClose(code: number): void {
    for (const listener of this.listeners.get('close') ?? []) listener({ code });
  }

  heartbeats(): number {
    return this.sent.filter((frame) => frame.op === 1).length;
  }

  /** Open and with its HELLO, as when really connecting. */
  hello(): void {
    this.readyState = 1;
    this.receive({ op: 10, d: { heartbeatInterval: INTERVAL, sessionId: 's' } });
  }
}

const INTERVAL = 41_250;

/**
 * What happened when opening the laptop: heartbeats that stayed alive from previous
 * connections, a dead connection that took more than a minute to be taken as such, and
 * retries that waited a minute even though the network had already come back.
 */
describe('GatewayClient, reconnection', () => {
  let requestTicket: ReturnType<typeof vi.fn>;

  async function makeClient() {
    vi.resetModules();
    requestTicket = vi.fn(() => Promise.resolve({ token: 't' }));
    vi.doMock('./api.js', () => ({ api: { post: requestTicket } }));
    TestSocket.all = [];
    vi.stubGlobal('WebSocket', TestSocket);
    const gatewayModule = await import('./gateway.js');
    return {
      client: new gatewayModule.GatewayClient(),
      ackTimeoutMs: gatewayModule.ACK_TIMEOUT_MS,
    };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.doUnmock('./api.js');
  });

  it('an unanswered heartbeat lets the connection go within the deadline, without waiting for its close', async () => {
    const { client: gateway, ackTimeoutMs } = await makeClient();
    gateway.connect();
    await vi.advanceTimersByTimeAsync(0);
    const first = TestSocket.all[0];
    if (!first) throw new Error('no socket');
    first.answers = false;
    first.hello();

    // The first heartbeat goes out at most one interval later; its ack doesn't arrive.
    while (first.heartbeats() === 0) await vi.advanceTimersByTimeAsync(100);
    await vi.advanceTimersByTimeAsync(ackTimeoutMs - 200);
    expect(first.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(first.close).toHaveBeenCalled();

    // The browser hasn't reported the close (`fireClose` isn't called): even so, it reconnects
    // with the first wait, of at most one second.
    await vi.advanceTimersByTimeAsync(1000);
    expect(TestSocket.all).toHaveLength(2);
    gateway.disconnect();
  });

  it('the heartbeats of a connection that drops do not keep beating in the next one', async () => {
    const { client: gateway } = await makeClient();
    gateway.connect();
    await vi.advanceTimersByTimeAsync(0);

    // It drops before its first heartbeat, several times in a row: that's how they slipped in.
    for (let round = 0; round < 3; round++) {
      const socket = TestSocket.all.at(-1);
      socket?.hello();
      socket?.fireClose(4000);
      const before = TestSocket.all.length;
      while (TestSocket.all.length === before) await vi.advanceTimersByTimeAsync(100);
    }

    const last = TestSocket.all.at(-1);
    last?.hello();
    await vi.advanceTimersByTimeAsync(INTERVAL * 10);

    // One heartbeat per interval, plus the first: with the old ones alive they'd be double or more.
    expect(last?.heartbeats()).toBeLessThanOrEqual(11);
    expect(last?.close).not.toHaveBeenCalled();
    gateway.disconnect();
  });

  it('when the network comes back it reconnects at once, without waiting for the due retry', async () => {
    const fakeWindow = new EventTarget();
    vi.stubGlobal('window', fakeWindow);
    const { client: gateway } = await makeClient();

    // Without network: the ticket doesn't go out, and the wait between attempts keeps growing.
    requestTicket.mockImplementation(() => Promise.reject(new Error('no network')));
    gateway.connect();
    await vi.advanceTimersByTimeAsync(15_000);
    const attempts = requestTicket.mock.calls.length;
    expect(attempts).toBeGreaterThan(1);

    requestTicket.mockImplementation(() => Promise.resolve({ token: 't' }));
    fakeWindow.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(0);

    expect(requestTicket.mock.calls.length).toBe(attempts + 1);
    expect(TestSocket.all).toHaveLength(1);
    gateway.disconnect();
  });
});

/**
 * The `GUILD_MEMBER_UPDATE` of a nickname (docs/03): the new member record goes to that
 * server's member list and, if it's mine, also to my `me.nickname`.
 */
describe('GatewayClient, GUILD_MEMBER_UPDATE with a nickname', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock('./api.js');
  });

  it('puts the nickname in the member record and, if it is mine, in my view of the server', async () => {
    vi.resetModules();
    vi.doMock('./api.js', () => ({ api: { post: () => Promise.resolve({ token: 't' }) } }));
    TestSocket.all = [];
    vi.stubGlobal('WebSocket', TestSocket);
    const { GatewayClient } = await import('./gateway.js');
    const { useGatewayStore } = await import('./gateway-store.js');
    useGatewayStore.setState({
      user: { id: '1' } as never,
      servers: [{ id: '100', memberCount: 2, me: { roleIds: [], nickname: null } }] as never,
      members: {},
    });

    const gateway = new GatewayClient();
    gateway.connect();
    await vi.waitFor(() => {
      expect(TestSocket.all).toHaveLength(1);
    });
    const socket = TestSocket.all[0];
    if (!socket) throw new Error('no socket');
    socket.hello();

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
 * What arrives from another session of the same person (docs/03, multiple
 * sessions): what's read, the deleted games history and two-step verification.
 */
describe('GatewayClient, several sessions of the same person', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock('./api.js');
  });

  async function connected() {
    vi.resetModules();
    vi.doMock('./api.js', () => ({ api: { post: () => Promise.resolve({ token: 't' }) } }));
    TestSocket.all = [];
    vi.stubGlobal('WebSocket', TestSocket);
    const gatewayModule = await import('./gateway.js');
    const { useGatewayStore } = await import('./gateway-store.js');
    const sessionModule = await import('./session.js');
    const { QueryClient } = await import('@tanstack/react-query');
    const queryClient = new QueryClient();
    const gateway = new gatewayModule.GatewayClient();
    gateway.attach(queryClient);
    gateway.connect();
    await vi.waitFor(() => {
      expect(TestSocket.all).toHaveLength(1);
    });
    const socket = TestSocket.all[0];
    if (!socket) throw new Error('no socket');
    socket.hello();
    return {
      gateway,
      socket,
      queryClient,
      useGatewayStore,
      recentGamesKey: gatewayModule.recentGamesKey,
      authSessionKey: sessionModule.authSessionKey,
    };
  }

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
    // Message requests (Klang 0.0.28, R2): the sound and the system notification go through
    // `notifyMessage`, which is spied on here.
    const notifyMessage = vi.fn();
    vi.doMock('./desktop.js', async (importOriginal) => ({
      ...(await importOriginal<object>()),
      notifyMessage,
    }));
    try {
      const { gateway, socket, useGatewayStore } = await connected();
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
      expect(notifyMessage).not.toHaveBeenCalled();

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
      expect(notifyMessage).toHaveBeenCalledTimes(1);
      gateway.disconnect();
    } finally {
      vi.doUnmock('./desktop.js');
    }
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

  it('USER_RECENT_GAMES_DELETE empties your history if it was loaded, and nothing else', async () => {
    const { gateway, socket, queryClient, useGatewayStore, recentGamesKey } = await connected();
    useGatewayStore.setState({ user: { id: '1' } as never });
    queryClient.setQueryData(recentGamesKey('1'), [{ name: 'Uno' }]);
    queryClient.setQueryData(recentGamesKey('2'), [{ name: 'De otra' }]);

    socket.receive({ op: 0, t: 'USER_RECENT_GAMES_DELETE', s: 1, d: {} });
    expect(queryClient.getQueryData(recentGamesKey('1'))).toEqual([]);
    expect(queryClient.getQueryData(recentGamesKey('2'))).toEqual([{ name: 'De otra' }]);
    gateway.disconnect();
  });

  it('USER_UPDATE takes the Better Auth session as stale (two-step verification)', async () => {
    const { gateway, socket, queryClient, authSessionKey } = await connected();
    queryClient.setQueryData(authSessionKey, false);
    expect(queryClient.getQueryState(authSessionKey)?.isInvalidated).toBe(false);

    socket.receive({
      op: 0,
      t: 'USER_UPDATE',
      s: 1,
      d: { id: '1', username: 'yo', displayName: null, avatarUrl: null, status: 'online' },
    });
    expect(queryClient.getQueryState(authSessionKey)?.isInvalidated).toBe(true);
    gateway.disconnect();
  });

  it('SESSIONS_UPDATE takes the list of open sessions as stale, and only that', async () => {
    const { gateway, socket, queryClient, authSessionKey } = await connected();
    const { OPEN_SESSIONS_KEY } = await import('./account.js');
    queryClient.setQueryData(OPEN_SESSIONS_KEY, []);
    queryClient.setQueryData(authSessionKey, false);

    socket.receive({ op: 0, t: 'SESSIONS_UPDATE', s: 1, d: {} });
    expect(queryClient.getQueryState(OPEN_SESSIONS_KEY)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(authSessionKey)?.isInvalidated).toBe(false);
    gateway.disconnect();
  });

  it('a command’s events reach its row; its answer takes the row’s place (0.0.26)', async () => {
    const { gateway, socket, queryClient, useGatewayStore } = await connected();
    const interactions = await import('./interactions.js');
    useGatewayStore.setState({ user: { id: '1' } as never, servers: [], privateChannels: [] });
    interactions.addPending({
      nonce: 'n',
      channelId: '500',
      application: { id: '9', name: 'Dado', iconUrl: null },
      command: 'dado',
    });
    const state = { id: '70', nonce: 'n', channelId: '500', applicationId: '9' };

    socket.receive({ op: 0, t: 'INTERACTION_DEFERRED', s: 1, d: { ...state, ephemeral: false } });
    expect(interactions.useInteractions.getState().pending['n']?.phase).toBe('thinking');

    // The answer, a message of the channel: the row goes in the same event.
    socket.receive({
      op: 0,
      t: 'MESSAGE_CREATE',
      s: 2,
      d: {
        id: '71',
        channelId: '500',
        guildId: '2',
        // Mine, so it doesn't ring nor notify (not what this test is about).
        author: { id: '1' },
        type: 'chat_input_command',
        content: '4',
        replyToId: null,
        mentionsEveryone: false,
        mentionUserIds: [],
        mentionRoleIds: [],
        flags: 0,
        attachments: [],
        reactions: [],
        embeds: null,
        editedAt: null,
        deletedAt: null,
        createdAt: new Date().toISOString(),
        call: null,
        pinnedAt: null,
        automod: null,
        interactionMetadata: { id: '70', type: 2, userId: '1', name: 'dado' },
      },
    });
    expect(interactions.useInteractions.getState().pending['n']).toBeUndefined();

    // An ephemeral one, only in memory; the bot deletes it.
    socket.receive({
      op: 0,
      t: 'EPHEMERAL_MESSAGE_CREATE',
      s: 3,
      d: { id: '72', channelId: '500', flags: 64, content: 'solo tú', createdAt: '' },
    });
    expect(interactions.useInteractions.getState().rows['500']?.map((m) => m.id)).toEqual(['72']);
    socket.receive({
      op: 0,
      t: 'EPHEMERAL_MESSAGE_DELETE',
      s: 4,
      d: { id: '72', channelId: '500' },
    });
    expect(interactions.useInteractions.getState().rows['500']).toBeUndefined();

    // A server's commands changed: its lists are stale, and nobody asks for them now.
    queryClient.setQueryData(interactions.commandsKey('2', '500'), {
      applications: [],
      commands: [],
    });
    socket.receive({ op: 0, t: 'APPLICATION_COMMANDS_UPDATE', s: 5, d: { guildId: '2' } });
    expect(queryClient.getQueryState(interactions.commandsKey('2', '500'))?.isInvalidated).toBe(
      true,
    );
    gateway.disconnect();
  });
});
