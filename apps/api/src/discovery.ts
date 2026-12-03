/**
 * Discovery: the servers you can see without being inside (docs/00; docs/02, discovery).
 *
 * Who shows up is decided by a single condition (`listedInDiscovery`), the same for the
 * list, for joining without an invite and for reporting without being inside: if one of
 * the three used another, you could join a server that isn't listed, or report one nobody
 * sees.
 *
 * **The list is cached**, because it's the hottest thing there is without a session:
 * every visit to /discover asks for it. Each combination of search, category, order and
 * cursor is stored for a minute in Valkey, under a generation (`discovery:generation`)
 * that goes up when something changes what really shows up (a server opts in or out, the
 * staff hides or features one): that way there's no need to find and delete keys, they're
 * left to expire. What doesn't change who shows up (a name, the members, who's online) is
 * seen within the minute, like in an invite's preview.
 */
import {
  and,
  desc,
  eq,
  gte,
  ilike,
  isNotNull,
  isNull,
  lt,
  notExists,
  notInArray,
  or,
  schema,
  sql,
  ne,
} from '@klang/db';
import type { SQL } from '@klang/db';
import {
  ErrorCode,
  DISCOVERY_MAX_FEATURED,
  DISCOVERY_MIN_MEMBERS,
  DISCOVERY_PAGE_SIZE,
  getEntitlements,
  type DiscoverySettings,
  type DiscoveryListQuery,
  type DiscoveryHiddenReason,
  type DiscoveryPage,
  type DiscoveryServer,
  type UpdateDiscoveryInput,
} from '@klang/shared';

import { isBanned } from './bans.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import { onlineCountIn } from './online-count.js';
import { assertCanJoin } from './raid-protection.js';
import { assertRoomForAnotherServer } from './servers.js';
import { isGuildSuspended } from './validity.js';
import { valkey } from './valkey.js';

const GENERATION = 'discovery:generation';
const CACHE_SECONDS = 60;

type GuildRow = typeof schema.guilds.$inferSelect;

/** Something changed who shows up: the cached lists are no longer valid. */
export async function invalidateDiscovery(): Promise<void> {
  await valkey.incr(GENERATION);
}

const g = schema.guilds;

/** It has some adult channel: then it doesn't show up (docs/02). */
const withAdultChannel = db
  .select({ one: sql`1` })
  .from(schema.channels)
  .where(
    and(
      eq(schema.channels.guildId, g.id),
      ne(schema.channels.type, 'thread'),
      eq(schema.channels.nsfw, true),
    ),
  );

/** Suspended by the staff (the same sanction `isGuildSuspended` checks, in SQL). */
const suspended = db
  .select({ one: sql`1` })
  .from(schema.platformSanctions)
  .where(
    and(
      eq(schema.platformSanctions.guildId, g.id),
      eq(schema.platformSanctions.type, 'guild_suspension'),
      isNull(schema.platformSanctions.revokedAt),
    ),
  );

/**
 * The guests (anonymous accounts) inside the server. They don't count towards the minimum
 * (docs/02, discovery): joining as a guest costs nothing, and with them an empty server
 * reached 10 in a minute. Nor do bots (0.0.25): up to 25 per server and 10 applications per
 * developer, a single person filled the minimum with their own (docs/09, the 0.0.25 review).
 * They're counted over the PK of `guild_members` and that of `users`; they're few, because
 * creating guests is capped per IP and per hour, and bots per server.
 */
const notPeople = or(eq(schema.users.isAnonymous, true), eq(schema.users.bot, true));

const guestsInside = db
  .select({ n: sql<number>`count(*)::int` })
  .from(schema.guildMembers)
  .innerJoin(schema.users, eq(schema.users.id, schema.guildMembers.userId))
  .where(and(eq(schema.guildMembers.guildId, g.id), notPeople));

/** A server's guests and bots, to explain to its owner why it doesn't show up. */
async function guestsIn(guildId: bigint): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.guildMembers)
    .innerJoin(schema.users, eq(schema.users.id, schema.guildMembers.userId))
    .where(and(eq(schema.guildMembers.guildId, guildId), notPeople));
  return row?.n ?? 0;
}

/**
 * The condition for showing up in Discovery. `discoverable` and `discovery_hidden_at IS
 * NULL` go as they are so Postgres uses the partial index, which has that same predicate.
 */
export function listedInDiscovery(): SQL {
  return (
    and(
      eq(g.type, 'server'),
      eq(g.discoverable, true),
      isNull(g.discoveryHiddenAt),
      isNotNull(g.discoveryDescription),
      isNotNull(g.discoveryCategory),
      // Featured ones have been looked at by the staff, which is what the minimum tries to
      // make up for. The minimum is of members with an account: first the total (cheap, in
      // the row), and only if it's reached are the guests subtracted.
      or(
        and(
          gte(g.memberCount, DISCOVERY_MIN_MEMBERS),
          sql`${g.memberCount} - (${guestsInside}) >= ${DISCOVERY_MIN_MEMBERS}`,
        ),
        isNotNull(g.discoveryFeaturedAt),
      ),
      notExists(withAdultChannel),
      notExists(suspended),
    ) ?? sql`true`
  );
}

