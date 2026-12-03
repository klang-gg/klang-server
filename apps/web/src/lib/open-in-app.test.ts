import { describe, expect, it } from 'vitest';

import { canOfferApp, triesAutomatically, type BrowserInfo } from './open-in-app.js';

const CHROME_WINDOWS: BrowserInfo = {
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
  userAgentData: {
    brands: [{ brand: 'Chromium' }, { brand: 'Google Chrome' }, { brand: 'Not?A_Brand' }],
    mobile: false,
  },
};
const FIREFOX_LINUX: BrowserInfo = {
  userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:143.0) Gecko/20100101 Firefox/143.0',
};
const SAFARI_MAC: BrowserInfo = {
  userAgent:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
};
const CHROME_ANDROID: BrowserInfo = {
  userAgent:
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
  userAgentData: { brands: [{ brand: 'Chromium' }], mobile: true },
};
const IPHONE: BrowserInfo = {
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
};

describe('opening an invite in the app', () => {
  it('it is offered on a computer, outside the app', () => {
    expect(canOfferApp(CHROME_WINDOWS, false, false)).toBe(true);
    expect(canOfferApp(FIREFOX_LINUX, false, false)).toBe(true);
    expect(canOfferApp(SAFARI_MAC, false, false)).toBe(true);
  });

  it('it is not offered inside the app itself nor on mobile', () => {
    expect(canOfferApp(CHROME_WINDOWS, false, true)).toBe(false);
    expect(canOfferApp(CHROME_ANDROID, true, false)).toBe(false);
    expect(canOfferApp(IPHONE, true, false)).toBe(false);
    // Today's iPad says it's a Mac; the touch screen gives it away.
    expect(canOfferApp(SAFARI_MAC, true, false)).toBe(false);
  });

  it('it is only tried by itself in Chromium, where a scheme without an app does nothing', () => {
    expect(triesAutomatically(CHROME_WINDOWS)).toBe(true);
    expect(triesAutomatically(FIREFOX_LINUX)).toBe(false);
    expect(triesAutomatically(SAFARI_MAC)).toBe(false);
  });
});
