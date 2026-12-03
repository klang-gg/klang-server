import { describe, expect, it } from 'vitest';

import { MIN_WEB_VERSION, webTooOld } from './web-version.js';

describe('the oldest web the gateway serves', () => {
  it('a web below the minimum is too old; the same or newer is not', () => {
    expect(webTooOld('0.0.19', '0.0.20')).toBe(true);
    expect(webTooOld('0.0.20', '0.0.20')).toBe(false);
    expect(webTooOld('0.0.21', '0.0.20')).toBe(false);
    expect(webTooOld('0.0.21-beta.1', '0.0.21')).toBe(true);
  });

  it('a version that cannot be read never asks for a reload', () => {
    expect(webTooOld('dev', '0.0.20')).toBe(false);
    expect(webTooOld('0.0.19', 'nonsense')).toBe(false);
  });

  it('0.0.30 sets it to 0.0.30: a 0.0.29 web reloads, a 0.0.30 one does not', () => {
    expect(MIN_WEB_VERSION).toBe('0.0.30');
    expect(webTooOld('0.0.29', MIN_WEB_VERSION)).toBe(true);
    expect(webTooOld('0.0.30', MIN_WEB_VERSION)).toBe(false);
  });
});
