import { readNotificationPreferences, type NotificationPreferences } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  alertForMessage,
  type NotificationContext,
  type IncomingMessage,
  type MessageAlert,
} from './message-alerts.js';

const DEFAULTS = readNotificationPreferences({});

/** What should happen, typed so that renaming its fields follows here too. */
const outcome = (sound: boolean, notify: boolean, missed: boolean): MessageAlert => ({
  playSound: sound,
  notify,
  missed,
});

/** A DM from Bea reaching Ana, who has Klang in front and another channel open. */
const DM_FROM_BEA: IncomingMessage = {
  channelId: '10',
  type: 'default',
  mine: false,
  reason: { type: 'directMessage', fromFriend: true },
};

const FOCUSED_ON_ANOTHER: NotificationContext = {
  preferences: DEFAULTS,
  doNotDisturb: false,
  deafened: false,
  soundsHidden: false,
  windowFocused: true,
  openChannelId: '20',
  isTabLeader: true,
  canNotify: true,
};

const IN_BACKGROUND: NotificationContext = { ...FOCUSED_ON_ANOTHER, windowFocused: false };

const withPreferences = (change: Partial<NotificationPreferences>): NotificationContext => ({
  ...FOCUSED_ON_ANOTHER,
  preferences: { ...DEFAULTS, ...change },
});

describe('what happens when a message arrives', () => {
  it('with the window in front on another conversation, it sounds and no notification shows (like Discord)', () => {
    expect(alertForMessage(DM_FROM_BEA, FOCUSED_ON_ANOTHER)).toEqual(outcome(true, false, false));
  });

  it('looking at that conversation with the window in front, nothing', () => {
    expect(alertForMessage(DM_FROM_BEA, { ...FOCUSED_ON_ANOTHER, openChannelId: '10' })).toEqual(
      outcome(false, false, false),
    );
  });

  it('with that conversation open but the window in the background, it sounds and notifies', () => {
    expect(alertForMessage(DM_FROM_BEA, { ...IN_BACKGROUND, openChannelId: '10' })).toEqual(
      outcome(true, true, false),
    );
  });

  it('your own (from here or from another session of yours) never', () => {
    expect(alertForMessage({ ...DM_FROM_BEA, mine: true }, IN_BACKGROUND)).toEqual(
      outcome(false, false, false),
    );
  });

  it('the message of a call that starts, neither: the call notifies', () => {
    expect(alertForMessage({ ...DM_FROM_BEA, type: 'call_started' }, IN_BACKGROUND)).toEqual(
      outcome(false, false, false),
    );
  });

  it('a poll’s end notice, neither: it counts as unread but calls for nobody', () => {
    expect(alertForMessage({ ...DM_FROM_BEA, type: 'poll_result' }, IN_BACKGROUND)).toEqual(
      outcome(false, false, false),
    );
    // The same DM, as a person's message, would.
    expect(alertForMessage(DM_FROM_BEA, IN_BACKGROUND)).not.toEqual(outcome(false, false, false));
  });

  it('with "Do not disturb", it neither sounds nor notifies', () => {
    expect(alertForMessage(DM_FROM_BEA, { ...IN_BACKGROUND, doNotDisturb: true })).toEqual(
      outcome(false, false, false),
    );
  });

  it('deafened or with streamer mode hiding the sounds, it does not sound, but notifies', () => {
    const silenced: NotificationContext[] = [
      { ...IN_BACKGROUND, deafened: true },
      { ...IN_BACKGROUND, soundsHidden: true },
    ];
    for (const now of silenced) {
      expect(alertForMessage(DM_FROM_BEA, now)).toEqual(outcome(false, true, false));
    }
  });

  it('with "Sound for new messages" off it does not sound; notifications go on', () => {
    expect(
      alertForMessage(DM_FROM_BEA, {
        ...IN_BACKGROUND,
        preferences: { ...DEFAULTS, desktopSound: false },
      }),
    ).toEqual(outcome(false, true, false));
    expect(alertForMessage(DM_FROM_BEA, withPreferences({ desktopSound: false })).playSound).toBe(
      false,
    );
  });

  it('with notifications off, it sounds anyway and does not notify', () => {
    expect(
      alertForMessage(DM_FROM_BEA, {
        ...IN_BACKGROUND,
        preferences: { ...DEFAULTS, desktopEnabled: false },
      }),
    ).toEqual(outcome(true, false, false));
  });

  it('what you have off in "Notify me about" neither sounds nor notifies', () => {
    const withoutDms: NotificationContext = {
      ...IN_BACKGROUND,
      preferences: { ...DEFAULTS, desktopDirectMessages: false },
    };
    expect(alertForMessage(DM_FROM_BEA, withoutDms)).toEqual(outcome(false, false, false));
    // In a server, without a mention, nothing.
    const inChannel: IncomingMessage = {
      channelId: '30',
      type: 'default',
      mine: false,
      reason: { type: 'server', directMention: false, generalMention: false },
    };
    expect(alertForMessage(inChannel, IN_BACKGROUND)).toEqual(outcome(false, false, false));
    // With a mention, yes.
    const mention: IncomingMessage = {
      ...inChannel,
      reason: { type: 'server', directMention: true, generalMention: false },
    };
    expect(alertForMessage(mention, IN_BACKGROUND)).toEqual(outcome(true, true, false));
  });

  it('in a tab that is not the one that notifies, nothing: the other one sounds and notifies', () => {
    expect(alertForMessage(DM_FROM_BEA, { ...IN_BACKGROUND, isTabLeader: false })).toEqual(
      outcome(false, false, false),
    );
  });

  it('in the browser without permission it sounds, and the notification that would have shown is noted as missed', () => {
    expect(alertForMessage(DM_FROM_BEA, { ...IN_BACKGROUND, canNotify: false })).toEqual(
      outcome(true, false, true),
    );
    // In front it wouldn't have notified: nothing was missed.
    expect(alertForMessage(DM_FROM_BEA, { ...FOCUSED_ON_ANOTHER, canNotify: false }).missed).toBe(
      false,
    );
  });
});
