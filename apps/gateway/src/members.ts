/**
 * `REQUEST_MEMBERS`: the member list, on demand: by pages, by search, who is online and by id.
 *
 * The `READY` doesn't carry members (docs/03): in a ten-thousand-person server they'd be
 * megabytes almost nobody is going to look at. The client asks for them when it opens the
 * list or when it types `@` to mention someone, and gets them in a `GUILD_MEMBERS_CHUNK`.
 *
 * As in the `READY`, here Postgres is queried: it's not the fanout, it's an answer to a
 * concrete request from one session. And it goes **outside** the fanout queue (index.ts):
 * a search in a big server takes milliseconds, and a client asking for them in a loop
 * held up every message of the instance behind it (0.0.22). Here it's bounded three ways:
 * the per-person buckets (`MEMBER_SEARCH` and `MEMBER_PAGES`, rate-limits.ts), a ceiling of
 * queries at once for the whole process (`MAX_IN_FLIGHT`, so the fanout and the READY always
 * find a free connection in the pool of four) with a cap of waiting ones per person, and a
 * time limit for the search in Postgres.
 */
import { and, asc, eq, gt, ilike, inArray, or, schema, sql, type SQL } from '@klang/db';
import {
  MEMBERS_CHUNK_LIMIT,
  ONLINE_MEMBERS_LIMIT,
  type RequestMembersPayload,
  type GuildMembersChunkPayload,
} from '@klang/protocol';
import { DEFAULT_PRESENCE_AUDIENCE, isPresenceVisibleOnPath } from '@klang/shared';

import { db } from './db.js';
import { logger } from './logger.js';
import { connectedAmong, publicPresencesOf } from './presence.js';
import { toPublicUser } from './ready.js';

/** A short search goes to autocomplete: no more than this is needed. */
const QUERY_LIMIT = 20;

/**
 * Member pages being answered at once, in the whole process: two of the pool's four
 * connections (db.ts). The rest wait their turn, up to `MAX_WAITING`; beyond that, the
 * request is dropped (the client gives up after a second, as without network).
 */
const MAX_IN_FLIGHT = 2;
const MAX_WAITING = 200;
/**
 * And per person (all their sessions on this instance): one person's requests can't fill the
 * whole queue and leave everyone else's dropped (the second 0.0.22 review).
 */
export const MAX_WAITING_PER_USER = 4;

/**
 * A search that takes longer is cut off by Postgres and answered empty. It's for the huge
 * server under load, not for the usual case, which takes milliseconds.
 */
export const SEARCH_TIMEOUT_MS = 500;

let inFlight = 0;
const waiting: (() => void)[] = [];
/** How many of `waiting` are each person's. */
const waitingByUser = new Map<string, number>();

/**
 * Runs `work` when there's a free place, or returns null if the queue is full or `owner`
 * already has `MAX_WAITING_PER_USER` waiting.
 */
export async function withMemberSlot<T>(owner: string, work: () => Promise<T>): Promise<T | null> {
  if (inFlight >= MAX_IN_FLIGHT) {
    const mine = waitingByUser.get(owner) ?? 0;
    if (waiting.length >= MAX_WAITING || mine >= MAX_WAITING_PER_USER) return null;
    waitingByUser.set(owner, mine + 1);
    await new Promise<void>((resolve) => {
      waiting.push(resolve);
    });
    // Its turn: it stops counting as waiting.
    const left = (waitingByUser.get(owner) ?? 1) - 1;
    if (left > 0) waitingByUser.set(owner, left);
    else waitingByUser.delete(owner);
  } else {
    inFlight++;
  }
  try {
    return await work();
  } finally {
    // The place goes straight to whoever was waiting, without going through zero.
    const next = waiting.shift();
    if (next) next();
    else inFlight--;
  }
}

