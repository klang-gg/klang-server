import type { Server } from '@klang/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Which invite is shared (the web's dialog on opening, the phone's "Invite people"): the
 * server's custom link when it has one and the invite isn't to a voice channel, or else the
 * usual seven-day link, reused instead of spending the server's quota again.
 */
const get = vi.fn<(path: string) => Promise<unknown>>();
const post = vi.fn<(path: string, body: unknown) => Promise<unknown>>();
vi.mock('./api.js', () => ({
  api: {
    get: (path: string) => get(path),
    post: (path: string, body: unknown) => post(path, body),
  },
}));

const { inviteCodeToShare, offersCustomInvite } = await import('./invites.js');

function server(tier: number): Server {
  return {
    id: '1',
    tier,
    tierExpiresAt: null,
    channels: [
      { id: '10', type: 'text' },
      { id: '11', type: 'voice' },
    ],
  } as unknown as Server;
}

beforeEach(() => {
  get.mockReset();
  post.mockReset();
});

describe('the invite to share', () => {
  it('the custom link only with the tier that has it, and never to a voice channel', () => {
    expect(offersCustomInvite(server(2), '10')).toBe(true);
    expect(offersCustomInvite(server(2), '11')).toBe(false);
    expect(offersCustomInvite(server(0), '10')).toBe(false);
  });

  it('the server’s custom code when it has one, without creating an invite', async () => {
    get.mockResolvedValue({ code: 'klang', uses: 3 });
    await expect(inviteCodeToShare(server(2), { id: '10' })).resolves.toBe('klang');
    expect(get).toHaveBeenCalledWith('/api/v1/guilds/1/custom-invite');
    expect(post).not.toHaveBeenCalled();
  });

  it('without a custom code (or if it can’t be read), the usual link, reused the second time', async () => {
    get.mockRejectedValue(new Error('forbidden'));
    post.mockResolvedValue({ code: 'abc' });
    await expect(inviteCodeToShare(server(2), { id: '10' })).resolves.toBe('abc');
    await expect(inviteCodeToShare(server(0), { id: '10' })).resolves.toBe('abc');
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('/api/v1/channels/10/invites', {
      maxUses: 0,
      maxAgeSeconds: 7 * 24 * 3600,
    });
  });
});
