import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  clampSidebarWidth,
  saveSidebarWidth,
  savedSidebarWidth,
} from './sidebar-width.js';

describe('the channel column’s width', () => {
  let stored: Map<string, string>;
  let applied: string | null;

  beforeEach(() => {
    stored = new Map();
    applied = null;
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
        removeItem: (key: string) => stored.delete(key),
      },
    });
    vi.stubGlobal('document', {
      documentElement: {
        style: {
          setProperty: (_name: string, value: string) => {
            applied = value;
          },
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('stays within its limits, in whole pixels', () => {
    expect(clampSidebarWidth(120)).toBe(SIDEBAR_MIN);
    expect(clampSidebarWidth(900)).toBe(SIDEBAR_MAX);
    expect(clampSidebarWidth(300.6)).toBe(301);
  });

  it('without anything saved, or with something odd, it’s the usual one', () => {
    expect(savedSidebarWidth()).toBe(SIDEBAR_DEFAULT);
    stored.set('klang:sidebar-width', 'wide');
    expect(savedSidebarWidth()).toBe(SIDEBAR_DEFAULT);
    stored.set('klang:sidebar-width', '9000');
    expect(savedSidebarWidth()).toBe(SIDEBAR_DEFAULT);
  });

  it('saving shows it and keeps it on this device; the usual one isn’t stored', () => {
    saveSidebarWidth(320);
    expect(applied).toBe('320px');
    expect(savedSidebarWidth()).toBe(320);
    saveSidebarWidth(SIDEBAR_DEFAULT);
    expect(applied).toBe(`${String(SIDEBAR_DEFAULT)}px`);
    expect(stored.has('klang:sidebar-width')).toBe(false);
  });
});