/** The server's latest message: the "activity" order (docs/02, discovery). */
const activity = sql<string>`coalesce((select max(${schema.channels.lastMessageId}) from ${schema.channels} where ${schema.channels.guildId} = ${g.id} and ${schema.channels.type} <> 'thread'), 0)`;

async function toCards(rows: readonly GuildRow[]): Promise<DiscoveryServer[]> {
  const online = await Promise.all(rows.map((row) => onlineCountIn(row.id)));
  return rows.map((row, i) => ({
    id: row.id.toString(),
    name: row.name ?? '',
    iconUrl: row.iconUrl,
    // Like in an invite: without the tier that allows it, the banner is kept but not shown.
    bannerUrl: getEntitlements(row).guildBanner ? row.bannerUrl : null,
    description: row.discoveryDescription ?? '',
    // The condition for showing up requires a category: here it's never null.
    category: row.discoveryCategory ?? 'community',
    tags: row.discoveryTags,
    memberCount: row.memberCount,
    onlineCount: online[i] ?? 0,
    featured: row.discoveryFeaturedAt !== null,
  }));
}

/** `%text%` for ILIKE, with its wildcards escaped. */
function pattern(q: string): string {
  return `%${q.replace(/[%_\\]/g, '\\$&')}%`;
}

async function computePage(query: DiscoveryListQuery): Promise<DiscoveryPage> {
  const noFilters = query.q === undefined && query.category === undefined;
  const firstPage = query.cursor === undefined;

  // Without filters, the featured ones that fit on top go separately and aren't repeated in
  // the list. Only those: a featured one that no longer fits (the ninth) shows up in the
  // list like the rest; if the list removed them all, it wouldn't show up anywhere. They're
  // read on every page to remove them from the following ones too.
  const featured = noFilters
    ? await db
        .select()
        .from(g)
        .where(and(listedInDiscovery(), isNotNull(g.discoveryFeaturedAt)))
        .orderBy(g.discoveryFeaturedAt, g.id)
        .limit(DISCOVERY_MAX_FEATURED)
    : [];

  const [cursorValue, cursorId] = (query.cursor ?? '').split('.');
  const byMembers = query.sort === 'members';
  const key = byMembers ? g.memberCount : activity;

  const after: SQL | undefined =
    cursorValue === undefined || cursorId === undefined || query.cursor === undefined
      ? undefined
      : or(
          byMembers
            ? lt(g.memberCount, Number(cursorValue))
            : sql`${activity} < ${cursorValue}::bigint`,
          and(
            byMembers
              ? eq(g.memberCount, Number(cursorValue))
              : sql`${activity} = ${cursorValue}::bigint`,
            lt(g.id, BigInt(cursorId)),
          ),
        );

  const rows = await db
    .select({ guild: g, value: sql<string>`${key}::text` })
    .from(g)
    .where(
      and(
        listedInDiscovery(),
        featured.length > 0
          ? notInArray(
              g.id,
              featured.map((d) => d.id),
            )
          : undefined,
        query.category === undefined ? undefined : eq(g.discoveryCategory, query.category),
        query.q === undefined
          ? undefined
          : or(
              ilike(g.name, pattern(query.q)),
              // A whole tag works too: "synth" finds the ones that carry it.
              sql`${query.q} = any(${g.discoveryTags})`,
            ),
        after,
      ),
    )
    .orderBy(desc(key), desc(g.id))
    // One extra to know whether there's another page without counting.
    .limit(DISCOVERY_PAGE_SIZE + 1);

  const hasMore = rows.length > DISCOVERY_PAGE_SIZE;
  const page = rows.slice(0, DISCOVERY_PAGE_SIZE);
  const last = page.at(-1);

  return {
    featured: firstPage ? await toCards(featured) : [],
    guilds: await toCards(page.map((f) => f.guild)),
    nextCursor: hasMore && last ? `${last.value}.${last.guild.id.toString()}` : null,
  };
}

/** A Discovery page, from the cache if it's there (one minute, per generation). */
export async function discoveryPage(query: DiscoveryListQuery): Promise<DiscoveryPage> {
  const generation = (await valkey.get(GENERATION)) ?? '0';
  const cacheKey = [
    'descubrir',
    'v1',
    generation,
    query.sort,
    query.category ?? '',
    query.cursor ?? '',
    encodeURIComponent(query.q ?? ''),
  ].join(':');

  const cached = await valkey.get(cacheKey);
  if (cached !== null) return JSON.parse(cached) as DiscoveryPage;

  const page = await computePage(query);
  await valkey.set(cacheKey, JSON.stringify(page), 'EX', CACHE_SECONDS);
  return page;
}

