import { describe, expect, it } from 'vitest';

import {
  ALL_PERMISSIONS,
  DEFAULT_EVERYONE_PERMISSIONS,
  Permission,
  canRenameThread,
  computePermissions,
  has,
  threadPermissions,
  type GuildContext,
  type MemberContext,
  type Overwrite,
  type Role,
} from './permissions.js';
import { fromTimestamp } from './snowflake.js';
import {
  THREAD_ACTIVE_MS,
  activeThreadCutoff,
  isThreadActive,
  normalizeThreadName,
  threadNameSchema,
  updateThreadSchema,
} from './threads.js';

/**
 * Public threads (Klang 0.0.24, docs/04, threads). A thread's permissions are its parent
 * channel's, computed with the parent's overwrites and its category's, except writing: tested
 * one case at a time, like the rest of the algorithm (permissions.test.ts).
 */

const makeRole = (id: string, permissions: bigint, position = 1): Role => ({
  id,
  permissions,
  position,
});
const EVERYONE = makeRole('everyone', DEFAULT_EVERYONE_PERMISSIONS, 0);

function guild(extra: Partial<GuildContext> = {}): GuildContext {
  return { type: 'server', ownerId: 'owner', everyoneRole: EVERYONE, ...extra };
}

function member(userId: string, roles: Role[] = []): MemberContext {
  return { userId, roles };
}

function overwrites(entries: Record<string, Overwrite>): ReadonlyMap<string, Overwrite> {
  return new Map(Object.entries(entries));
}

const CREATE = Permission.CREATE_THREADS;
const SEND_IN = Permission.SEND_MESSAGES_IN_THREADS;
const MANAGE = Permission.MANAGE_THREADS;
const SEND = Permission.SEND_MESSAGES;
const OPEN = { locked: false };
const LOCKED = { locked: true };

/** A thread's context: its parent's overwrites (`own`) and its category's. */
function thread(
  state: { locked: boolean },
  own: Record<string, Overwrite> = {},
  category?: Record<string, Overwrite>,
) {
  return {
    overwrites: overwrites(own),
    ...(category === undefined ? {} : { parentOverwrites: overwrites(category) }),
    thread: state,
  };
}

describe('the thread bits', () => {
  it('live in 15, 16 and 32, without clashing with any other', () => {
    expect(CREATE).toBe(1n << 15n);
    expect(SEND_IN).toBe(1n << 16n);
    expect(MANAGE).toBe(1n << 32n);
    for (const bit of [CREATE, SEND_IN, MANAGE]) {
      for (const other of Object.values(Permission).filter((value) => value !== bit)) {
        expect(other & bit).toBe(0n);
      }
      expect(has(ALL_PERMISSIONS, bit)).toBe(true);
    }
  });

  it('a new server @everyone opens threads and writes in them, but does not manage them', () => {
    expect(has(DEFAULT_EVERYONE_PERMISSIONS, CREATE)).toBe(true);
    expect(has(DEFAULT_EVERYONE_PERMISSIONS, SEND_IN)).toBe(true);
    expect(has(DEFAULT_EVERYONE_PERMISSIONS, MANAGE)).toBe(false);
  });
});

