import { MODIFIED_CLIENT_SIGNALS, type ModifiedClientSignal } from '@klang/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CHECK_TIMES_MS,
  SIGNAL_DETECTORS,
  seenSignals,
  watchSignals,
  type PageEnvironment,
} from './modified-client.js';

/**
 * The modified-copy detector (lib/modified-client.ts) on a fake page: a window with the
 * browser's functions (Node's are native, like Chromium's) and a document that only knows how
 * to search by id.
 */

/** An `RTCRtpSender`, a `Response` and a `mediaDevices` with truly native functions. */
function natives() {
  // `Math.max` and company are native: they serve as "the browser's".
  return {
    JSON: { parse: JSON.parse },
    Response: { prototype: { json: Math.max } },
    RTCRtpSender: { prototype: { setParameters: Math.min } },
    navigator: { mediaDevices: { getDisplayMedia: Math.abs } },
  };
}

function page(
  options: {
    global?: Record<string, unknown>;
    elements?: Record<string, string>;
    desktop?: boolean;
  } = {},
): PageEnvironment {
  const elements = options.elements ?? {};
  return {
    global: { ...natives(), ...options.global },
    document: {
      getElementById: (id) => {
        const tagName = elements[id];
        return tagName === undefined ? null : { tagName };
      },
    },
    desktop: options.desktop ?? false,
  };
}

/** What the crack would do: wrap the usual function with one of its own. */
function wrap<T extends (...args: never[]) => unknown>(original: T) {
  return function wrapped(this: unknown, ...args: Parameters<T>) {
    return original.apply(this, args);
  };
}

describe('the signals of a modified copy', () => {
  it('are those of the closed list from @klang/shared, all of them and in their order', () => {
    expect(SIGNAL_DETECTORS.map((s) => s.name)).toEqual([...MODIFIED_CLIENT_SIGNALS]);
  });

  it('on a normal page none shows, neither in the browser nor on desktop', () => {
    expect(seenSignals(page())).toEqual([]);
    expect(seenSignals(page({ desktop: true }))).toEqual([]);
  });

  it('the page marks count in the browser and on desktop', () => {
    const marked = {
      global: { __KLANGCORD_FULL_PRO__: true },
      elements: { 'klangcord-pill': 'DIV', 'klangcord-theme': 'STYLE' },
    };
    const expected: ModifiedClientSignal[] = [
      'klangcord_flag',
      'klangcord_pill',
      'klangcord_theme',
    ];
    expect(seenSignals(page(marked))).toEqual(expected);
    expect(seenSignals(page({ ...marked, desktop: true }))).toEqual(expected);
  });

  it('the `window` mark has to be `true`, and the theme, a `<style>`', () => {
    expect(seenSignals(page({ global: { __KLANGCORD_FULL_PRO__: 'true' } }))).toEqual([]);
    expect(seenSignals(page({ global: { __KLANGCORD_FULL_PRO__: 1 } }))).toEqual([]);
    expect(seenSignals(page({ elements: { 'klangcord-theme': 'DIV' } }))).toEqual([]);
    // With the `tagName` in lowercase (an XHTML document) it counts too.
    expect(seenSignals(page({ elements: { 'klangcord-theme': 'style' } }))).toEqual([
      'klangcord_theme',
    ]);
  });

  it('replaced functions only count in the desktop app', () => {
    const base = natives();
    const replaced = {
      JSON: { parse: wrap(JSON.parse) },
      Response: { prototype: { json: wrap(base.Response.prototype.json) } },
      RTCRtpSender: { prototype: { setParameters: wrap(Math.min) } },
      navigator: { mediaDevices: { getDisplayMedia: wrap(Math.abs) } },
    };
    // In the browser, an extension can wrap them: they say nothing.
    expect(seenSignals(page({ global: replaced }))).toEqual([]);
    expect(seenSignals(page({ global: replaced, desktop: true }))).toEqual([
      'json_parse_patched',
      'response_json_patched',
      'rtc_set_parameters_patched',
      'get_display_media_patched',
    ]);
  });

  it('an arrow-shaped or bound function is also seen (or not) as it should', () => {
    const arrow = { JSON: { parse: (text: string) => JSON.parse(text) as unknown } };
    expect(seenSignals(page({ global: arrow, desktop: true }))).toEqual(['json_parse_patched']);
    // One bound to the native one prints as native: it can't be told apart and isn't accused.
    const bound = { JSON: { parse: JSON.parse.bind(JSON) } };
    expect(seenSignals(page({ global: bound, desktop: true }))).toEqual([]);
  });

  it('what does not exist (a browser without WebRTC) or fails when checked does not count', () => {
    const nothing = {
      JSON: undefined,
      Response: undefined,
      RTCRtpSender: undefined,
      navigator: {},
    };
    expect(seenSignals(page({ global: nothing, desktop: true }))).toEqual([]);

    const trapped: Record<string, unknown> = { ...natives() };
    Object.defineProperty(trapped, '__KLANGCORD_FULL_PRO__', {
      get() {
        throw new Error('do not look');
      },
    });
    const environment = page({ desktop: true });
    expect(seenSignals({ ...environment, global: trapped })).toEqual([]);
  });

  it('changing `Function.prototype.toString` afterwards hides nothing', () => {
    const wrapped = wrap(JSON.parse);
    const toString = Object.getOwnPropertyDescriptor(Function.prototype, 'toString');
    const original = toString?.value as (this: unknown) => string;
    Object.defineProperty(Function.prototype, 'toString', {
      configurable: true,
      writable: true,
      value: function (this: unknown) {
        return this === wrapped ? 'function parse() { [native code] }' : original.call(this);
      },
    });
    try {
      expect(seenSignals(page({ global: { JSON: { parse: wrapped } }, desktop: true }))).toEqual([
        'json_parse_patched',
      ]);
    } finally {
      if (toString) Object.defineProperty(Function.prototype, 'toString', toString);
    }
  });
});