/** Postgres cut the query off because of its `statement_timeout`. */
function isTimeout(error: unknown): boolean {
  for (let current: unknown = error; current; current = (current as { cause?: unknown }).cause) {
    if ((current as { code?: unknown }).code === '57014') return true;
  }
  return false;
}

/** What's special in a `LIKE`, escaped: the text is searched as is. */
function escapeLike(text: string): string {
  return text.replaceAll(/[\\%_]/g, (sign) => `\\${sign}`);
}

/**
 * How many of a server's ids are read to know who is online (`online: true`). Above it the
 * request still answers, with the online ones among the first ten thousand, and leaves a
 * warning in the log: the signal to build the index of docs/07 ("Mejora a futuro de U6").
 */
export const ONLINE_SCAN_LIMIT = 10_000;

/** The servers already warned about in this process: once is enough to see it in the log. */
const warnedScans = new Set<bigint>();
const MAX_WARNED_SCANS = 1000;

type GuildKind = (typeof schema.guilds.$inferSelect)['type'];

/**
 * The rows of an answer: the member, their user and who sees their status (R6, by the primary
 * key of `user_settings`), in id order. Every kind of request reads the same thing.
 */
function memberRows(executor: Pick<typeof db, 'select'>, where: SQL | undefined, limit: number) {
  return executor
    .select({
      member: schema.guildMembers,
      user: schema.users,
      audience: schema.userSettings.presenceAudience,
    })
    .from(schema.guildMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.guildMembers.userId))
    .leftJoin(schema.userSettings, eq(schema.userSettings.userId, schema.users.id))
    .where(where)
    .orderBy(asc(schema.guildMembers.userId))
    .limit(limit);
}

type MemberRow = Awaited<ReturnType<typeof memberRows>>[number];

/**
 * An answer to `REQUEST_MEMBERS`, or null if whoever asks isn't in that server.
 *
 * It only answers members: the list of who is inside a server isn't public, and asking
 * about someone else's server can't be a way to find it out. Four kinds (docs/03): a page, a
 * search, who is online (`online`) and some people (`userIds`).
 *
 * Indexes: the page without a search goes by the primary key of `guild_members`
 * (`guild_id`, `user_id`), and so do `online` (all the server's ids, up to
 * `ONLINE_SCAN_LIMIT`) and `userIds`. The search filters by name without its own index, but
 * always within the members of **one** server, which is what bounds the cost; and it can't take
 * more than `SEARCH_TIMEOUT_MS`. An index wouldn't help much: the three names live in two
 * tables, and one on `users` alone would search the whole platform to keep the server's.
 */
export async function memberPage(
  userId: bigint,
  request: RequestMembersPayload,
): Promise<GuildMembersChunkPayload | null> {
  const guildId = BigInt(request.guildId);

  // With the guild's type in the same row: it's the kind of path this page is a snapshot of (R6).
  const [inside] = await db
    .select({ userId: schema.guildMembers.userId, kind: schema.guilds.type })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)))
    .limit(1);
  if (!inside) return null;

  if (request.online === true) return onlineMembers(userId, guildId, inside.kind, request);

  if (request.userIds !== undefined) {
    const ids = [...new Set(request.userIds)].map((id) => BigInt(id));
    const rows = await memberRows(
      db,
      and(eq(schema.guildMembers.guildId, guildId), inArray(schema.guildMembers.userId, ids)),
      ids.length,
    );
    return chunkOf(userId, inside.kind, request, rows, {
      nextCursor: null,
      userIds: request.userIds,
    });
  }

  const limit = request.query
    ? Math.min(request.limit ?? QUERY_LIMIT, QUERY_LIMIT)
    : (request.limit ?? MEMBERS_CHUNK_LIMIT);
  const pattern = request.query ? `${escapeLike(request.query)}%` : null;

  const page = (executor: Pick<typeof db, 'select'>) =>
    memberRows(
      executor,
      and(
        eq(schema.guildMembers.guildId, guildId),
        request.after === undefined
          ? undefined
          : gt(schema.guildMembers.userId, BigInt(request.after)),
        pattern === null
          ? undefined
          : or(
              ilike(schema.users.displayName, pattern),
              ilike(schema.users.username, pattern),
              ilike(schema.guildMembers.nickname, pattern),
            ),
      ),
      limit,
    );

  let rows: MemberRow[];
  if (pattern === null) {
    rows = await page(db);
  } else {
    try {
      rows = await db.transaction(async (tx) => {
        // Raw SQL justified: a session setting, only for this transaction (like the
        // message search in the API).
        await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${String(SEARCH_TIMEOUT_MS)}ms'`));
        return page(tx);
      });
    } catch (error) {
      if (!isTimeout(error)) throw error;
      rows = [];
    }
  }

  const last = rows.at(-1);
  return chunkOf(userId, inside.kind, request, rows, {
    // With a search there's no paging: it's for autocomplete, and twenty is enough.
    nextCursor:
      request.query === undefined && rows.length === limit && last
        ? last.member.userId.toString()
        : null,
  });
}

