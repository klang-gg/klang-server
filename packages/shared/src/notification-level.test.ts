import { describe, expect, it } from 'vitest';

import {
  NOTIFICATION_LEVELS,
  levelForMessage,
  notificationLevelRequestSchema,
  readNotificationLevel,
  storedNotificationLevel,
  type NotificationLevel,
} from './notification-level.js';
import {
  readNotificationPreferences,
  shouldNotify,
  shouldPlayMessageSound,
  wantsToKnow,
  type MessageNotifyReason,
  type NotificationPreferences,
  type NotifyContext,
  type SoundContext,
} from './notification-preferences.js';

const DEFAULTS = readNotificationPreferences({});
const BEHIND: NotifyContext = { windowFocused: false, doNotDisturb: false };
const ELSEWHERE: SoundContext = {
  doNotDisturb: false,
  deafened: false,
  soundsHidden: false,
  isViewing: false,
};

/** The kinds of server message, by how they mention you. */
const KINDS = {
  plain: { directMention: false, generalMention: false },
  direct: { directMention: true, generalMention: false },
  everyone: { directMention: false, generalMention: true },
  role: { directMention: false, generalMention: true, roleMention: true },
} as const;
type Kind = keyof typeof KINDS;

function server(kind: Kind, level: NotificationLevel | undefined, muted: boolean) {
  return {
    type: 'server',
    ...KINDS[kind],
    muted,
    ...(level === undefined ? {} : { level }),
  } satisfies MessageNotifyReason;
}

function calls(
  kind: Kind,
  level: NotificationLevel | undefined,
  muted: boolean,
  prefs: NotificationPreferences = DEFAULTS,
): boolean {
  return wantsToKnow(prefs, server(kind, level, muted));
}

describe('notification level: the request and what is stored', () => {
  it('accepts the three levels and nothing else', () => {
    for (const level of NOTIFICATION_LEVELS) {
      expect(notificationLevelRequestSchema.parse({ level })).toEqual({ level });
    }
    for (const body of [{}, { level: null }, { level: 'everything' }, { level: 'all', x: 1 }]) {
      expect(notificationLevelRequestSchema.safeParse(body).success).toBe(false);
    }
  });

  it('"only mentions" is stored as NULL, and NULL reads as "only mentions"', () => {
    expect(storedNotificationLevel('mentions')).toBeNull();
    expect(storedNotificationLevel('all')).toBe('all');
    expect(storedNotificationLevel('nothing')).toBe('nothing');
    expect(readNotificationLevel(null)).toBe('mentions');
    expect(readNotificationLevel(undefined)).toBe('mentions');
    expect(readNotificationLevel('all')).toBe('all');
    expect(readNotificationLevel('nothing')).toBe('nothing');
    expect(readNotificationLevel('mentions')).toBe('mentions');
  });

  it('"all messages" is about what people write: a system notice goes as "only mentions"', () => {
    expect(levelForMessage('all', 'default')).toBe('all');
    expect(levelForMessage('all', 'reply')).toBe('all');
    expect(levelForMessage('all', 'member_join')).toBe('mentions');
    expect(levelForMessage('all', 'pin')).toBe('mentions');
    expect(levelForMessage('all', 'thread_created')).toBe('mentions');
    expect(levelForMessage('nothing', 'member_join')).toBe('nothing');
    expect(levelForMessage('mentions', 'default')).toBe('mentions');
  });
});

describe('notification level: what calls for you (all × muted × kind)', () => {
  it('without a level it is "only mentions", exactly as before', () => {
    for (const kind of Object.keys(KINDS) as Kind[]) {
      for (const muted of [false, true]) {
        expect(calls(kind, undefined, muted)).toBe(calls(kind, 'mentions', muted));
      }
    }
    expect(calls('plain', 'mentions', false)).toBe(false);
    expect(calls('direct', 'mentions', false)).toBe(true);
    expect(calls('everyone', 'mentions', false)).toBe(true);
    expect(calls('everyone', 'mentions', true)).toBe(false);
    expect(calls('role', 'mentions', true)).toBe(true);
  });

  it('"all messages": every message outside a mute', () => {
    for (const kind of Object.keys(KINDS) as Kind[]) {
      expect(calls(kind, 'all', false)).toBe(true);
    }
  });

  it('"all messages" inside a mute: the mute wins, only what is for you calls', () => {
    expect(calls('plain', 'all', true)).toBe(false);
    expect(calls('everyone', 'all', true)).toBe(false);
    expect(calls('direct', 'all', true)).toBe(true);
    expect(calls('role', 'all', true)).toBe(true);
  });

  it('"nothing": not even a mention by name or by role, muted or not', () => {
    for (const kind of Object.keys(KINDS) as Kind[]) {
      for (const muted of [false, true]) {
        expect(calls(kind, 'nothing', muted)).toBe(false);
      }
    }
  });

  it('Settings › Notifications still apply on top', () => {
    const plain = server('plain', 'all', false);
    // The master switch: no system notification, but the sound plays.
    const off = { ...DEFAULTS, desktopEnabled: false };
    expect(shouldNotify(off, plain, BEHIND)).toBe(false);
    expect(shouldPlayMessageSound(off, plain, ELSEWHERE)).toBe(true);
    // The sound switch: no sound, the notification shows.
    const quiet = { ...DEFAULTS, desktopSound: false };
    expect(shouldPlayMessageSound(quiet, plain, ELSEWHERE)).toBe(false);
    expect(shouldNotify(quiet, plain, BEHIND)).toBe(true);
    // Do not disturb, the window in front, the conversation you're viewing: nothing.
    expect(shouldNotify(DEFAULTS, plain, { windowFocused: false, doNotDisturb: true })).toBe(false);
    expect(shouldNotify(DEFAULTS, plain, { windowFocused: true, doNotDisturb: false })).toBe(false);
    expect(shouldPlayMessageSound(DEFAULTS, plain, { ...ELSEWHERE, isViewing: true })).toBe(false);
    // Inside a mute, your mention preferences decide as always.
    const noMentions = { ...DEFAULTS, desktopMentions: false };
    expect(calls('direct', 'all', true, noMentions)).toBe(false);
  });
});
