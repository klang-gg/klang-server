import { MessageFlag, fromTimestamp, type Message } from '@klang/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  addPending,
  dismissComponentClick,
  dismissPending,
  dropComponentClick,
  isInteractionRow,
  localRowKey,
  onAutocompleteResult,
  onEphemeralMessage,
  onInteractionDeferred,
  onInteractionFailure,
  onInteractionMessage,
  onInteractionSuccess,
  removeEphemeral,
  rowNonce,
  setComponentClickId,
  showsCommandUse,
  setPendingId,
  startAutocomplete,
  startComponentClick,
  useInteractions,
  withLocalRows,
} from './interactions.js';

const CHANNEL = '500';
const APP = { id: '9', name: 'Dado', iconUrl: null };

function message(id: string, extra: Partial<Message> = {}): Message {
  return {
    id,
    channelId: CHANNEL,
    guildId: '1',
    author: null,
    type: 'default',
    content: id,
    replyToId: null,
    mentionsEveryone: false,
    mentionUserIds: [],
    mentionRoleIds: [],
    flags: 0,
    attachments: [],
    reactions: [],
    embeds: null,
    editedAt: null,
    deletedAt: null,
    createdAt: new Date().toISOString(),
    call: null,
    pinnedAt: null,
    automod: null,
    ...extra,
  };
}

const rows = () => useInteractions.getState().rows[CHANNEL] ?? [];
const pending = (nonce: string) => useInteractions.getState().pending[nonce];
const event = (id: string, nonce: string | null) => ({
  id,
  nonce,
  channelId: CHANNEL,
  applicationId: APP.id,
});

beforeEach(() => {
  vi.useFakeTimers();
  useInteractions.setState({
    pending: {},
    clicks: {},
    ephemeral: {},
    rows: {},
    autocomplete: null,
  });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a command used from this tab', () => {
  it('paints its row at once, and "thinking…" when the bot asks for time', () => {
    addPending({ nonce: 'n1', channelId: CHANNEL, application: APP, command: 'dice' });
    expect(rows()).toHaveLength(1);
    const row = rows()[0];
    expect(row && isInteractionRow(row)).toBe(true);
    expect(row && rowNonce(row)).toBe('n1');
    expect(pending('n1')?.phase).toBe('sending');

    setPendingId('n1', '77');
    onInteractionDeferred({ ...event('77', 'n1'), ephemeral: false });
    expect(pending('n1')).toMatchObject({ id: '77', phase: 'thinking' });
  });

  it('the answer takes the row’s place, and its key, in the same change', () => {
    addPending({ nonce: 'n2', channelId: CHANNEL, application: APP, command: 'dice' });
    setPendingId('n2', '78');
    const answer = message('900', {
      interactionMetadata: { id: '78', type: 2, userId: '3', name: 'dado' },
    });
    onInteractionMessage(answer);
    expect(pending('n2')).toBeUndefined();
    expect(rows()).toHaveLength(0);
    expect(localRowKey(answer)).toBe('interaction:n2');
    // Someone else's command's answer keeps its usual key.
    expect(
      localRowKey(
        message('901', { interactionMetadata: { id: '1', type: 2, userId: '4', name: 'x' } }),
      ),
    ).toBeNull();
  });

  it('an answer that arrives before the POST’s id still takes the row', () => {
    addPending({ nonce: 'n3', channelId: CHANNEL, application: APP, command: 'dice' });
    // The bot is faster than the POST's answer: the success event carries the nonce.
    onInteractionMessage(
      message('902', { interactionMetadata: { id: '79', type: 2, userId: '3', name: 'dado' } }),
    );
    expect(pending('n3')).toBeDefined();
    setPendingId('n3', '79');
    expect(pending('n3')).toBeUndefined();
  });

  it('says the app didn’t respond, until dismissed', () => {
    addPending({ nonce: 'n4', channelId: CHANNEL, application: APP, command: 'dice' });
    onInteractionFailure({ ...event('80', 'n4'), reason: 'timeout' });
    expect(pending('n4')?.phase).toBe('failed');
    dismissPending('n4');
    expect(rows()).toHaveLength(0);
  });

  it('with no sign of life, it fails by itself; a success without a message ends it', () => {
    addPending({ nonce: 'n5', channelId: CHANNEL, application: APP, command: 'dice' });
    vi.advanceTimersByTime(15_000);
    expect(pending('n5')?.phase).toBe('failed');

    // "Thinking…" and then the bot deletes @original without writing: only the success comes.
    addPending({ nonce: 'n6', channelId: CHANNEL, application: APP, command: 'dice' });
    onInteractionDeferred({ ...event('81', 'n6'), ephemeral: false });
    onInteractionSuccess(event('81', 'n6'));
    expect(pending('n6')).toBeUndefined();
    vi.advanceTimersByTime(15_000);
    // Only the first one's failure is left.
    expect(rows().map(rowNonce)).toEqual(['n5']);
  });

  it('ignores the events of another tab’s command', () => {
    addPending({ nonce: 'mine', channelId: CHANNEL, application: APP, command: 'dice' });
    onInteractionDeferred({ ...event('82', 'theirs'), ephemeral: true });
    onInteractionFailure({ ...event('82', 'theirs'), reason: 'failed' });
    expect(pending('mine')?.phase).toBe('sending');
  });
});