/**
 * Who is online in a server, as its path shows them (Klang 0.0.32, docs/03): the pages go by id,
 * and whoever was online with a new account fell into the second page and didn't show (nor
 * count) in the "Online" group until scrolling down.
 *
 * All the server's ids by the primary key (up to `ONLINE_SCAN_LIMIT`), their status from Valkey
 * in one round trip, who sees the status of the connected ones (R6: the invisible already come as
 * offline, and whoever hides it on this kind of path stays out; you always see yourself), and the
 * rows of the first `ONLINE_MEMBERS_LIMIT`, as in a page.
 */
async function onlineMembers(
  viewer: bigint,
  guildId: bigint,
  kind: GuildKind,
  request: RequestMembersPayload,
): Promise<GuildMembersChunkPayload> {
  const everyone = await db
    .select({ userId: schema.guildMembers.userId })
    .from(schema.guildMembers)
    .where(eq(schema.guildMembers.guildId, guildId))
    .orderBy(asc(schema.guildMembers.userId))
    .limit(ONLINE_SCAN_LIMIT + 1);
  if (everyone.length > ONLINE_SCAN_LIMIT && !warnedScans.has(guildId)) {
    if (warnedScans.size >= MAX_WARNED_SCANS) warnedScans.clear();
    warnedScans.add(guildId);
    logger.warn(
      { guildId: guildId.toString(), scanned: ONLINE_SCAN_LIMIT },
      'online members: a server above the scan limit (time for the online index, docs/07)',
    );
  }

  const connected = await connectedAmong(
    everyone.slice(0, ONLINE_SCAN_LIMIT).map((row) => row.userId),
  );
  const settings =
    connected.length === 0
      ? []
      : await db
          .select({
            userId: schema.userSettings.userId,
            audience: schema.userSettings.presenceAudience,
          })
          .from(schema.userSettings)
          .where(inArray(schema.userSettings.userId, connected))
          .limit(connected.length);
  const audienceOf = new Map(settings.map((row) => [row.userId, row.audience] as const));
  const shown = connected
    .filter(
      (id) =>
        id === viewer ||
        isPresenceVisibleOnPath(audienceOf.get(id) ?? DEFAULT_PRESENCE_AUDIENCE, kind),
    )
    .slice(0, ONLINE_MEMBERS_LIMIT);

  const rows =
    shown.length === 0
      ? []
      : await memberRows(
          db,
          and(eq(schema.guildMembers.guildId, guildId), inArray(schema.guildMembers.userId, shown)),
          shown.length,
        );
  return chunkOf(viewer, kind, request, rows, { nextCursor: null, online: true });
}

/**
 * The `GUILD_MEMBERS_CHUNK` of some rows: their roles, and their presence as **this guild's path**
 * shows them. In the answer to `online`, whoever went offline between the two reads is left out.
 */
