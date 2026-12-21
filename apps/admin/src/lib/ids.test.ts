import { COMPAT_ID_OFFSET, MAX_COMPAT_SOURCE_ID } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { shownId, shownTargetId } from './ids.js';

describe('the ids the panel shows', () => {
  it('shows the compatible id, the one the app copies', () => {
    expect(shownId('0')).toBe(COMPAT_ID_OFFSET.toString());
    expect(shownId('247513050179493888')).toBe((247513050179493888n + COMPAT_ID_OFFSET).toString());
  });

  it('leaves alone what has no compatible id', () => {
    expect(shownId((MAX_COMPAT_SOURCE_ID + 1n).toString())).toBe(
      (MAX_COMPAT_SOURCE_ID + 1n).toString(),
    );
    expect(shownId('-5')).toBe('-5');
    expect(shownId('')).toBe('');
    expect(shownId('abc')).toBe('abc');
  });

  it('in the audit log, only for what the app or a bot can name', () => {
    const id = '247513050179493888';
    const compat = shownId(id);
    for (const type of ['user', 'guild', 'channel', 'message', 'application', 'webhook']) {
      expect(shownTargetId(type, id)).toBe(compat);
    }
    for (const type of ['report', 'decision', 'banner', 'beta_invite', 'game']) {
      expect(shownTargetId(type, id)).toBe(id);
    }
  });
});