describe('a component pressed from this tab (0.0.27)', () => {
  const click = (messageId: string) => useInteractions.getState().clicks[messageId];
  const press = (nonce: string, messageId = '700') => {
    startComponentClick({
      nonce,
      messageId,
      channelId: CHANNEL,
      customId: 'red',
      application: APP,
    });
  };

  it('waits on its message only, and ends with the success (callbacks 6 and 7)', () => {
    press('c1');
    expect(click('700')).toMatchObject({ nonce: 'c1', phase: 'sending', customId: 'red' });
    expect(rows()).toHaveLength(0);
    onInteractionSuccess(event('90', 'c1'));
    expect(click('700')).toBeUndefined();
  });

  it('matches an event without its nonce by the id the POST gave', () => {
    press('c2');
    setComponentClickId('c2', '91');
    onInteractionSuccess(event('91', null));
    expect(click('700')).toBeUndefined();
  });

  it('says the app didn’t respond (or, with no sign of life, after 15 s), until dismissed', () => {
    press('c3');
    onInteractionFailure({ ...event('92', 'c3'), reason: 'timeout' });
    expect(click('700')?.phase).toBe('failed');
    dismissComponentClick('700');
    expect(click('700')).toBeUndefined();

    press('c4', '701');
    vi.advanceTimersByTime(15_000);
    expect(click('701')?.phase).toBe('failed');
  });

  it('“thinking…” (callback 5) gives the controls back and paints the bot’s row', () => {
    press('c5');
    onInteractionDeferred({ ...event('93', 'c5'), ephemeral: false });
    expect(click('700')).toBeUndefined();
    expect(pending('c5')).toMatchObject({ id: '93', phase: 'thinking', application: APP });
    // Its message takes the row's place.
    onInteractionMessage(
      message('903', { interactionMetadata: { id: '93', type: 3, userId: '3', name: '' } }),
    );
    expect(pending('c5')).toBeUndefined();
  });

  it('a refused POST gives the controls back; another tab’s events change nothing', () => {
    press('c6');
    onInteractionFailure({ ...event('94', 'theirs'), reason: 'failed' });
    expect(click('700')?.phase).toBe('sending');
    dropComponentClick('c6');
    expect(click('700')).toBeUndefined();
  });
});

describe('“Ana used /dado” over an answer', () => {
  const used = (type: number) =>
    showsCommandUse({ interactionMetadata: { id: '1', type, userId: '3', name: 'x' } });

  it('only over a command’s answer, never a component’s or a modal’s (0.0.27)', () => {
    expect(used(2)).toBe(true);
    expect(used(4)).toBe(true);
    expect(used(3)).toBe(false);
    expect(used(5)).toBe(false);
    expect(showsCommandUse({})).toBe(false);
  });
});

describe('ephemeral messages', () => {
  const ephemeral = (id: string, extra: Partial<Message> = {}) =>
    message(id, {
      flags: MessageFlag.EPHEMERAL,
      applicationId: APP.id,
      interactionMetadata: { id: '83', type: 2, userId: '3', name: 'dado' },
      ...extra,
    });

  it('the first one takes its row’s place; updated in place; gone when dismissed', () => {
    addPending({ nonce: 'n7', channelId: CHANNEL, application: APP, command: 'dice' });
    const first = ephemeral('950', { nonce: 'n7', content: 'Only for you' });
    onEphemeralMessage(first);
    expect(pending('n7')).toBeUndefined();
    expect(rows().map((row) => row.id)).toEqual(['950']);
    expect(localRowKey(first)).toBe('interaction:n7');

    onEphemeralMessage(ephemeral('950', { content: 'Edited' }));
    expect(rows().map((row) => row.content)).toEqual(['Edited']);

    // A follow-up, then the bot deletes the first one.
    onEphemeralMessage(ephemeral('951'));
    removeEphemeral({ id: '950', channelId: CHANNEL });
    expect(rows().map((row) => row.id)).toEqual(['951']);
    removeEphemeral({ id: '951', channelId: CHANNEL });
    expect(useInteractions.getState().rows[CHANNEL]).toBeUndefined();
  });

  it('go in their place by time among the channel’s messages', () => {
    const now = Date.now();
    const id = (ms: number) => fromTimestamp(now + ms).toString();
    const channel = [message(id(0)), message(id(1000)), message(id(3000))];
    onEphemeralMessage(ephemeral(id(2000)));
    const merged = withLocalRows(channel, rows());
    expect(merged.map((item) => item.id)).toEqual([id(0), id(1000), id(2000), id(3000)]);
    // Without local rows, the same array: nothing to recompute.
    expect(withLocalRows(channel, [])).toBe(channel);
  });
});

describe('autocomplete', () => {
  it('only the latest request’s answer counts', () => {
    startAutocomplete('a1');
    startAutocomplete('a2');
    onAutocompleteResult({
      id: '1',
      nonce: 'a1',
      channelId: CHANNEL,
      choices: [{ name: 'x', value: 'x' }],
    });
    expect(useInteractions.getState().autocomplete).toEqual({ nonce: 'a2', result: 'waiting' });
    onAutocompleteResult({
      id: '2',
      nonce: 'a2',
      channelId: CHANNEL,
      choices: [{ name: 'y', value: 1 }],
    });
    expect(useInteractions.getState().autocomplete?.result).toEqual([{ name: 'y', value: 1 }]);
    startAutocomplete('a3');
    onInteractionFailure({ ...event('3', 'a3'), reason: 'timeout' });
    expect(useInteractions.getState().autocomplete).toEqual({ nonce: 'a3', result: 'failed' });
  });
});
