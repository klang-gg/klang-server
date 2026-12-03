import { describe, expect, it } from 'vitest';

import {
  createTabLeaderElection,
  tabLeaderChannel,
  type TabLeaderChannel,
  type TabLeaderElection,
  type TabLeaderMessage,
} from './tab-leader.js';

/**
 * A fake `BroadcastChannel`: what one tab sends reaches the others (not itself), in order and
 * immediately. The real one is asynchronous, but the order is the same.
 */
function browser() {
  const channels: TestChannel[] = [];
  class TestChannel implements TabLeaderChannel {
    onmessage: ((event: { readonly data: unknown }) => void) | null = null;
    closed = false;
    constructor() {
      channels.push(this);
    }
    postMessage(message: TabLeaderMessage): void {
      for (const other of channels) {
        if (other !== this && !other.closed) other.onmessage?.({ data: message });
      }
    }
    close(): void {
      this.closed = true;
    }
  }
  let clock = 1_000;
  const open = (id: string, inFront: boolean): TabLeaderElection => {
    clock += 10;
    return createTabLeaderElection({
      channel: new TestChannel(),
      id,
      now: () => clock,
      inFrontOnOpen: inFront,
    });
  };
  const advance = (ms: number) => {
    clock += ms;
  };
  return { open, advance };
}

/** Which of the tabs would notify now: it always has to be one. */
const notifying = (tabs: Record<string, TabLeaderElection>) =>
  Object.entries(tabs)
    .filter(([, p]) => p.isTabLeader())
    .map(([name]) => name);

describe('with several tabs, one notifies', () => {
  it('alone, it notifies even if it has never been in front', () => {
    const { open } = browser();
    expect(open('a', false).isTabLeader()).toBe(true);
  });

  it('without a channel (desktop, an old browser), each on its own', () => {
    const alone = createTabLeaderElection({
      channel: null,
      id: 'a',
      now: () => 0,
      inFrontOnOpen: false,
    });
    expect(alone.isTabLeader()).toBe(true);
  });

  it('the one with the focus notifies, which is the last one that came to the front', () => {
    const { open, advance } = browser();
    const a = open('a', true);
    const b = open('b', true);
    expect(notifying({ a, b })).toEqual(['b']);
    advance(100);
    a.cameToFront();
    expect(notifying({ a, b })).toEqual(['a']);
  });

  it('a tab opened in the background does not take the notifications of the one you are looking at', () => {
    const { open, advance } = browser();
    const a = open('a', true);
    advance(100);
    // With the mouse wheel: it opens without coming to the front.
    const b = open('b', false);
    expect(notifying({ a, b })).toEqual(['a']);
    advance(100);
    b.cameToFront();
    expect(notifying({ a, b })).toEqual(['b']);
  });

  it('with the focus on another app, the last one that was in front keeps notifying', () => {
    const { open, advance } = browser();
    const a = open('a', true);
    const b = open('b', true);
    advance(100);
    a.cameToFront();
    // You go to something else: none gains the focus, and a is still the last one.
    advance(60_000);
    expect(notifying({ a, b })).toEqual(['a']);
  });

  it('when the notifying one closes, it passes to the previous one', () => {
    const { open, advance } = browser();
    const a = open('a', true);
    advance(100);
    const b = open('b', true);
    const c = open('c', false);
    expect(notifying({ a, b, c })).toEqual(['b']);
    b.leave();
    expect(notifying({ a, c })).toEqual(['a']);
  });

  it('if none has been in front, they agree on a single one', () => {
    const { open } = browser();
    const tabs = { a: open('a', false), b: open('b', false), c: open('c', false) };
    expect(notifying(tabs)).toHaveLength(1);
  });

  it('what is not theirs in the channel does not confuse it', () => {
    const channel: TabLeaderChannel = {
      onmessage: null,
      postMessage: () => undefined,
      close: () => undefined,
    };
    const a = createTabLeaderElection({ channel, id: 'a', now: () => 5, inFrontOnOpen: true });
    channel.onmessage?.({ data: 'hola' });
    channel.onmessage?.({ data: { kind: 'other', id: 'b', at: 99 } });
    channel.onmessage?.({ data: null });
    expect(a.isTabLeader()).toBe(true);
  });
});

describe('the channel', () => {
  it('is only `klang:tab-leader`: the Spanish one of 0.0.19 is no longer opened (0.0.21)', () => {
    const opened: string[] = [];
    tabLeaderChannel((name) => {
      opened.push(name);
      return { postMessage: () => undefined, onmessage: null, close: () => undefined };
    });
    expect(opened).toEqual(['klang:tab-leader']);
  });
});
