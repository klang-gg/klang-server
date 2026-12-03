import { describe, expect, it } from 'vitest';

import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  notificationPreferencesPatchSchema,
  shouldNotify,
  shouldPlayMessageSound,
  shouldBringToFront,
  showsInNotifications,
  readNotificationPreferences,
  type NotifyContext,
  type SoundContext,
  type NotifyReason,
  type MessageNotifyReason,
  type NotificationPreferences,
} from './notification-preferences.js';
import { NOTIFICATION_TYPES } from './notifications.js';
import { updateSettingsSchema, userSettingsSchema } from './user.js';

const DEFAULTS = readNotificationPreferences({});
const BEHIND: NotifyContext = { windowFocused: false, doNotDisturb: false };

const DM: MessageNotifyReason = { type: 'directMessage', fromFriend: false };
const DM_FROM_FRIEND: MessageNotifyReason = { type: 'directMessage', fromFriend: true };
const GROUP: MessageNotifyReason = { type: 'group' };
const MENTION: MessageNotifyReason = {
  type: 'server',
  directMention: true,
  generalMention: false,
};
const EVERYONE: MessageNotifyReason = {
  type: 'server',
  directMention: false,
  generalMention: true,
};
const BOTH: MessageNotifyReason = { type: 'server', directMention: true, generalMention: true };
const NO_MENTION: MessageNotifyReason = {
  type: 'server',
  directMention: false,
  generalMention: false,
};
const FRIEND_REQUEST: NotifyReason = { type: 'friendRequest' };
const CALL: NotifyReason = { type: 'call' };

const ALL = [DM, DM_FROM_FRIEND, GROUP, MENTION, EVERYONE, BOTH, FRIEND_REQUEST, CALL];

function withPrefs(change: Partial<NotificationPreferences>): NotificationPreferences {
  return { ...DEFAULTS, ...change };
}

describe('notification preferences: reading', () => {
  it('what starts as {} comes out with every default: DMs, groups, mentions, requests and calls', () => {
    expect(DEFAULTS).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
    expect(DEFAULTS).toMatchObject({
      bellMentions: true,
      bellReplies: true,
      bellFriendRequests: true,
      bellFriendAccepts: true,
      desktopEnabled: true,
      desktopSound: true,
      desktopDirectMessages: true,
      desktopDirectMessagesFrom: 'everyone',
      desktopGroups: true,
      desktopMentions: true,
      desktopEveryoneAndRoles: true,
      desktopFriendRequests: true,
      desktopCalls: true,
      desktopCallsBringToFront: true,
    });
  });

  it('what is stored is respected and what is missing is filled in', () => {
    expect(
      readNotificationPreferences({ desktopGroups: false, desktopDirectMessagesFrom: 'friends' }),
    ).toEqual({
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      desktopGroups: false,
      desktopDirectMessagesFrom: 'friends',
    });
  });

  it('what is invalid goes back to its default and it never fails', () => {
    expect(
      readNotificationPreferences({
        desktopCalls: 'no',
        desktopDirectMessagesFrom: 'nadie',
        otra: 1,
      }),
    ).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
    for (const odd of [null, undefined, 3, 'x', []]) {
      expect(readNotificationPreferences(odd)).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
    }
  });

  it('settings from an older API, without the key, come out as defaults', () => {
    const settings = userSettingsSchema.shape.notificationPreferences.parse(undefined);
    expect(settings).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
  });
});

describe('notification preferences: change (PATCH)', () => {
  it('accepts a partial change', () => {
    expect(notificationPreferencesPatchSchema.parse({ desktopCalls: false })).toEqual({
      desktopCalls: false,
    });
    expect(
      updateSettingsSchema.parse({
        notificationPreferences: { desktopDirectMessagesFrom: 'friends' },
      }),
    ).toEqual({ notificationPreferences: { desktopDirectMessagesFrom: 'friends' } });
  });

  it('rejects wrong types and drops keys that do not exist', () => {
    expect(notificationPreferencesPatchSchema.safeParse({ desktopCalls: 'no' }).success).toBe(
      false,
    );
    expect(
      notificationPreferencesPatchSchema.safeParse({ desktopDirectMessagesFrom: 'mutual_servers' })
        .success,
    ).toBe(false);
    expect(notificationPreferencesPatchSchema.parse({ inventada: true })).toEqual({});
  });
});

