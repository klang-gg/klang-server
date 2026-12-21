import { describe, expect, it } from 'vitest';

import { NO_WARNINGS, withWarning } from './voice-warnings.js';

describe('the voice bar warnings, one per source', () => {
  it("the camera's doesn't overwrite or wipe the screen's", () => {
    const screen = withWarning(NO_WARNINGS, 'screen', 'Screen above your plan');
    const both = withWarning(screen, 'camera', 'Camera above your plan');
    expect(both).toEqual({ screen: 'Screen above your plan', camera: 'Camera above your plan' });
    // Turning the camera off (or its withdrawal) clears only its own.
    expect(withWarning(both, 'camera', null)).toEqual({
      screen: 'Screen above your plan',
      camera: null,
    });
    expect(withWarning(both, 'screen', null)).toEqual({
      screen: null,
      camera: 'Camera above your plan',
    });
  });

  it('nothing changes, the same object (no repaint)', () => {
    expect(withWarning(NO_WARNINGS, 'screen', null)).toBe(NO_WARNINGS);
  });
});
