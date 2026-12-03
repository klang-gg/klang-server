import { ErrorCode } from '@klang/shared';
import { beforeEach, describe, expect, it } from 'vitest';

import { ApiRequestError } from './api.js';
import {
  onSendFailed,
  startSlowmodeWait,
  slowmodeWaitFromError,
  useSlowmodeWaits,
} from './slowmode.js';

const NOW = 1_000_000;

describe('slowmode waits', () => {
  beforeEach(() => {
    useSlowmodeWaits.setState({ until: {} });
  });

  it('sending in a channel with slowmode waits its duration, and in another one it does not', () => {
    startSlowmodeWait('1', 10, NOW);
    startSlowmodeWait('2', 0, NOW);
    expect(useSlowmodeWaits.getState().until).toEqual({ '1': NOW + 10_000 });
  });

  it('a 6009 sets what the server says, which wins', () => {
    startSlowmodeWait('1', 10, NOW);
    const error = new ApiRequestError(
      { code: ErrorCode.SLOWMODE_ACTIVE, message: '', details: { retryAfterSeconds: 4 } },
      429,
    );
    expect(slowmodeWaitFromError(error)).toBe(4);
    onSendFailed('1', error, NOW);
    expect(useSlowmodeWaits.getState().until['1']).toBe(NOW + 4_000);
  });

  it('another error gives the turn back: no waiting for a message that never went out', () => {
    startSlowmodeWait('1', 10, NOW);
    const error = new ApiRequestError({ code: ErrorCode.UNKNOWN_MESSAGE, message: '' }, 404);
    expect(slowmodeWaitFromError(error)).toBeNull();
    onSendFailed('1', error, NOW);
    expect(useSlowmodeWaits.getState().until['1']).toBeUndefined();
  });

  it('a 6009 without seconds is not taken as valid', () => {
    const error = new ApiRequestError({ code: ErrorCode.SLOWMODE_ACTIVE, message: '' }, 429);
    expect(slowmodeWaitFromError(error)).toBeNull();
    expect(slowmodeWaitFromError(new Error('something else'))).toBeNull();
  });
});