describe('a thread permissions are its parent channel ones', () => {
  it('writing comes from SEND_MESSAGES_IN_THREADS, not from SEND_MESSAGES', () => {
    // The channel closed to writing, its threads open (as in Discord).
    const closedChannel = { everyone: { allow: 0n, deny: SEND } };
    const ana = member('ana');
    const inChannel = computePermissions({
      member: ana,
      guild: guild(),
      channel: { overwrites: overwrites(closedChannel) },
    });
    const inThread = computePermissions({
      member: ana,
      guild: guild(),
      channel: thread(OPEN, closedChannel),
    });
    expect(has(inChannel, SEND)).toBe(false);
    expect(has(inThread, SEND)).toBe(true);
    // And the other way round: the channel open, its threads closed.
    const noThreads = computePermissions({
      member: ana,
      guild: guild(),
      channel: thread(OPEN, { everyone: { allow: 0n, deny: SEND_IN } }),
    });
    expect(has(noThreads, Permission.VIEW_CHANNEL)).toBe(true);
    expect(has(noThreads, SEND)).toBe(false);
  });

  it('everything else is the channel result as it is', () => {
    const ana = member('ana');
    const own = { ana: { allow: Permission.MANAGE_MESSAGES, deny: Permission.ATTACH_FILES } };
    const inChannel = computePermissions({
      member: ana,
      guild: guild(),
      channel: { overwrites: overwrites(own) },
    });
    const inThread = computePermissions({
      member: ana,
      guild: guild(),
      channel: thread(OPEN, own),
    });
    expect(inThread & ~SEND).toBe(inChannel & ~SEND);
    expect(has(inThread, Permission.MANAGE_MESSAGES)).toBe(true);
    expect(has(inThread, Permission.ATTACH_FILES)).toBe(false);
  });

  it('whoever cannot see the parent channel gets nothing of its threads', () => {
    const hidden = computePermissions({
      member: member('ana'),
      guild: guild(),
      channel: thread(OPEN, { everyone: { allow: 0n, deny: Permission.VIEW_CHANNEL } }),
    });
    expect(hidden).toBe(0n);
    // A role overwrite on the parent that gives seeing back, gives the thread back.
    const mods = makeRole('mods', 0n);
    const back = computePermissions({
      member: member('ana', [mods]),
      guild: guild(),
      channel: thread(OPEN, {
        everyone: { allow: 0n, deny: Permission.VIEW_CHANNEL },
        mods: { allow: Permission.VIEW_CHANNEL, deny: 0n },
      }),
    });
    expect(has(back, Permission.VIEW_CHANNEL)).toBe(true);
    expect(has(back, SEND)).toBe(true);
  });

  it('inherits the category of its parent: a closed category closes its threads', () => {
    const ana = member('ana');
    const closedCategory = { everyone: { allow: 0n, deny: Permission.VIEW_CHANNEL } };
    expect(
      computePermissions({
        member: ana,
        guild: guild(),
        channel: thread(OPEN, {}, closedCategory),
      }),
    ).toBe(0n);
    // The channel opened inside the closed category opens its threads too.
    const reopened = computePermissions({
      member: ana,
      guild: guild(),
      channel: thread(
        OPEN,
        { everyone: { allow: Permission.VIEW_CHANNEL, deny: 0n } },
        closedCategory,
      ),
    });
    expect(has(reopened, Permission.VIEW_CHANNEL)).toBe(true);
    expect(has(reopened, SEND)).toBe(true);
    // A category that denies writing in threads, unless the channel gives it back.
    const noThreadsCategory = { everyone: { allow: 0n, deny: SEND_IN } };
    const denied = computePermissions({
      member: ana,
      guild: guild(),
      channel: thread(OPEN, {}, noThreadsCategory),
    });
    const givenBack = computePermissions({
      member: ana,
      guild: guild(),
      channel: thread(OPEN, { ana: { allow: SEND_IN, deny: 0n } }, noThreadsCategory),
    });
    expect(has(denied, SEND)).toBe(false);
    expect(has(givenBack, SEND)).toBe(true);
  });

  it('creating threads can be taken away per channel, and given back', () => {
    const ana = member('ana');
    const denied = computePermissions({
      member: ana,
      guild: guild(),
      channel: { overwrites: overwrites({ everyone: { allow: 0n, deny: CREATE } }) },
    });
    expect(has(denied, CREATE)).toBe(false);
    const allowed = computePermissions({
      member: ana,
      guild: guild({ everyoneRole: makeRole('everyone', Permission.VIEW_CHANNEL, 0) }),
      channel: { overwrites: overwrites({ ana: { allow: CREATE, deny: 0n } }) },
    });
    expect(has(allowed, CREATE)).toBe(true);
  });
});

describe('a locked thread', () => {
  const mods = makeRole('mods', MANAGE);

  it('only whoever has MANAGE_THREADS writes', () => {
    expect(
      has(
        computePermissions({ member: member('ana'), guild: guild(), channel: thread(LOCKED) }),
        SEND,
      ),
    ).toBe(false);
    expect(
      has(
        computePermissions({
          member: member('mod', [mods]),
          guild: guild(),
          channel: thread(LOCKED),
        }),
        SEND,
      ),
    ).toBe(true);
  });

  it('MANAGE_THREADS without SEND_MESSAGES_IN_THREADS does not write either', () => {
    const perms = computePermissions({
      member: member('mod', [mods]),
      guild: guild(),
      channel: thread(LOCKED, { everyone: { allow: 0n, deny: SEND_IN } }),
    });
    expect(has(perms, SEND)).toBe(false);
  });

  it('an overwrite on the parent that takes MANAGE_THREADS away takes it in its threads', () => {
    const perms = computePermissions({
      member: member('mod', [mods]),
      guild: guild(),
      channel: thread(LOCKED, { mods: { allow: 0n, deny: MANAGE } }),
    });
    expect(has(perms, MANAGE)).toBe(false);
    expect(has(perms, SEND)).toBe(false);
  });

  it('the owner and ADMINISTRATOR write even in a locked thread of a closed channel', () => {
    const closed = { everyone: { allow: 0n, deny: Permission.VIEW_CHANNEL | SEND_IN } };
    const owner = computePermissions({
      member: member('owner'),
      guild: guild(),
      channel: thread(LOCKED, closed),
    });
    expect(has(owner, SEND)).toBe(true);
    expect(has(owner, MANAGE)).toBe(true);
    const admin = computePermissions({
      member: member('ana', [makeRole('admin', Permission.ADMINISTRATOR)]),
      guild: guild(),
      channel: thread(LOCKED, closed),
    });
    expect(admin).toBe(ALL_PERMISSIONS);
  });
});

