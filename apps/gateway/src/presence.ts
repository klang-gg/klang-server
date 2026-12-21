/**
 * Presence: ephemeral, only in Valkey and rebuildable (docs/02-modelo-de-datos.md).
 * If Valkey is emptied, it's lost and comes back by itself as clients heartbeat.
 *
 * There are two different things called "status" and they shouldn't be mixed up:
 *
 *  - `users.status` is the **chosen** status: what the person has decided to appear as
 *    when connected. It lives in Postgres and survives closing the app.
 *  - What's here is the **effective** status: it exists while there's a live session, and
 *    as soon as the last one closes, the person is offline even if their column still
 *    says "online".
 *
 * What the rest of the world sees is what's here. Looking at the column is what made
 * someone keep showing as connected hours after closing the window.
 */
import { RESUME_BUFFER_TTL_SECONDS } from '@klang/protocol';
import {
  activitySchema,
  customStatusSchema,
  liveCustomStatus,
  liveSessionKey,
  presenceKey,
  presenceSessionsKey,
  type Activity,
  type CustomStatus,
  type PresenceStatus,
} from '@klang/shared';

import { sessionOrderKey } from './session-cap.js';
import { valkey } from './valkey.js';

/**
 * Refreshed with every heartbeat; if the client goes quiet, it expires and the user leaves.
 *
 * It's generous on purpose: the heartbeat goes every 41 s and a ten-second network drop
 * shouldn't take anyone off the list.
 */
const PRESENCE_TTL_SECONDS = 120;

/** The hash field with the custom status (Klang 0.0.28; the API's presence.ts reads it too). */
const CUSTOM_STATUS_FIELD = 'customStatus';

/**
 * A connection's Better Auth session, for `gw:live:{sessionId}` (docs/02, the phone's
 * notifications): while it's there, that session's app is open and no notification goes to its
 * phone. `connectionId` is this gateway session's id: closing it only deletes the key if it's
 * still its own (a second connection of the same session, a web tab, may have written it since).
 */
export interface LiveSession {
  readonly authSessionId: string;
  readonly connectionId: string;
}

/** Deletes a key only if it still holds this value (one round trip, atomic). */
const DELETE_IF_MINE =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

function key(userId: bigint): string {
  return presenceKey(userId.toString());
}

/**
 * A person's live sessions, counted across **all** instances.
 *
 * Without this, closing one of two tabs would take them off the online list, and worse:
 * closing a tab served by another instance would never take them off.
 */
function sessionsKey(userId: bigint): string {
  return presenceSessionsKey(userId.toString());
}

/** What is shown to others. Whoever goes invisible shows as offline. */
export function publicStatusOf(status: PresenceStatus): PresenceStatus {
  return status === 'invisible' ? 'offline' : status;
}

export async function setPresence(userId: bigint, status: PresenceStatus): Promise<void> {
  await valkey
    .multi()
    .hset(key(userId), 'status', status, 'since', Date.now().toString())
    .expire(key(userId), PRESENCE_TTL_SECONDS)
    .exec();
}

/**
 * Records the session and returns the effective status to announce.
 *
 * With the person's custom status (Klang 0.0.28, P1), read from Postgres with the READY or the
 * RESUME: the hash is what every announcement, `READY` and members page reads, so announcing it
 * costs no query (docs/03). The hash goes with the last session; the next one puts it back.
 */
export async function addSession(
  userId: bigint,
  sessionId: string,
  status: PresenceStatus,
  customStatus: CustomStatus | null = null,
  live: LiveSession | null = null,
): Promise<void> {
  // The session and the status in one round trip (Klang 0.0.27): they were two in a row.
  const write = valkey
    .multi()
    .sadd(sessionsKey(userId), sessionId)
    .expire(sessionsKey(userId), PRESENCE_TTL_SECONDS)
    .hset(key(userId), 'status', status, 'since', Date.now().toString());
  // Its Better Auth session is open now (the phone's notifications), in the same trip.
  if (live) {
    write.set(liveSessionKey(live.authSessionId), live.connectionId, 'EX', PRESENCE_TTL_SECONDS);
  }
  if (customStatus)
    write.hset(key(userId), CUSTOM_STATUS_FIELD, serializeCustomStatus(customStatus));
  else write.hdel(key(userId), CUSTOM_STATUS_FIELD);
  await write.expire(key(userId), PRESENCE_TTL_SECONDS).exec();
}

/**
 * Removes the session and says whether it was the last one.
 *
 * Only when it was is the presence deleted: with two tabs open, closing one can't leave
 * anyone offline.
 */