describe('watching the page', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('checks at each moment until something shows, notifies once and stops checking', () => {
    const elements: Record<string, string> = {};
    const global: Record<string, unknown> = {};
    let checks = 0;
    const environment = () => {
      checks++;
      return page({ global, elements });
    };
    const seen: ModifiedClientSignal[][] = [];
    watchSignals(environment, (signals) => seen.push(signals));

    // The first check, at 2 s: nothing yet.
    vi.advanceTimersByTime(CHECK_TIMES_MS[0]);
    expect(checks).toBe(1);
    expect(seen).toEqual([]);

    // The pill and the mark show up: at the next check both are seen.
    elements['klangcord-pill'] = 'DIV';
    global['__KLANGCORD_FULL_PRO__'] = true;
    vi.advanceTimersByTime(CHECK_TIMES_MS[1] - CHECK_TIMES_MS[0]);
    expect(seen).toEqual([['klangcord_flag', 'klangcord_pill']]);

    // And it doesn't check or notify again.
    vi.advanceTimersByTime(10 * 60_000);
    expect(checks).toBe(2);
    expect(seen).toHaveLength(1);
  });

  it('with nothing, it checks up to five minutes and does not notify', () => {
    let checks = 0;
    const onSeen = vi.fn();
    watchSignals(() => {
      checks++;
      return page({ desktop: true });
    }, onSeen);
    vi.advanceTimersByTime(60 * 60_000);
    expect(checks).toBe(CHECK_TIMES_MS.length);
    expect(CHECK_TIMES_MS.at(-1)).toBe(5 * 60_000);
    expect(onSeen).not.toHaveBeenCalled();
  });

  it('checking can be stopped', () => {
    const onSeen = vi.fn();
    const stop = watchSignals(() => page({ global: { __KLANGCORD_FULL_PRO__: true } }), onSeen);
    stop();
    vi.advanceTimersByTime(60 * 60_000);
    expect(onSeen).not.toHaveBeenCalled();
  });
});
