import { describe, expect, it } from 'vitest';

import { IDLE_MS, RELOAD_RETRY_MS, isSafeToReload, type ReloadMoment } from './web-reload.js';

const NOW = 1_800_000_000_000;
const QUIET: ReloadMoment = {
  busy: false,
  hidden: false,
  idleMs: IDLE_MS,
  lastReloadAt: null,
  now: NOW,
};

describe('when an old web reloads itself', () => {
  it('with nobody using it for a minute, or with the page hidden', () => {
    expect(isSafeToReload(QUIET)).toBe(true);
    expect(isSafeToReload({ ...QUIET, idleMs: 5_000 })).toBe(false);
    expect(isSafeToReload({ ...QUIET, idleMs: 5_000, hidden: true })).toBe(true);
  });

  it('never in a call, with something written or with a dialog open, even hidden', () => {
    expect(isSafeToReload({ ...QUIET, busy: true })).toBe(false);
    expect(isSafeToReload({ ...QUIET, busy: true, hidden: true })).toBe(false);
  });

  it('once per minimum every 10 minutes: the published web may not be newer yet', () => {
    expect(isSafeToReload({ ...QUIET, lastReloadAt: NOW - 60_000 })).toBe(false);
    expect(isSafeToReload({ ...QUIET, lastReloadAt: NOW - RELOAD_RETRY_MS })).toBe(true);
  });
});