describe('someone timed out in a thread', () => {
  const now = 1_000_000;
  const timedOut: MemberContext = {
    userId: 'ana',
    roles: [makeRole('mods', MANAGE | CREATE)],
    timedOutUntil: now + 60_000,
  };

  it('only sees: no writing, opening or managing threads', () => {
    const perms = computePermissions({
      member: timedOut,
      guild: guild(),
      channel: thread(OPEN),
      now,
    });
    expect(perms).toBe(Permission.VIEW_CHANNEL);
  });

  it('gets everything back when it ends', () => {
    const after = computePermissions({
      member: timedOut,
      guild: guild(),
      channel: thread(OPEN),
      now: now + 120_000,
    });
    expect(has(after, SEND)).toBe(true);
    expect(has(after, MANAGE)).toBe(true);
  });

  it('cannot write in a thread of their own open ticket either (it is not the ticket)', () => {
    const perms = computePermissions({
      member: timedOut,
      guild: guild(),
      channel: { ...thread(OPEN), ticketOpenedBy: 'ana' },
      now,
    });
    expect(has(perms, SEND)).toBe(false);
  });
});

describe('threadPermissions and canRenameThread', () => {
  it('threadPermissions only touches SEND_MESSAGES', () => {
    const parent = ALL_PERMISSIONS & ~SEND & ~MANAGE;
    expect(threadPermissions(parent, OPEN)).toBe(parent | SEND);
    expect(threadPermissions(parent, LOCKED)).toBe(parent);
    expect(threadPermissions(SEND, OPEN)).toBe(0n);
  });

  it('renaming: its owner while they can write in it, or MANAGE_THREADS', () => {
    const t = { ownerId: 'ana' };
    expect(canRenameThread(Permission.VIEW_CHANNEL | SEND, t, 'ana')).toBe(true);
    expect(canRenameThread(Permission.VIEW_CHANNEL | SEND, t, 'bea')).toBe(false);
    // Locked or timed out (no SEND_MESSAGES in the thread): its owner no longer renames it.
    expect(canRenameThread(Permission.VIEW_CHANNEL, t, 'ana')).toBe(false);
    expect(canRenameThread(Permission.VIEW_CHANNEL | MANAGE, t, 'bea')).toBe(true);
    expect(canRenameThread(Permission.VIEW_CHANNEL | MANAGE, { ownerId: null }, 'bea')).toBe(true);
    expect(canRenameThread(Permission.VIEW_CHANNEL | SEND, { ownerId: null }, 'ana')).toBe(false);
  });
});

describe('a thread name', () => {
  it('is trimmed, its spaces and line breaks collapsed', () => {
    expect(normalizeThreadName('  Saturday\n\ttournament  ')).toBe('Saturday tournament');
    expect(normalizeThreadName('a\u0000b')).toBe('a b');
  });

  it('goes from 1 to 100 characters, after normalizing', () => {
    expect(threadNameSchema.safeParse('ok').success).toBe(true);
    expect(threadNameSchema.safeParse('   ').success).toBe(false);
    expect(threadNameSchema.safeParse('x'.repeat(100)).success).toBe(true);
    expect(threadNameSchema.safeParse('x'.repeat(101)).success).toBe(false);
    expect(threadNameSchema.parse(` ${'x'.repeat(100)} `)).toHaveLength(100);
  });

  it('a change needs a name or locked', () => {
    expect(updateThreadSchema.safeParse({}).success).toBe(false);
    expect(updateThreadSchema.safeParse({ locked: true }).success).toBe(true);
    expect(updateThreadSchema.parse({ name: ' New ' })).toEqual({ name: 'New' });
  });
});

describe('active or inactive, computed on read', () => {
  const now = Date.UTC(2026, 10, 9, 12);

  it('active while its last activity is less than 7 days old', () => {
    expect(isThreadActive(fromTimestamp(now - 60_000), now)).toBe(true);
    expect(isThreadActive(fromTimestamp(now - THREAD_ACTIVE_MS + 1000), now)).toBe(true);
    expect(isThreadActive(fromTimestamp(now - THREAD_ACTIVE_MS - 1000), now)).toBe(false);
    expect(isThreadActive(null, now)).toBe(false);
  });

  it('the cutoff is the snowflake of 7 days ago, and a new message brings a thread back', () => {
    expect(activeThreadCutoff(now)).toBe(fromTimestamp(now - THREAD_ACTIVE_MS));
    const old = fromTimestamp(now - 8 * 24 * 60 * 60 * 1000);
    expect(isThreadActive(old, now)).toBe(false);
    expect(isThreadActive(old.toString(), now)).toBe(false);
    // Someone writes: `last_message_id` becomes the new message's.
    expect(isThreadActive(fromTimestamp(now), now)).toBe(true);
  });
});