async function chunkOf(
  viewer: bigint,
  kind: GuildKind,
  request: RequestMembersPayload,
  found: readonly MemberRow[],
  answer: {
    readonly nextCursor: string | null;
    readonly online?: true;
    readonly userIds?: readonly string[];
  },
): Promise<GuildMembersChunkPayload> {
  const guildId = BigInt(request.guildId);
  const ids = found.map((row) => row.member.userId);
  const [assignments, published] = await Promise.all([
    ids.length === 0
      ? []
      : db
          .select({ userId: schema.memberRoles.userId, roleId: schema.memberRoles.roleId })
          .from(schema.memberRoles)
          .where(
            and(eq(schema.memberRoles.guildId, guildId), inArray(schema.memberRoles.userId, ids)),
          )
          .limit(ids.length * 100),
    publicPresencesOf(ids),
  ]);

  // A page is a snapshot of **this guild's path** (docs/03, who sees your status): each member as
  // the guild's channel gets them, the real presence or `offline` with nothing, by their setting
  // and the guild's type. Not per viewer: a friend who doesn't see you here sees you through their
  // friend path, which the client keeps apart. You always see yourself.
  const presences = new Map(published);
  for (const row of found) {
    const id = row.member.userId;
    if (id === viewer) continue;
    if (!isPresenceVisibleOnPath(row.audience ?? DEFAULT_PRESENCE_AUDIENCE, kind)) {
      presences.set(id.toString(), { status: 'offline', activity: null, customStatus: null });
    }
  }
  const rows =
    answer.online === true
      ? found.filter(
          (row) => (presences.get(row.member.userId.toString())?.status ?? 'offline') !== 'offline',
        )
      : found;
  if (rows !== found) {
    const kept = new Set(rows.map((row) => row.member.userId.toString()));
    for (const id of presences.keys()) if (!kept.has(id)) presences.delete(id);
  }

  const rolesOf = new Map<string, string[]>();
  for (const row of assignments) {
    const key = row.userId.toString();
    rolesOf.set(key, [...(rolesOf.get(key) ?? []), row.roleId.toString()]);
  }

  return {
    guildId: request.guildId,
    members: rows.map(({ member, user }) => {
      const publicUser = toPublicUser(user);
      // The status that travels is the effective one: the chosen one doesn't know if they closed the window.
      publicUser.status = presences.get(publicUser.id)?.status ?? 'offline';

      return {
        guildId: request.guildId,
        user: publicUser,
        roleIds: rolesOf.get(publicUser.id) ?? [],
        nickname: member.nickname,
        joinedAt: member.joinedAt.toISOString(),
        // For the timed-out icon in the list (docs/04, timeouts). In the past, they no longer are.
        communicationDisabledUntil: member.communicationDisabledUntil?.toISOString() ?? null,
        // Their profile in this server (P3), only when there's one: a page has up to a thousand
        // members and almost none have one. Missing is null, the global one (docs/03).
        ...(member.avatarUrl === null ? {} : { avatarUrl: member.avatarUrl }),
        ...(member.bannerUrl === null ? {} : { bannerUrl: member.bannerUrl }),
        ...(member.bio === null ? {} : { bio: member.bio }),
      };
    }),
    nextCursor: answer.nextCursor,
    query: request.query ?? null,
    nonce: request.nonce ?? null,
    // Which kind it answers (0.0.32): only a page moves the client's cursor.
    ...(answer.online === true ? { online: true as const } : {}),
    ...(answer.userIds === undefined ? {} : { userIds: [...answer.userIds] }),
    activities: [...presences].flatMap(([id, presence]) =>
      presence.activity ? [{ userId: id, ...presence.activity }] : [],
    ),
    // Klang 0.0.28 (P1): their custom statuses, with the game's rule.
    customStatuses: [...presences].flatMap(([id, presence]) =>
      presence.customStatus ? [{ userId: id, ...presence.customStatus }] : [],
    ),
  };
}
