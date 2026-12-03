import { describe, expect, it } from 'vitest';

import { removalDetail } from './removals.js';

describe('removalDetail (0.0.28)', () => {
  it('names the pronouns and the links, which go as bio_remove', () => {
    expect(removalDetail({ action: 'bio_remove', details: { piece: 'pronouns' } })).toEqual({
      kind: 'piece',
      piece: 'pronouns',
    });
    expect(removalDetail({ action: 'bio_remove', details: { piece: 'links' } })).toEqual({
      kind: 'piece',
      piece: 'links',
    });
  });

  it('names the server of a per-server piece', () => {
    expect(
      removalDetail({ action: 'avatar_remove', details: { guild: '1', guildName: 'Gardeners' } }),
    ).toEqual({ kind: 'server', action: 'avatar_remove', server: 'Gardeners' });
  });

  it('leaves the global pieces and every other action alone', () => {
    expect(removalDetail({ action: 'bio_remove', details: { before: 'x' } })).toBeNull();
    expect(removalDetail({ action: 'avatar_remove', details: null })).toBeNull();
    expect(removalDetail({ action: 'message_remove', details: { piece: 'links' } })).toBeNull();
  });
});
