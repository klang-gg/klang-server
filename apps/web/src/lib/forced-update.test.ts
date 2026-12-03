import { describe, expect, it } from 'vitest';

import { forcedUpdatePhase, updateRequired } from './forced-update.js';

describe('the forced update screen', () => {
  it('is never shown in the browser', () => {
    // No `klangDesktop` nor `klangEscritorio` here.
    expect(updateRequired).toBe(false);
  });

  it('checks until the app says something, and offers the download if it never does', () => {
    expect(forcedUpdatePhase(null, false)).toBe('checking');
    expect(forcedUpdatePhase({ status: 'checking' }, false)).toBe('checking');
    expect(forcedUpdatePhase(null, true)).toBe('manual');
    expect(forcedUpdatePhase({ status: 'checking' }, true)).toBe('manual');
  });

  it('follows the download and the restart, even after waiting long', () => {
    const downloading = { status: 'downloading', version: '0.0.20', percent: 42 } as const;
    expect(forcedUpdatePhase(downloading, false)).toBe('downloading');
    expect(forcedUpdatePhase(downloading, true)).toBe('downloading');
    expect(forcedUpdatePhase({ status: 'ready', version: '0.0.20' }, true)).toBe('ready');
  });

  it('sends to the download page when the app cannot update by itself', () => {
    expect(forcedUpdatePhase({ status: 'error' }, false)).toBe('manual');
    // "Up to date" below the minimum: the updater won't move it (development, an old system).
    expect(forcedUpdatePhase({ status: 'up-to-date' }, false)).toBe('manual');
  });
});