describe('shouldNotify', () => {
  it('by default notifies of everything that arrives with the window behind', () => {
    for (const reason of ALL) expect(shouldNotify(DEFAULTS, reason, BEHIND)).toBe(true);
  });

  it('in a server, without a mention, never', () => {
    expect(shouldNotify(DEFAULTS, NO_MENTION, BEHIND)).toBe(false);
  });

  it('with the window in front it notifies of nothing', () => {
    const inFront: NotifyContext = { ...BEHIND, windowFocused: true };
    for (const reason of ALL) expect(shouldNotify(DEFAULTS, reason, inFront)).toBe(false);
  });

  it('with "Do not disturb" it notifies of nothing', () => {
    const dnd: NotifyContext = { ...BEHIND, doNotDisturb: true };
    for (const reason of ALL) expect(shouldNotify(DEFAULTS, reason, dnd)).toBe(false);
  });

  it('with the master switch off it notifies of nothing', () => {
    const off = withPrefs({ desktopEnabled: false });
    for (const reason of ALL) expect(shouldNotify(off, reason, BEHIND)).toBe(false);
  });

  it('each type has its switch, and it only turns off its own', () => {
    expect(shouldNotify(withPrefs({ desktopDirectMessages: false }), DM, BEHIND)).toBe(false);
    expect(shouldNotify(withPrefs({ desktopDirectMessages: false }), GROUP, BEHIND)).toBe(true);
    expect(shouldNotify(withPrefs({ desktopGroups: false }), GROUP, BEHIND)).toBe(false);
    expect(shouldNotify(withPrefs({ desktopGroups: false }), DM, BEHIND)).toBe(true);
    expect(shouldNotify(withPrefs({ desktopFriendRequests: false }), FRIEND_REQUEST, BEHIND)).toBe(
      false,
    );
    expect(shouldNotify(withPrefs({ desktopCalls: false }), CALL, BEHIND)).toBe(false);
    expect(shouldNotify(withPrefs({ desktopCalls: false }), DM, BEHIND)).toBe(true);
  });

  it('direct mentions and @everyone or role ones go separately', () => {
    const noDirect = withPrefs({ desktopMentions: false });
    expect(shouldNotify(noDirect, MENTION, BEHIND)).toBe(false);
    expect(shouldNotify(noDirect, EVERYONE, BEHIND)).toBe(true);
    // You and everyone are mentioned: it's enough for one of the two to notify.
    expect(shouldNotify(noDirect, BOTH, BEHIND)).toBe(true);

    const noGeneral = withPrefs({ desktopEveryoneAndRoles: false });
    expect(shouldNotify(noGeneral, EVERYONE, BEHIND)).toBe(false);
    expect(shouldNotify(noGeneral, MENTION, BEHIND)).toBe(true);
    expect(shouldNotify(noGeneral, BOTH, BEHIND)).toBe(true);

    expect(
      shouldNotify(
        withPrefs({ desktopMentions: false, desktopEveryoneAndRoles: false }),
        BOTH,
        BEHIND,
      ),
    ).toBe(false);
  });

  it('"Friends only" silences DMs from non-friends, and nothing else', () => {
    const friendsOnly = withPrefs({ desktopDirectMessagesFrom: 'friends' });
    expect(shouldNotify(friendsOnly, DM, BEHIND)).toBe(false);
    expect(shouldNotify(friendsOnly, DM_FROM_FRIEND, BEHIND)).toBe(true);
    // A group isn't a DM: its own switch decides.
    expect(shouldNotify(friendsOnly, GROUP, BEHIND)).toBe(true);
  });
});

