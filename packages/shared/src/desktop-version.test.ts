import { describe, expect, it } from 'vitest';

import { MIN_DESKTOP_VERSION, compareVersions, desktopUpdateRequired } from './desktop-version.js';

describe('compareVersions', () => {
  it('orders by major, minor and patch, as numbers and not as text', () => {
    expect(compareVersions('0.0.17', '0.0.17')).toBe(0);
    expect(compareVersions('0.0.9', '0.0.17')).toBe(-1);
    expect(compareVersions('0.0.20', '0.0.17')).toBe(1);
    expect(compareVersions('0.1.0', '0.0.99')).toBe(1);
    expect(compareVersions('1.0.0', '0.99.99')).toBe(1);
    expect(compareVersions('0.10.0', '0.9.0')).toBe(1);
  });

  it('puts a prerelease before its release, and orders prereleases like semver', () => {
    expect(compareVersions('0.0.20-beta.1', '0.0.20')).toBe(-1);
    expect(compareVersions('0.0.20', '0.0.20-beta.1')).toBe(1);
    expect(compareVersions('0.0.20-beta.1', '0.0.19')).toBe(1);
    expect(compareVersions('0.0.20-beta.2', '0.0.20-beta.10')).toBe(-1);
    expect(compareVersions('0.0.20-alpha', '0.0.20-beta')).toBe(-1);
    expect(compareVersions('0.0.20-beta', '0.0.20-beta.1')).toBe(-1);
    // Numbers go before words.
    expect(compareVersions('0.0.20-1', '0.0.20-rc')).toBe(-1);
    expect(compareVersions('0.0.20-rc.1', '0.0.20-rc.1')).toBe(0);
  });

  it('ignores build metadata, a leading v and surrounding spaces', () => {
    expect(compareVersions('0.0.20+abc', '0.0.20')).toBe(0);
    expect(compareVersions('v0.0.20', '0.0.20')).toBe(0);
    expect(compareVersions(' 0.0.20 ', '0.0.20')).toBe(0);
  });

  it('says null when either side is not a version', () => {
    expect(compareVersions('', '0.0.17')).toBeNull();
    expect(compareVersions('0.0', '0.0.17')).toBeNull();
    expect(compareVersions('0.0.17', 'latest')).toBeNull();
    expect(compareVersions('0.0.x', '0.0.17')).toBeNull();
  });
});

describe('desktopUpdateRequired', () => {
  it('never blocks the browser', () => {
    expect(desktopUpdateRequired(null)).toBe(false);
    expect(desktopUpdateRequired(undefined)).toBe(false);
  });

  it('blocks an app below the minimum, and not one at it or above', () => {
    expect(desktopUpdateRequired('0.0.19', '0.0.20')).toBe(true);
    expect(desktopUpdateRequired('0.0.20-beta.1', '0.0.20')).toBe(true);
    expect(desktopUpdateRequired('0.0.20', '0.0.20')).toBe(false);
    expect(desktopUpdateRequired('0.0.21', '0.0.20')).toBe(false);
    expect(desktopUpdateRequired('1.0.0', '0.0.20')).toBe(false);
  });

  it('does not block over a version it cannot read', () => {
    expect(desktopUpdateRequired('', '0.0.20')).toBe(false);
    expect(desktopUpdateRequired('dev', '0.0.20')).toBe(false);
  });

  it('the minimum is 0.0.20: the apps with the Spanish bridge (0.0.17-0.0.19) must update', () => {
    expect(MIN_DESKTOP_VERSION).toBe('0.0.20');
    expect(desktopUpdateRequired('0.0.20')).toBe(false);
    expect(desktopUpdateRequired('0.0.19')).toBe(true);
    expect(desktopUpdateRequired('0.0.17')).toBe(true);
  });
});
