import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * What the web does on top of the client's gateway (@klang/client, whose own tests cover the
 * connection, the store and the message cache): its caches and its panels, from another
 * session of the same person (docs/03, multiple sessions) and from the bots' commands.
 */
describe('the web gateway, several sessions of the same person', () => {
  // The browser's adapter doesn't apply here: the test platform takes its place (sockets that
  // frames can be delivered to). Without it, its texts and their languages aren't loaded either.
  beforeAll(async () => {
    vi.doMock('./platform.js', () => ({}));
    // The web's module graph is big: it's transformed once here, not inside the first test.
    await import('./gateway.js');
  }, 60_000);

  afterAll(() => {
    vi.doUnmock('./platform.js');
  });

  async function connected() {
    vi.resetModules();
    const testing = await import('@klang/client/testing');
    testing.useTestPlatform();
    const gatewayModule = await import('./gateway.js');
    const { useGatewayStore } = await import('@klang/client/gateway-store');
    const sessionModule = await import('./session.js');
    const { QueryClient } = await import('@tanstack/react-query');
    const queryClient = new QueryClient();
    const gateway = gatewayModule.createGateway({
      requestTicket: () => Promise.resolve({ token: 't' }),
    });
    gateway.attach(queryClient);
    gateway.connect();
    await vi.waitFor(() => {
      expect(testing.TestSocket.all).toHaveLength(1);
    });
    const socket = testing.TestSocket.all[0];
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
