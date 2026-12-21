import { describe, expect, it } from 'vitest';

import { parseUserAgent } from './sessions.js';

describe('parseUserAgent', () => {
  it('recognises the desktop app (Electron) and its system', () => {
    expect(
      parseUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Klang/0.0.15 Chrome/138.0.7204.100 Electron/37.2.0 Safari/537.36',
      ),
    ).toEqual({ device: 'desktop-app', browser: null, os: 'Windows' });
    expect(
      parseUserAgent(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Klang/0.0.15 Chrome/138.0.0.0 Electron/37.2.0 Safari/537.36',
      ),
    ).toEqual({ device: 'desktop-app', browser: null, os: 'macOS' });
  });

  it('recognises the phone app, which says it is, and its system', () => {
    expect(parseUserAgent('KlangMobile/0.0.32 (Android 17)')).toEqual({
      device: 'mobile-app',
      browser: null,
      os: 'Android',
    });
    expect(parseUserAgent('KlangMobile/0.0.32 (iOS 18.2)')).toEqual({
      device: 'mobile-app',
      browser: null,
      os: 'iOS',
    });
    // Firefox and Chrome on iPhone carry "FxiOS" and "CriOS": still a browser.
    expect(parseUserAgent('Mozilla/5.0 (Macintosh) FxiOS/140.0 Safari/605.1.15')).toEqual({
      device: 'computer',
      browser: 'Firefox',
      os: 'macOS',
    });
  });

  it('desktop browsers, without mistaking the Chromiums for Chrome', () => {
    expect(
      parseUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
      ),
    ).toEqual({ device: 'computer', browser: 'Chrome', os: 'Windows' });
    expect(
      parseUserAgent(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0',
      ),
    ).toEqual({ device: 'computer', browser: 'Edge', os: 'Windows' });
    expect(
      parseUserAgent(
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 OPR/122.0.0.0',
      ),
    ).toEqual({ device: 'computer', browser: 'Opera', os: 'Linux' });
    expect(
      parseUserAgent('Mozilla/5.0 (X11; Linux x86_64; rv:143.0) Gecko/20100101 Firefox/143.0'),
    ).toEqual({ device: 'computer', browser: 'Firefox', os: 'Linux' });
    expect(
      parseUserAgent(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Safari/605.1.15',
      ),
    ).toEqual({ device: 'computer', browser: 'Safari', os: 'macOS' });
    expect(
      parseUserAgent(
        'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
      ),
    ).toEqual({ device: 'computer', browser: 'Chrome', os: 'ChromeOS' });
  });

  it('mobiles: iOS before macOS and Android before Linux', () => {
    expect(
      parseUserAgent(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1',
      ),
    ).toEqual({ device: 'mobile', browser: 'Safari', os: 'iOS' });
    expect(
      parseUserAgent(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/141.0.0.0 Mobile/15E148 Safari/604.1',
      ),
    ).toEqual({ device: 'mobile', browser: 'Chrome', os: 'iOS' });
    expect(
      parseUserAgent(
        'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
      ),
    ).toEqual({ device: 'mobile', browser: 'Chrome', os: 'Android' });
    expect(
      parseUserAgent(
        'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/28.0 Chrome/130.0.0.0 Mobile Safari/537.36',
      ),
    ).toEqual({ device: 'mobile', browser: 'Samsung Internet', os: 'Android' });
  });

  it('what is not recognised, or missing, is unknown', () => {
    expect(parseUserAgent(null)).toEqual({ device: 'unknown', browser: null, os: null });
    expect(parseUserAgent('')).toEqual({ device: 'unknown', browser: null, os: null });
    expect(parseUserAgent('curl/8.9.1')).toEqual({ device: 'unknown', browser: null, os: null });
  });
});