describe('shouldBringToFront', () => {
  it('by default, with the window behind, yes', () => {
    expect(shouldBringToFront(DEFAULTS, BEHIND)).toBe(true);
  });

  it('not if it is already in front, with "Do not disturb" or with the setting off', () => {
    expect(shouldBringToFront(DEFAULTS, { ...BEHIND, windowFocused: true })).toBe(false);
    expect(shouldBringToFront(DEFAULTS, { ...BEHIND, doNotDisturb: true })).toBe(false);
    expect(shouldBringToFront(withPrefs({ desktopCallsBringToFront: false }), BEHIND)).toBe(false);
  });

  it('is separate from notifications: without them, the window is brought anyway', () => {
    expect(
      shouldBringToFront(withPrefs({ desktopEnabled: false, desktopCalls: false }), BEHIND),
    ).toBe(true);
  });
});

describe('showsInNotifications', () => {
  it('by default everything goes in, as before', () => {
    for (const type of NOTIFICATION_TYPES) expect(showsInNotifications(DEFAULTS, type)).toBe(true);
  });

  it('each type is turned off with its own, and only that one', () => {
    const noMentions = withPrefs({ bellMentions: false });
    expect(showsInNotifications(noMentions, 'mention')).toBe(false);
    expect(showsInNotifications(noMentions, 'reply')).toBe(true);
    expect(showsInNotifications(withPrefs({ bellReplies: false }), 'reply')).toBe(false);
    expect(showsInNotifications(withPrefs({ bellFriendRequests: false }), 'friend_request')).toBe(
      false,
    );
    expect(showsInNotifications(withPrefs({ bellFriendRequests: false }), 'friend_accept')).toBe(
      true,
    );
    expect(showsInNotifications(withPrefs({ bellFriendAccepts: false }), 'friend_accept')).toBe(
      false,
    );
  });

  it('staff warnings and what concerns your reports always go in', () => {
    const none = withPrefs({
      bellMentions: false,
      bellReplies: false,
      bellFriendRequests: false,
      bellFriendAccepts: false,
    });
    expect(showsInNotifications(none, 'warning')).toBe(true);
    expect(showsInNotifications(none, 'report_update')).toBe(true);
  });

  it('the bell and the desktop do not mix', () => {
    const noDesktop = withPrefs({ desktopEnabled: false, desktopMentions: false });
    expect(showsInNotifications(noDesktop, 'mention')).toBe(true);
    expect(shouldNotify(withPrefs({ bellMentions: false }), MENTION, BEHIND)).toBe(true);
  });
});

describe('shouldPlayMessageSound', () => {
  const ELSEWHERE: SoundContext = {
    doNotDisturb: false,
    deafened: false,
    soundsHidden: false,
    isViewing: false,
  };
  const MESSAGES: readonly MessageNotifyReason[] = [
    DM,
    DM_FROM_FRIEND,
    GROUP,
    MENTION,
    EVERYONE,
    BOTH,
  ];

  it('by default what would notify sounds: DMs, groups and mentions, even with the window in front', () => {
    for (const reason of MESSAGES)
      expect(shouldPlayMessageSound(DEFAULTS, reason, ELSEWHERE)).toBe(true);
    expect(shouldPlayMessageSound(DEFAULTS, NO_MENTION, ELSEWHERE)).toBe(false);
  });

  it('does not sound in the conversation you are viewing', () => {
    const viewing: SoundContext = { ...ELSEWHERE, isViewing: true };
    for (const reason of MESSAGES)
      expect(shouldPlayMessageSound(DEFAULTS, reason, viewing)).toBe(false);
  });

  it('nor with "Do not disturb", nor deafened, nor with streamer mode hiding the sounds', () => {
    for (const silenced of [
      { ...ELSEWHERE, doNotDisturb: true },
      { ...ELSEWHERE, deafened: true },
      { ...ELSEWHERE, soundsHidden: true },
    ] satisfies SoundContext[]) {
      for (const reason of MESSAGES)
        expect(shouldPlayMessageSound(DEFAULTS, reason, silenced)).toBe(false);
    }
  });

  it('with "Sound for new messages" off, never', () => {
    const noSound = withPrefs({ desktopSound: false });
    for (const reason of MESSAGES)
      expect(shouldPlayMessageSound(noSound, reason, ELSEWHERE)).toBe(false);
  });

  it('is separate from the system notifications: without them, it sounds anyway', () => {
    expect(shouldPlayMessageSound(withPrefs({ desktopEnabled: false }), DM, ELSEWHERE)).toBe(true);
  });

  it('"Notify me about" and "Direct messages from" also apply to the sound', () => {
    expect(shouldPlayMessageSound(withPrefs({ desktopDirectMessages: false }), DM, ELSEWHERE)).toBe(
      false,
    );
    expect(shouldPlayMessageSound(withPrefs({ desktopGroups: false }), GROUP, ELSEWHERE)).toBe(
      false,
    );
    expect(shouldPlayMessageSound(withPrefs({ desktopMentions: false }), MENTION, ELSEWHERE)).toBe(
      false,
    );
    expect(
      shouldPlayMessageSound(withPrefs({ desktopEveryoneAndRoles: false }), EVERYONE, ELSEWHERE),
    ).toBe(false);
    const friendsOnly = withPrefs({ desktopDirectMessagesFrom: 'friends' });
    expect(shouldPlayMessageSound(friendsOnly, DM, ELSEWHERE)).toBe(false);
    expect(shouldPlayMessageSound(friendsOnly, DM_FROM_FRIEND, ELSEWHERE)).toBe(true);
  });
});