export async function removeSession(
  userId: bigint,
  sessionId: string,
  live: LiveSession | null = null,
): Promise<boolean> {
  const write = valkey.multi().srem(sessionsKey(userId), sessionId).scard(sessionsKey(userId));
  // Its Better Auth session no longer has the app open, unless another connection took it.
  if (live) write.eval(DELETE_IF_MINE, 1, liveSessionKey(live.authSessionId), live.connectionId);
  const [, remaining] = (await write.exec()) as [unknown, [Error | null, number]];

  if (remaining[1] > 0) return false;

  await valkey.multi().del(key(userId)).del(sessionsKey(userId)).exec();
  return true;
}

/**
 * With every heartbeat: renews the expiry of the presence and of the sessions, and of their
 * order for the sessions cap (session-cap.ts).
 */
export async function refreshPresence(
  userId: bigint,
  status: PresenceStatus,
  live: LiveSession | null = null,
): Promise<void> {
  const write = valkey
    .multi()
    .hset(key(userId), 'status', status, 'since', Date.now().toString())
    .expire(key(userId), PRESENCE_TTL_SECONDS)
    .expire(sessionsKey(userId), PRESENCE_TTL_SECONDS)
    .expire(sessionOrderKey(userId), RESUME_BUFFER_TTL_SECONDS);
  // Written again, not only renewed: if it expired in a long pause, the app is open again.
  if (live) {
    write.set(liveSessionKey(live.authSessionId), live.connectionId, 'EX', PRESENCE_TTL_SECONDS);
  }
  await write.exec();
}

/**
 * The effective status of several people at once.
 *
 * One request per person would be N+1 against Valkey on every READY; with `pipeline` it's
 * a single round trip.
 */
export async function presenceOf(userIds: readonly bigint[]): Promise<Map<string, PresenceStatus>> {
  const full = await publicPresencesOf(userIds);
  return new Map([...full].map(([id, presence]) => [id, presence.status]));
}

/**
 * Which of these people others see connected (online, idle or busy), in their order: only the
 * status field of each hash, in a single round trip. It's what a server's online members start
 * from (members.ts), over up to ten thousand ids: the game and the custom status aren't read
 * here, only for whoever ends up in the answer.
 */
export async function connectedAmong(userIds: readonly bigint[]): Promise<bigint[]> {
  if (userIds.length === 0) return [];

  const pipeline = valkey.pipeline();
  for (const userId of userIds) pipeline.hget(key(userId), 'status');
  const results = await pipeline.exec();

  return userIds.filter((_, index) => {
    const stored = results?.[index]?.[1];
    return typeof stored === 'string' && publicStatusOf(stored as PresenceStatus) !== 'offline';
  });
}

/** What others see of someone: their effective status, what they're playing and their custom status. */
export interface PublicPresence {
  readonly status: PresenceStatus;
  readonly activity: Activity | null;
  /** Klang 0.0.28 (P1): with the game's rule, none when offline or invisible. */
  readonly customStatus: CustomStatus | null;
}

/**
 * Always with the same keys in the same order: the hash is compared as text
 * (`replaceCustomStatus`), and the same status read from Postgres (jsonb orders the emoji's keys
 * its own way) or from an event must give the same string.
 */
function serializeCustomStatus(status: CustomStatus): string {
  const emoji = status.emoji
    ? {
        ...(status.emoji.id === undefined ? {} : { id: status.emoji.id }),
        name: status.emoji.name,
        ...(status.emoji.animated === true ? { animated: true } : {}),
      }
    : null;
  return JSON.stringify({ text: status.text, emoji, expiresAt: status.expiresAt });
}

/** The stored custom status, if it's still on at `now` (the timer may not have fired yet). */
function parseCustomStatus(value: unknown, now: number): CustomStatus | null {
  if (typeof value !== 'string') return null;
  try {
    const status = customStatusSchema.safeParse(JSON.parse(value));
    return status.success ? liveCustomStatus(status.data, now) : null;
  } catch {
    return null;
  }
}

function parseActivity(value: unknown): Activity | null {
  if (typeof value !== 'string') return null;
  try {
    const activity = activitySchema.safeParse(JSON.parse(value));
    return activity.success ? activity.data : null;
  } catch {
    return null;
  }
}

/**
 * The status and game of several people, in a single round trip. Whoever is invisible (or
 * offline) plays nothing for others, even if the hash keeps it.
 */
