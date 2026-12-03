/**
 * Someone's presence as the others see it, read from Valkey (the gateway writes it,
 * docs/03). It's the same as the gateway's `publicPresencesOf`: whoever is invisible shows as
 * offline, and offline plays nothing. The game is only in the hash if its owner shows it
 * ("Show what you’re playing"): the gateway decides it when storing it.
 *
 * And what the API itself tells about a presence, when a friendship starts or ends (Klang 0.0.28,
 * R6): the gateway announces by paths, and those two moments change which paths there are.
 */
import { SERVERS_PER_USER_LIMIT, and, eq, inArray, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  DEFAULT_PRESENCE_AUDIENCE,
  activitySchema,
  customStatusSchema,
  isPresenceVisibleOnPath,
  isPresenceVisibleTo,
  liveCustomStatus,
  presenceKey,
  type Activity,
  type CustomStatus,
  type PresenceAudience,
  type PresenceStatus,
} from '@klang/shared';

import { db } from './db.js';
import { valkey } from './valkey.js';

export interface PublicPresence {
  readonly status: PresenceStatus;
  readonly activity: Activity | null;
  /** Their custom status (Klang 0.0.28, P1), with the game's rule: offline has none. */
  readonly customStatus: CustomStatus | null;
}

const STATUSES: ReadonlySet<string> = new Set(['online', 'idle', 'dnd']);

function readActivity(value: string | null | undefined): Activity | null {
  if (typeof value !== 'string') return null;
  try {
    const activity = activitySchema.safeParse(JSON.parse(value));
    return activity.success ? activity.data : null;
  } catch {
    return null;
  }
}

/** The custom status the gateway keeps in the hash (docs/03), if it's still on at `now`. */
function readCustomStatus(value: string | null | undefined, now: number): CustomStatus | null {
  if (typeof value !== 'string') return null;
  try {
    const status = customStatusSchema.safeParse(JSON.parse(value));
    return status.success ? liveCustomStatus(status.data, now) : null;
  } catch {
    return null;
  }
}

/** Several users' presence, in one trip. */
export async function publicPresences(
  userIds: readonly bigint[],
): Promise<Map<string, PublicPresence>> {
  if (userIds.length === 0) return new Map();

  const read = valkey.pipeline();
  for (const userId of userIds) {
    read.hmget(presenceKey(userId.toString()), 'status', 'activity', 'customStatus');
  }
  const results = (await read.exec()) ?? [];
  const now = Date.now();

  return new Map(
    userIds.map((userId, index) => {
      const [state, activity, customStatus] = (results[index]?.[1] ?? []) as (string | null)[];
      // `invisible` (or nothing: no live session) is offline for the others.
      const status: PresenceStatus =
        typeof state === 'string' && STATUSES.has(state) ? (state as PresenceStatus) : 'offline';
      return [
        userId.toString(),
        {
          status,
          activity: status === 'offline' ? null : readActivity(activity),
          customStatus: status === 'offline' ? null : readCustomStatus(customStatus, now),
        },
      ];
    }),
  );
}

/** What travels in a `PRESENCE_UPDATE` (docs/03): status, game and custom status. */
interface PresenceFields {
  readonly status: PresenceStatus;
  readonly activity: Activity | null;
  readonly customStatus: CustomStatus | null;
}

const OFFLINE: PresenceFields = { status: 'offline', activity: null, customStatus: null };

/** The real presence, as a path that sees it gets it. The custom status (P1, U2) goes with the game. */
function fieldsOf(presence: PublicPresence | undefined): PresenceFields {
  return presence ?? OFFLINE;
}

/** Several people's "Who can see your status" (R6), by the primary key of `user_settings`. */
async function audiencesOf(userIds: readonly bigint[]): Promise<Map<string, PresenceAudience>> {
  const rows = await db
    .select({
      userId: schema.userSettings.userId,
      audience: schema.userSettings.presenceAudience,
    })
    .from(schema.userSettings)
    .where(inArray(schema.userSettings.userId, [...userIds]))
    .limit(userIds.length);
  return new Map(rows.map((row) => [row.userId.toString(), row.audience]));
}

/**
 * The guilds two people share, with their type: the paths by which one's presence reaches the
 * other (docs/03). By `guild_members_user_id_idx` (`a`'s guilds) and the primary keys of
 * `guild_members` and `guilds`.
 */
