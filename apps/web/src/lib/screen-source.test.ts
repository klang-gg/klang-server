import type { CaptureSource, ScreenPickerRequest } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import { gameWindowSource, requestGameWindow, takeRequestedWindow } from './screen-source.js';

function source(id: string, name: string, type: CaptureSource['type'] = 'window') {
  return { id, name: name, type: type, thumbnail: '', icon: null } satisfies CaptureSource;
}

function screenRequest(
  fuentes: CaptureSource[],
  gameWindowId?: string | null,
): ScreenPickerRequest {
  return {
    sources: fuentes,
    audioAvailable: true,
    permission: 'granted',
    ...(gameWindowId === undefined ? {} : { gameWindowId }),
  };
}

const DBD = { name: 'Dead by Daylight', executable: 'deadbydaylight-win64-shipping.exe' };

describe('gameWindowSource', () => {
  it('the one the desktop says by its HWND, even if the title does not look alike', () => {
    const sources = [
      source('window:111:0', 'DeadByDaylight'),
      source('window:222:0', 'UnrealWindow'),
    ];
    expect(gameWindowSource(screenRequest(sources, 'window:222:0'), DBD)).toBe('window:222:0');
  });

  it('without HWND (older versions, or macOS), by the title', () => {
    const sources = [
      source('screen:0:0', 'Dead by Daylight', 'screen'),
      source('window:1:0', 'Klang'),
      source('window:2:0', 'DeadByDaylight  '),
    ];
    expect(gameWindowSource(screenRequest(sources), DBD)).toBe('window:2:0');
    expect(gameWindowSource(screenRequest(sources, null), DBD)).toBe('window:2:0');
  });

  it('an HWND no longer in the list is not valid: it searches by the title', () => {
    const sources = [source('window:2:0', 'DeadByDaylight')];
    expect(gameWindowSource(screenRequest(sources, 'window:9:0'), DBD)).toBe('window:2:0');
  });

  it('if there is no game window, none', () => {
    expect(gameWindowSource(screenRequest([source('window:1:0', 'Spotify')]), DBD)).toBeNull();
  });
});

describe('the requested window', () => {
  it('is taken only once', () => {
    requestGameWindow(DBD);
    expect(takeRequestedWindow()).toEqual(DBD);
    expect(takeRequestedWindow()).toBeNull();
  });

  it('without a game, nothing', () => {
    requestGameWindow(null);
    expect(takeRequestedWindow()).toBeNull();
  });
});