describe('muted (docs/03, muting)', () => {
  const ELSEWHERE: SoundContext = {
    doNotDisturb: false,
    deafened: false,
    soundsHidden: false,
    isViewing: false,
  };
  const sounds = (reason: MessageNotifyReason) =>
    shouldPlayMessageSound(DEFAULTS, reason, ELSEWHERE);
  const notifies = (reason: MessageNotifyReason) => shouldNotify(DEFAULTS, reason, BEHIND);

  it('a muted DM or group neither sounds nor notifies for a normal message', () => {
    for (const reason of [
      { ...DM, muted: true },
      { ...DM_FROM_FRIEND, muted: true },
      { ...GROUP, muted: true },
    ] satisfies MessageNotifyReason[]) {
      expect(sounds(reason)).toBe(false);
      expect(notifies(reason)).toBe(false);
    }
  });

  it('but if you are mentioned yourself, yes, with what your preferences say', () => {
    const group: MessageNotifyReason = { ...GROUP, muted: true, directMention: true };
    expect(sounds(group)).toBe(true);
    expect(notifies(group)).toBe(true);
    expect(sounds({ ...DM, muted: true, directMention: true })).toBe(true);
    // Groups turned off stay off, even if you're mentioned.
    expect(shouldPlayMessageSound(withPrefs({ desktopGroups: false }), group, ELSEWHERE)).toBe(
      false,
    );
  });

  it('in a muted server, @everyone stays silent; your name and your roles do not', () => {
    expect(sounds({ ...EVERYONE, muted: true })).toBe(false);
    expect(notifies({ ...EVERYONE, muted: true })).toBe(false);
    expect(sounds({ ...MENTION, muted: true })).toBe(true);
    expect(notifies({ ...MENTION, muted: true })).toBe(true);
    expect(sounds({ ...BOTH, muted: true })).toBe(true);
    const byRole: MessageNotifyReason = { ...EVERYONE, roleMention: true, muted: true };
    expect(sounds(byRole)).toBe(true);
    expect(notifies(byRole)).toBe(true);
    // With "@everyone and roles" off, the role neither.
    expect(
      shouldPlayMessageSound(withPrefs({ desktopEveryoneAndRoles: false }), byRole, ELSEWHERE),
    ).toBe(false);
  });

  it('without a mute, everything as before', () => {
    expect(sounds({ ...EVERYONE, muted: false })).toBe(true);
    expect(sounds({ ...DM, muted: false })).toBe(true);
  });
});
