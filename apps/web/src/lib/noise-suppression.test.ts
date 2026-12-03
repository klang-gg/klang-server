import { describe, expect, it } from 'vitest';

import { pickSuppression, type SuppressionConditions } from './noise-suppression.js';

const BASE: SuppressionConditions = { enabled: true, rnnoiseUnavailable: false };

describe('pickSuppression', () => {
  it('RNNoise for everyone, without looking at the plan', () => {
    expect(pickSuppression(BASE)).toBe('rnnoise');
  });

  it('if RNNoise cannot load, the browser one', () => {
    expect(pickSuppression({ ...BASE, rnnoiseUnavailable: true })).toBe('browser');
  });

  it('turned off in Settings, none', () => {
    expect(pickSuppression({ ...BASE, enabled: false })).toBe('none');
    expect(pickSuppression({ enabled: false, rnnoiseUnavailable: true })).toBe('none');
  });
});