async function sharedGuildsOf(
  a: bigint,
  b: bigint,
): Promise<{ readonly id: bigint; readonly kind: 'server' | 'dm' | 'group' }[]> {
  return db
    .select({ id: schema.guilds.id, kind: schema.guilds.type })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(
      and(
        eq(schema.guildMembers.userId, a),
        inArray(
          schema.guildMembers.guildId,
          db
            .select({ id: schema.guildMembers.guildId })
            .from(schema.guildMembers)
            .where(eq(schema.guildMembers.userId, b)),
        ),
      ),
    )
    .limit(SERVERS_PER_USER_LIMIT + PRIVATE_CHANNELS_CAP);
}

/** At most the DMs and groups the gateway counts (gateway-core's `PRIVATE_CHANNELS_LIMIT`). */
const PRIVATE_CHANNELS_CAP = 200;

/** One `PRESENCE_UPDATE`, ready to publish. */
function presenceEvent(
  subject: bigint,
  guildIds: readonly string[],
  fields: PresenceFields,
): string {
  return JSON.stringify({
    event: GatewayEvent.PRESENCE_UPDATE,
    data: { userId: subject.toString(), guildIds, ...fields },
  });
}

/**
 * Two people have just become friends: each one gets the other's presence through the friend
 * path (`guildIds: []`), which didn't reach them until now if they shared nothing (docs/03,
 * presence for friends). **Computed for that friend** (R6, `isPresenceVisibleTo`): it's a live
 * update, so the client drops what its `READY` said and keeps this one, and with "people in your
 * servers" the friend who shares a server must still see them. What follows comes from the
 * gateway, by paths.
 *
 * `pairs` are `[viewer, subject]`. Two queries (the settings, and the shared guilds only for
 * whoever has `mutual_servers`) and one Valkey read for all of them.
 */
export async function presencesForNewFriends(
  pairs: readonly (readonly [viewer: bigint, subject: bigint])[],
): Promise<Map<string, string>> {
  if (pairs.length === 0) return new Map();
  const subjects = [...new Set(pairs.map(([, subject]) => subject))];
  const [presences, audiences] = await Promise.all([
    publicPresences(subjects),
    audiencesOf(subjects),
  ]);
  const events = new Map<string, string>();
  for (const [viewer, subject] of pairs) {
    const audience = audiences.get(subject.toString()) ?? DEFAULT_PRESENCE_AUDIENCE;
    const sharesServer =
      audience === 'mutual_servers' &&
      (await sharedGuildsOf(viewer, subject)).some((guild) => guild.kind === 'server');
    const visible = isPresenceVisibleTo(audience, { self: false, friends: true, sharesServer });
    events.set(
      `${viewer.toString()}:${subject.toString()}`,
      presenceEvent(subject, [], visible ? fieldsOf(presences.get(subject.toString())) : OFFLINE),
    );
  }
  return events;
}

/**
 * Two people have stopped being friends (unfriended, or one blocked the other): each one's
 * presence is told to the other again, as the paths they still share carry it (docs/03, who sees your status). First the friend path, `offline` and with nothing (a live update: the client drops
 * what its `READY` said, which counted them as friends); then, for each guild they share, what
 * that guild's channel carries now. All to the person's own channel, in one pipeline, before the
 * `RELATIONSHIP_REMOVE` that takes the friend path away.
 *
 * Without this, with "only friends" the other kept you online from their `READY` until reloading,
 * and with "everyone" someone you only share a server with could lose you (the `READY`'s view
 * dropped and that server's path never received).
 */
export async function announceFriendshipEnded(a: bigint, b: bigint): Promise<void> {
  const [presences, audiences, shared] = await Promise.all([
    publicPresences([a, b]),
    audiencesOf([a, b]),
    sharedGuildsOf(a, b),
  ]);
  const batch = valkey.pipeline();
  for (const [subject, viewer] of [
    [a, b],
    [b, a],
  ] as const) {
    const audience = audiences.get(subject.toString()) ?? DEFAULT_PRESENCE_AUDIENCE;
    const real = fieldsOf(presences.get(subject.toString()));
    const channel = `user:${viewer.toString()}`;
    batch.publish(channel, presenceEvent(subject, [], OFFLINE));
    for (const guild of shared) {
      const fields = isPresenceVisibleOnPath(audience, guild.kind) ? real : OFFLINE;
      batch.publish(channel, presenceEvent(subject, [guild.id.toString()], fields));
    }
  }
  await batch.exec();
}
