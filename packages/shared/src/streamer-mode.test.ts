import { describe, expect, it } from 'vitest';

import { parseTasklist } from './games.js';
import {
  DEFAULT_STREAMER_MODE_PREFERENCES,
  readStreamerMode,
  detectStreamingProgram,
  isStreamerModeActive,
} from './streamer-mode.js';

describe('readStreamerMode', () => {
  it('with nothing stored, like Discord: everything hidden and the automatic mode on', () => {
    expect(readStreamerMode(null)).toEqual(DEFAULT_STREAMER_MODE_PREFERENCES);
    expect(readStreamerMode('basura')).toEqual(DEFAULT_STREAMER_MODE_PREFERENCES);
    expect(DEFAULT_STREAMER_MODE_PREFERENCES).toMatchObject({ manual: false, automatic: true });
  });

  it('what is valid stays and what is not, by default', () => {
    expect(readStreamerMode({ manual: true, personalData: false, sounds: 'no', otra: 1 })).toEqual({
      ...DEFAULT_STREAMER_MODE_PREFERENCES,
      manual: true,
      personalData: false,
    });
  });
});

describe('isStreamerModeActive', () => {
  const prefs = DEFAULT_STREAMER_MODE_PREFERENCES;
  it('by hand, always', () => {
    expect(
      isStreamerModeActive({
        preferences: { ...prefs, manual: true, automatic: false },
        detected: null,
        dismissed: false,
      }),
    ).toBe(true);
  });

  it('on its own, with the automatic mode and a program open', () => {
    expect(
      isStreamerModeActive({ preferences: prefs, detected: 'OBS Studio', dismissed: false }),
    ).toBe(true);
    expect(isStreamerModeActive({ preferences: prefs, detected: null, dismissed: false })).toBe(
      false,
    );
    expect(
      isStreamerModeActive({
        preferences: { ...prefs, automatic: false },
        detected: 'OBS Studio',
        dismissed: false,
      }),
    ).toBe(false);
  });

  it('turned off with the program open, it stays off', () => {
    expect(
      isStreamerModeActive({ preferences: prefs, detected: 'OBS Studio', dismissed: true }),
    ).toBe(false);
  });
});

describe('detectStreamingProgram', () => {
  it('sees OBS in the tasklist output', () => {
    const processes = parseTasklist(
      [
        '"explorer.exe","1200","Console","1","120.000 K"',
        '"obs64.exe","4242","Console","1","300.000 K"',
      ].join('\r\n'),
    );
    expect(detectStreamingProgram(processes)).toBe('OBS Studio');
  });

  it('and the others, on each system', () => {
    expect(detectStreamingProgram([{ name: 'streamlabs obs.exe' }])).toBe('Streamlabs');
    expect(detectStreamingProgram([{ name: 'xsplit.core.exe' }])).toBe('XSplit');
    expect(detectStreamingProgram([{ name: 'twitchstudio.exe' }])).toBe('Twitch Studio');
    expect(detectStreamingProgram([{ name: 'obs' }])).toBe('OBS Studio');
  });

  it('nothing else', () => {
    expect(detectStreamingProgram([{ name: 'chrome.exe' }, { name: 'constructor' }])).toBe(null);
    expect(detectStreamingProgram([])).toBeNull();
  });
});