export async function publicPresencesOf(
  userIds: readonly bigint[],
): Promise<Map<string, PublicPresence>> {
  if (userIds.length === 0) return new Map();

  const pipeline = valkey.pipeline();
  for (const userId of userIds) {
    pipeline.hmget(key(userId), 'status', 'activity', CUSTOM_STATUS_FIELD);
  }

  const results = await pipeline.exec();
  const presences = new Map<string, PublicPresence>();
  const now = Date.now();

  userIds.forEach((userId, index) => {
    const [stored, activity, customStatus] = (results?.[index]?.[1] ?? []) as (string | null)[];
    const status =
      typeof stored === 'string' ? publicStatusOf(stored as PresenceStatus) : 'offline';
    presences.set(userId.toString(), {
      status,
      activity: status === 'offline' ? null : parseActivity(activity),
      customStatus: status === 'offline' ? null : parseCustomStatus(customStatus, now),
    });
  });

  return presences;
}

/**
 * The game others can see. It lives in the same hash as the status, so it goes with it:
 * when the last session drops, or when it goes completely quiet and expires.
 *
 * It records which session set it (`activitySession`): it's the one of the desktop that has
 * seen it, and if that one closes while others remain (a browser tab), the game goes with
 * it; the tab can't know whether it's still open.
 */
export async function setActivity(
  userId: bigint,
  sessionId: string,
  activity: Activity,
): Promise<boolean> {
  const serialized = JSON.stringify(activity);
  // The desktop sends it again on reconnect: if it's the same, there's nothing to announce.
  const [previous, owner] = await valkey.hmget(key(userId), 'activity', 'activitySession');
  if (previous === serialized && owner === sessionId) return false;
  await valkey
    .multi()
    .hset(key(userId), 'activity', serialized, 'activitySession', sessionId)
    .expire(key(userId), PRESENCE_TTL_SECONDS)
    .exec();
  return true;
}

/**
 * Clears the game if this session set it (or nobody did). Returns whether there was one to
 * clear, so as not to announce what hasn't changed.
 */
export async function clearActivity(userId: bigint, sessionId: string): Promise<boolean> {
  const [activity, owner] = await valkey.hmget(key(userId), 'activity', 'activitySession');
  if (activity === null) return false;
  if (owner !== null && owner !== sessionId) return false;
  await valkey.hdel(key(userId), 'activity', 'activitySession');
  return true;
}

/**
 * Writes the custom status in the hash if it's different from what's there, and only if the
 * person has a live session (the hash exists: otherwise there's nobody to announce and the next
 * session reads it from Postgres). Atomic, so of all the sessions that learn the change (every
 * gateway with one gets the `USER_UPDATE`, or the timer), only the first one announces it.
 */
const REPLACE_CUSTOM_STATUS = `
if redis.call('exists', KEYS[1]) == 0 then return 0 end
local current = redis.call('hget', KEYS[1], ARGV[1])
if ARGV[2] == '' then
  if current == false then return 0 end
  redis.call('hdel', KEYS[1], ARGV[1])
  return 1
end
if current == ARGV[2] then return 0 end
redis.call('hset', KEYS[1], ARGV[1], ARGV[2])
return 1
`;

export async function replaceCustomStatus(
  userId: bigint,
  customStatus: CustomStatus | null,
): Promise<boolean> {
  const changed = await valkey.eval(
    REPLACE_CUSTOM_STATUS,
    1,
    key(userId),
    CUSTOM_STATUS_FIELD,
    customStatus ? serializeCustomStatus(customStatus) : '',
  );
  return changed === 1;
}

/**
 * What a path that sees someone carries besides their status (docs/03, who sees your status):
 * their game and their custom status. A path that doesn't see them gets `offline` with neither
 * (announce.ts). Both follow the same rule, so they travel together.
 */
export interface ShownPresence {
  readonly activity: Activity | null;
  /**
   * Their custom status (Klang 0.0.28, P1). It lives in the same hash as the game and is read in
   * the same round trip (U2); one already expired is none. It goes wherever `activity` goes and is
   * hidden wherever `activity` is: there's nothing to decide per field.
   */
  readonly customStatus: CustomStatus | null;
}

/** Someone's published game and custom status, without looking at their status (the announcer does that). */
export async function shownPresenceOf(userId: bigint): Promise<ShownPresence> {
  const [activity, customStatus] = await valkey.hmget(key(userId), 'activity', CUSTOM_STATUS_FIELD);
  return {
    activity: parseActivity(activity),
    customStatus: parseCustomStatus(customStatus, Date.now()),
  };
}

/** The effective status recorded right now, or null if they have no live session. */
export async function publishedStatus(userId: bigint): Promise<PresenceStatus | null> {
  const status = await valkey.hget(key(userId), 'status');
  return status === null ? null : (status as PresenceStatus);
}

/** Whether a session is still alive on some instance (resuming records it again). */
export async function isSessionAlive(userId: bigint, sessionId: string): Promise<boolean> {
  return (await valkey.sismember(sessionsKey(userId), sessionId)) === 1;
}
