import { describe, expect, it } from 'vitest';

import { channelFromPath } from './first-screen.js';

describe('channelFromPath', () => {
  it('takes the channel from a DM and from a server channel', () => {
    expect(channelFromPath('/messages/123')).toBe('123');
    expect(channelFromPath('/servers/9/456')).toBe('456');
    expect(channelFromPath('/servers/9/456/')).toBe('456');
  });

  it('does not see a conversation where there is none', () => {
    expect(channelFromPath('/messages')).toBeNull();
    expect(channelFromPath('/servers/9')).toBeNull();
    expect(channelFromPath('/invite/abcd2345')).toBeNull();
    expect(channelFromPath('/messages/abc')).toBeNull();
  });
});
