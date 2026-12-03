import { describe, expect, it } from 'vitest';

import { parseJoinIntent } from './discovery.js';

describe('the server chosen before signing in', () => {
  const now = Date.UTC(2026, 10, 2, 12);
  const intent = (guildId: unknown, at: unknown) => JSON.stringify({ guildId, at });

  it('is the one remembered in this tab, if it is recent', () => {
    expect(parseJoinIntent(intent('123456789012345678', now - 60_000), now)).toBe(
      '123456789012345678',
    );
  });

  it('is nothing after half an hour, or from the future', () => {
    expect(parseJoinIntent(intent('1', now - 31 * 60_000), now)).toBeNull();
    expect(parseJoinIntent(intent('1', now + 60_000), now)).toBeNull();
  });

  it('is nothing when the stored value is not a snowflake or not ours', () => {
    expect(parseJoinIntent(null, now)).toBeNull();
    expect(parseJoinIntent('not json', now)).toBeNull();
    expect(parseJoinIntent(intent('1 OR 1=1', now), now)).toBeNull();
    expect(parseJoinIntent(intent(123, now), now)).toBeNull();
    expect(parseJoinIntent(JSON.stringify('123'), now)).toBeNull();
  });
});
