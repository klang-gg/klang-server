import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MESSAGE_REQUESTS,
  DM_CLOSED_ERROR_CODES,
  botDmClosedReason,
  dmClosedReason,
  dmGoesToRequests,
  type DmRequestContext,
  type DmContext,
  type WhoCanDm,
} from './direct-messages.js';
import { ErrorCode } from './error-codes.js';

const base: DmContext = {
  blocked: false,
  friends: false,
  setting: 'everyone',
  shareServer: false,
  alreadyWroteToYou: false,
};

const SETTINGS: WhoCanDm[] = ['everyone', 'mutual_servers', 'friends'];

describe('dmClosedReason', () => {
  it('by default, anyone can write', () => {
    expect(dmClosedReason(base)).toBeNull();
  });

  it('a block always closes it, even if you are friends or they already wrote to you', () => {
    for (const setting of SETTINGS) {
      expect(
        dmClosedReason({
          ...base,
          setting,
          blocked: true,
          friends: true,
          shareServer: true,
          alreadyWroteToYou: true,
        }),
      ).toBe('blocked');
    }
  });

  it('friends always can', () => {
    for (const setting of SETTINGS) {
      expect(dmClosedReason({ ...base, setting, friends: true })).toBeNull();
    }
  });

  it('"Friends only" closes it to non-friends, even if you share a server', () => {
    expect(dmClosedReason({ ...base, setting: 'friends', shareServer: true })).toBe('friends');
  });

  it('"People you share a server with" allows writing if you share one', () => {
    expect(dmClosedReason({ ...base, setting: 'mutual_servers' })).toBe('mutual_servers');
    expect(dmClosedReason({ ...base, setting: 'mutual_servers', shareServer: true })).toBeNull();
  });

  it('whoever already wrote to you in the DM can be replied to', () => {
    expect(dmClosedReason({ ...base, setting: 'friends', alreadyWroteToYou: true })).toBeNull();
    expect(
      dmClosedReason({ ...base, setting: 'mutual_servers', alreadyWroteToYou: true }),
    ).toBeNull();
  });

  it('each reason has its code', () => {
    expect(DM_CLOSED_ERROR_CODES.blocked).toBe(ErrorCode.BLOCKED_BY_USER);
    expect(DM_CLOSED_ERROR_CODES.friends).toBe(ErrorCode.NOT_FRIENDS);
    expect(DM_CLOSED_ERROR_CODES.mutual_servers).toBe(ErrorCode.NO_MUTUAL_SERVER);
  });
});

describe('a DM with a bot (0.0.25)', () => {
  const bot = { blocked: false, bothBots: false, shareServer: true } as const;

  it('needs a shared server and the person’s setting, both ways', () => {
    expect(botDmClosedReason({ ...bot, setting: 'everyone' })).toBeNull();
    expect(botDmClosedReason({ ...bot, setting: 'mutual_servers' })).toBeNull();
    // `everyone` isn't enough without a shared server: a bot only reaches its servers' people.
    expect(botDmClosedReason({ ...bot, setting: 'everyone', shareServer: false })).toBe(
      'mutual_servers',
    );
    // A bot has no friends: with `friends`, never.
    expect(botDmClosedReason({ ...bot, setting: 'friends' })).toBe('friends');
  });

  it('a block wins, and two bots never talk', () => {
    expect(botDmClosedReason({ ...bot, setting: 'everyone', blocked: true })).toBe('blocked');
    expect(botDmClosedReason({ ...bot, setting: 'everyone', bothBots: true })).toBe('friends');
  });
});

describe('dmGoesToRequests (R2, with Q1 and Q4)', () => {
  const first: DmRequestContext = {
    firstMessage: true,
    friends: false,
    messageRequests: DEFAULT_MESSAGE_REQUESTS,
    setting: 'everyone',
    sharesServerAllowingDms: false,
    sharesServerRefusingDms: false,
  };

  it('on by default (Q4): the first DM of someone who is not your friend goes to Requests', () => {
    expect(DEFAULT_MESSAGE_REQUESTS).toBe(true);
    expect(dmGoesToRequests(first)).toBe(true);
    // Sharing a server doesn't change it: they still aren't your friend.
    expect(dmGoesToRequests({ ...first, sharesServerAllowingDms: true })).toBe(true);
    expect(dmGoesToRequests({ ...first, setting: 'mutual_servers' })).toBe(true);
  });

  it('a friend’s never does', () => {
    expect(dmGoesToRequests({ ...first, friends: true })).toBe(false);
    expect(dmGoesToRequests({ ...first, friends: true, sharesServerRefusingDms: true })).toBe(
      false,
    );
  });

  it('only new DMs (Q4): a DM that already has messages never moves', () => {
    expect(dmGoesToRequests({ ...first, firstMessage: false })).toBe(false);
    expect(
      dmGoesToRequests({
        ...first,
        firstMessage: false,
        messageRequests: false,
        sharesServerRefusingDms: true,
      }),
    ).toBe(false);
  });

  it('turned off, the DM goes to the list…', () => {
    const off = { ...first, messageRequests: false };
    expect(dmGoesToRequests(off)).toBe(false);
    expect(dmGoesToRequests({ ...off, sharesServerAllowingDms: true })).toBe(false);
  });

  it('…except Q1: with "everyone", if their only link is a server where you turned DMs off', () => {
    const off = { ...first, messageRequests: false, sharesServerRefusingDms: true };
    expect(dmGoesToRequests(off)).toBe(true);
    // Another server where you do allow them is a link: to the list.
    expect(dmGoesToRequests({ ...off, sharesServerAllowingDms: true })).toBe(false);
    // With "mutual servers" that server doesn't count and dmClosedReason refuses it before.
    expect(dmClosedReason({ ...base, setting: 'mutual_servers', shareServer: false })).toBe(
      'mutual_servers',
    );
  });
});
