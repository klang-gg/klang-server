import { useGatewayStore, type PrivateChannel } from '@klang/client/gateway-store';
import { conversationOrder } from '@klang/client/sidebar-order';
import type { Server } from '@klang/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const put = vi.fn<(path: string, body: unknown) => Promise<null>>();
vi.mock('./api.js', () => ({
  api: { put: (path: string, body: unknown) => put(path, body) },
}));

const { saveRailOrder, receiveRailOrder } = await import('./rail-order.js');

const server = (id: string) => ({ id, channels: [] }) as unknown as Server;
const order = (): string[] => useGatewayStore.getState().servers.map((s) => s.id);

/** An API response that arrives (or fails) when the test says so. */
function pending() {
  let resolve!: () => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<null>((ok, ko) => {
    resolve = () => {
      ok(null);
    };
    fail = ko;
  });
  return { promise, resolve, fail };
}

describe('the rail in the store', () => {
  beforeEach(() => {
    useGatewayStore.setState({ servers: ['1', '2', '3'].map(server) });
  });

  it('a new server (created or joined) goes on top', () => {
    useGatewayStore.getState().onGuildCreate(server('9'));
    expect(order()).toEqual(['9', '1', '2', '3']);
  });

  it('the rebuilt GUILD_CREATE of one that was already there does not move it', () => {
    useGatewayStore.getState().onGuildCreate(server('2'));
    expect(order()).toEqual(['1', '2', '3']);
  });

  it('the same order does not change the state (does not repaint the rail)', () => {
    const before = useGatewayStore.getState().servers;
    useGatewayStore.getState().onGuildPositions(['1', '2', '3']);
    expect(useGatewayStore.getState().servers).toBe(before);
  });
});

describe('saving the rail order', () => {
  beforeEach(() => {
    put.mockReset();
    useGatewayStore.setState({ servers: ['1', '2', '3'].map(server) });
  });

  it('it is painted at once and the whole list is sent', () => {
    put.mockResolvedValue(null);
    saveRailOrder(['3', '1', '2']);
    expect(order()).toEqual(['3', '1', '2']);
    expect(put).toHaveBeenCalledWith('/api/v1/users/@me/guild-positions', {
      guildIds: ['3', '1', '2'],
    });
  });

  it('dropping two in a row does not bring back the first when its notice arrives', async () => {
    const first = pending();
    const second = pending();
    put.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    saveRailOrder(['3', '1', '2']);
    saveRailOrder(['2', '3', '1']);
    // With both in flight, the first one's notice doesn't count.
    receiveRailOrder(['3', '1', '2']);
    expect(order()).toEqual(['2', '3', '1']);

    first.resolve();
    second.resolve();
    await new Promise((done) => setTimeout(done, 0));
    // Not even if it arrives late, with nothing in flight anymore.
    receiveRailOrder(['3', '1', '2']);
    expect(order()).toEqual(['2', '3', '1']);
    // The last one's does (and changes nothing).
    receiveRailOrder(['2', '3', '1']);
    expect(order()).toEqual(['2', '3', '1']);
  });

  it('what comes from another session is applied at once', async () => {
    put.mockResolvedValue(null);
    saveRailOrder(['2', '1', '3']);
    await new Promise((done) => setTimeout(done, 0));
    receiveRailOrder(['1', '3', '2']);
    expect(order()).toEqual(['1', '3', '2']);
  });

  it('if the API rejects it, it goes back to how it was', async () => {
    const request = pending();
    put.mockReturnValueOnce(request.promise);
    saveRailOrder(['3', '2', '1']);
    expect(order()).toEqual(['3', '2', '1']);
    request.fail(new Error('no network'));
    await vi.waitFor(() => {
      expect(order()).toEqual(['1', '2', '3']);
    });
  });
});

describe('private conversations', () => {
  it('a message, also yours, moves its conversation to the top', () => {
    useGatewayStore.setState({
      privateChannels: [
        { channelId: '10', lastMessageId: '50' },
        { channelId: '11', lastMessageId: '40' },
      ] as unknown as PrivateChannel[],
      readStates: {},
    });
    expect(conversationOrder(useGatewayStore.getState().privateChannels)).toEqual(['10', '11']);
    useGatewayStore.getState().onMessage('11', '60', true);
    expect(conversationOrder(useGatewayStore.getState().privateChannels)).toEqual(['11', '10']);
  });
});