/** Whether a server shows up in Discovery right now (for joining without an invite and for reporting it). */
export async function isInDiscovery(guildId: bigint): Promise<boolean> {
  const [row] = await db
    .select({ id: g.id })
    .from(g)
    .where(and(eq(g.id, guildId), listedInDiscovery()))
    .limit(1);
  return row !== undefined;
}

/**
 * Joining a server from Discovery, without an invite: only if it shows up right now. With
 * the same rules as an invite (`redeemInvite`): nobody banned, and in a hundred servers at
 * most. Joining again while already inside isn't an error.
 */
export async function joinFromDiscovery(
  guildId: bigint,
  userId: bigint,
): Promise<{ joined: boolean }> {
  // 404 and not 403: for someone outside, a server that doesn't show up doesn't exist.
  if (!(await isInDiscovery(guildId))) throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);

  if (await isBanned(guildId, userId)) throw new ApiError(ErrorCode.MISSING_ACCESS, 403);

  const [alreadyIn] = await db
    .select({ userId: schema.guildMembers.userId })
    .from(schema.guildMembers)
    .where(and(eq(schema.guildMembers.guildId, guildId), eq(schema.guildMembers.userId, userId)))
    .limit(1);
  if (alreadyIn) return { joined: false };

  // The pause and the account age (docs/02, raid protection).
  await assertCanJoin(guildId, userId);
  await assertRoomForAnotherServer(userId);
  const inserted = await db
    .insert(schema.guildMembers)
    .values({ guildId, userId })
    .onConflictDoNothing()
    .returning({ userId: schema.guildMembers.userId });
  // Two tabs at once: the second one doesn't add anyone and doesn't notify twice.
  return { joined: inserted.length > 0 };
}

/** What yes and what no, in the order it's explained to whoever manages the server. */
export async function unlistedReason(row: GuildRow): Promise<DiscoveryHiddenReason | null> {
  if (!row.discoverable || row.discoveryDescription === null || row.discoveryCategory === null) {
    return 'off';
  }
  if (row.discoveryHiddenAt !== null) return 'hiddenByStaff';
  if (await isGuildSuspended(row.id)) return 'suspended';
  const [adult] = await db
    .select({ id: schema.channels.id })
    .from(schema.channels)
    .where(
      and(
        eq(schema.channels.guildId, row.id),
        ne(schema.channels.type, 'thread'),
        eq(schema.channels.nsfw, true),
      ),
    )
    .limit(1);
  if (adult) return 'nsfw';
  if (row.discoveryFeaturedAt === null && (await membersWithAccount(row)) < DISCOVERY_MIN_MEMBERS) {
    return 'tooFewMembers';
  }
  return null;
}

/** Those who count towards the minimum: the members minus the guests (`guestsInside`). */
async function membersWithAccount(row: GuildRow): Promise<number> {
  // Without reaching it in total there's no need to count anyone.
  if (row.memberCount < DISCOVERY_MIN_MEMBERS) return row.memberCount;
  return row.memberCount - (await guestsIn(row.id));
}

async function rowOf(guildId: bigint): Promise<GuildRow> {
  const [row] = await db.select().from(g).where(eq(g.id, guildId)).limit(1);
  if (row?.type !== 'server') throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  return row;
}

export async function discoverySettings(guildId: bigint): Promise<DiscoverySettings> {
  const row = await rowOf(guildId);
  const [reason, withAccount] = await Promise.all([
    unlistedReason(row),
    guestsIn(row.id).then((guests) => row.memberCount - guests),
  ]);
  return {
    enabled: row.discoverable,
    description: row.discoveryDescription,
    category: row.discoveryCategory,
    tags: row.discoveryTags,
    memberCount: row.memberCount,
    registeredMemberCount: withAccount,
    minMembers: DISCOVERY_MIN_MEMBERS,
    featured: row.discoveryFeaturedAt !== null,
    visible: reason === null,
    reason,
  };
}

/** Saves the server's setting. Returns how it was, for the audit log. */
export async function saveDiscoverySettings(
  guildId: bigint,
  changes: {
    readonly enabled: boolean;
    readonly description: string | null;
    readonly category: UpdateDiscoveryInput['category'];
    readonly tags: readonly string[];
  },
): Promise<GuildRow> {
  const before = await rowOf(guildId);
  await db
    .update(g)
    .set({
      discoverable: changes.enabled,
      discoveryDescription: changes.description,
      discoveryCategory: changes.category,
      discoveryTags: [...changes.tags],
    })
    .where(eq(g.id, guildId));
  await invalidateDiscovery();
  return before;
}
