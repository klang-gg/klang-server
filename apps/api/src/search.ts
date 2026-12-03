/**
 * Searching messages (docs/02, search; October 2026).
 *
 * Postgres full text over the `messages_search_idx` index. What's searched comes from
 * `parseSearchQuery` (the same parser the search box uses for highlighting), and where
 * it's searched, from permissions: in a server, the text and voice channels with
 * `VIEW_CHANNEL` for the searcher, computed here on every search (docs/04).
 *
 * Everything goes through Drizzle's query builder. What it can't express —`to_tsvector`,
 * `@@`, `ts_rank`, a regular expression— goes in `sql` fragments inside the query, each
 * with its reason.
 */
import {
  and,
  arrayContains,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  schema,
  sql,
  serverFor,
  type SQL,
  ne,
} from '@klang/db';
import {
  ErrorCode,
  SEARCH_TOTAL_CAP,
  parseSearchQuery,
  textSearchQuery,
  fromTimestamp,
  type SearchMessages,
  type SearchResult,
} from '@klang/shared';

import { db } from './db.js';
import { ApiError } from './errors.js';
import { hydrate, type MessageRow } from './messages.js';
import { threadsById } from './threads.js';

const m = schema.messages;

/**
 * The longest a search may take. With the index, real ones take milliseconds (docs/02);
 * this is the safeguard against the pathological query, which can't hold on to a pool
 * connection.
 */
const MAX_TIME = '3s';

/**
 * How many matches get scored to sort by relevance: the most recent ones. Scoring forces
 * recomputing each row's `tsvector` (the index doesn't store it), and a common word in a
 * big server is tens of thousands.
 */
const RELEVANCE_CANDIDATES = 1000;

/**
 * A KLIPY GIF: the message is just the clip's URL (gifs.ts, `gifFromMessage`). It's the only
 * thing rendered as an embed, so "has: embed" is this.
 */
const IS_GIF = '^https://([a-z0-9-]+\\.)*klipy\\.com/\\S*$';

/** What someone wrote: a person's text and a bot's, its answers to commands too. */
const SEARCHED_TYPES = ['default', 'reply', 'chat_input_command', 'context_menu_command'] as const;

/** The channels someone can search in: the ones they see that have a conversation (text or voice). */
export async function searchableChannels(guildId: bigint, userId: bigint): Promise<bigint[]> {
  const [guild] = await db
    .select({ type: schema.guilds.type })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);
  if (!guild) return [];

  if (guild.type === 'server') {
    // The same view they get through the gateway (docs/03): the channels they see, each
    // with its permissions already resolved. Whoever isn't a member has no view.
    const view = await serverFor(db, guildId, userId);
    return (view?.channels ?? [])
      .filter((channel) => channel.type !== 'category')
      .map((channel) => BigInt(channel.id));
  }

  // In a DM or a group everything inside is visible (docs/04): its text channel.
  const channels = await db
    .select({ id: schema.channels.id })
    .from(schema.channels)
    .where(
      and(
        eq(schema.channels.guildId, guildId),
        ne(schema.channels.type, 'thread'),
        eq(schema.channels.type, 'text'),
      ),
    )
    .limit(10);
  return channels.map((channel) => channel.id);
}

/**
 * The search's text configuration (`simple` without accents, migration 0016), by its OID:
 * `klang_search` (`klang_busqueda` until migration 0063; docs/17, the Postgres objects). A
 * `regconfig` literal is its OID once parsed, so `'<oid>'::regconfig` is the same constant as
 * the index's `'public.klang_search'::regconfig` and the index is used; and a rename doesn't
 * reach an API that's already running. Read once per process, and again if Postgres no longer
 * knows it (`isStaleSearchConfig`: one retry per search; a restore recreates it).
 */
let configLiteral: Promise<SQL> | null = null;

/** Forgets the cached OID: the next search looks it up again. */
export function forgetSearchConfig(): void {
  configLiteral = null;
}

function searchConfig(): Promise<SQL> {
  configLiteral ??= (async () => {
    // Raw SQL justified: the system catalog, which Drizzle doesn't describe.
    const [row] = await db.execute<{ oid: string }>(
      sql`select oid::text as oid from pg_ts_config
        where cfgnamespace = 'public'::regnamespace and cfgname = 'klang_search' limit 1`,
    );
    if (!row || !/^\d+$/.test(row.oid)) {
      configLiteral = null;
      throw new Error('The search text configuration does not exist (migration 0016).');
    }
    // Raw SQL justified: a literal and not a parameter, or the expression is no longer the
    // index's. Only digits, checked above.
    return sql.raw(`'${row.oid}'::regconfig`);
  })();
  return configLiteral;
}

/** A message's `tsvector`: **identical** to the index's expression, or it isn't used. */
function vectorOf(config: SQL, content: SQL | typeof m.content): SQL {
  // Raw SQL justified: Drizzle has no text search.
  return sql`to_tsvector(${config}, ${content})`;
}

/**
 * The text of a bot's v2 message (migration 0078): its text displays, one per line, by the
 * `IMMUTABLE` function of the `messages_components_search_idx` index (the rule of
 * `messagePlainText`, @klang/shared). Raw SQL justified: a function of ours that Drizzle doesn't
 * know; written as in the index, or the index isn't used.
 */
function componentsTextOf(components: SQL | typeof m.components): SQL {
  return sql`public.klang_components_text(${components})`;
}

/**
 * The words match the text (`messages_search_idx`) or a v2 message's text displays
 * (`messages_components_search_idx`, only rows with components): an OR of the two indexes, a
 * BitmapOr in the plan (docs/02, search). Each side says what its index needs (the server, and
 * the components) so the planner can use both.
 */
function textMatches(config: SQL, guildId: bigint, tsquery: string): SQL | undefined {
  const query = queryOf(config, tsquery);
  return or(
    and(eq(m.guildId, guildId), sql`${vectorOf(config, m.content)} @@ ${query}`),
    and(
      eq(m.guildId, guildId),
      isNotNull(m.components),
      sql`${vectorOf(config, componentsTextOf(m.components))} @@ ${query}`,
    ),
  );
}

function queryOf(config: SQL, tsquery: string): SQL {
  return sql`to_tsquery(${config}, ${tsquery})`;
}

/** The search's conditions, without the cursor. */
function conditions(options: {
  readonly config: SQL;
  readonly guildId: bigint;
  readonly channels: readonly bigint[];
  readonly tsquery: string | null;
  readonly query: SearchMessages;
  readonly viewerId: bigint;
}): SQL | undefined {
  const { query, tsquery } = options;
  const attachment = (kind: string | null) =>
    exists(
      db
        .select({ one: sql`1` })
        .from(schema.attachments)
        .where(
          and(
            eq(schema.attachments.messageId, m.id),
            kind === null ? undefined : sql`${schema.attachments.contentType} LIKE ${`${kind}/%`}`,
          ),
        ),
    );

  const has = (query.has ?? []).map((kind) => {
    switch (kind) {
      case 'image':
        return attachment('image');
      case 'video':
        return attachment('video');
      case 'file':
        return attachment(null);
      // Raw SQL justified: Postgres regular expressions, which Drizzle doesn't have.
      // An embed is a KLIPY GIF or a link preview (`embeds`).
      case 'embed':
        return sql`(${m.content} ~ ${IS_GIF} OR coalesce(jsonb_array_length(${m.embeds}), 0) > 0)`;
      case 'link':
        return sql`(${m.content} ~* 'https?://' AND ${m.content} !~ ${IS_GIF})`;
    }
  });

  return and(
    inArray(m.channelId, [...options.channels]),
    isNull(m.deletedAt),
    // Notices (calls, pins, joins) aren't messages one searches. A bot's answer to a command
    // is (0.0.28): it's often a v2 message, and Discord's search finds it.
    inArray(m.type, [...SEARCHED_TYPES]),
    // With text, the server and the words go together: it's what hits the GINs on
    // (guild_id, tsvector). Without text, the server isn't set (the channels already
    // narrow it) so the planner doesn't pick the GIN and goes by (channel_id, id).
    tsquery === null ? undefined : textMatches(options.config, options.guildId, tsquery),
    query.authorId === undefined || query.authorId.length === 0
      ? undefined
      : inArray(m.authorId, query.authorId.map(BigInt)),
    ...(query.mentionId ?? []).map((id) => arrayContains(m.mentionUserIds, [BigInt(id)])),
    query.pinned === undefined
      ? undefined
      : query.pinned
        ? isNotNull(m.pinnedAt)
        : isNull(m.pinnedAt),
    // Dates are snowflake bounds: the id carries the instant, and bounding by it also
    // discards whole partitions.
    query.minDate === undefined ? undefined : gte(m.id, fromTimestamp(Date.parse(query.minDate))),
    query.maxDate === undefined ? undefined : lt(m.id, fromTimestamp(Date.parse(query.maxDate))),
    query.excludeBlocked === true
      ? or(
          isNull(m.authorId),
          notInArray(
            m.authorId,
            db
              .select({ id: schema.relationships.targetId })
              .from(schema.relationships)
              .where(
                and(
                  eq(schema.relationships.userId, options.viewerId),
                  eq(schema.relationships.type, 'blocked'),
                ),
              ),
          ),
        )
      : undefined,
    ...has,
  );
}

/** Postgres cut the query off because of its `statement_timeout`. */
/**
 * The cached configuration no longer exists: it was dropped and created again (a restore, a
 * migration that recreates it) and has another OID. A rename keeps the OID, so 0.0.22's isn't
 * this. Postgres says `42704` for a name it doesn't know and `XX000` "cache lookup failed for
 * text search configuration" for an OID it doesn't know (what a stale `'<oid>'::regconfig` gets).
 */
export function isStaleSearchConfig(error: unknown): boolean {
  for (let current: unknown = error; current; current = (current as { cause?: unknown }).cause) {
    const { code, message } = current as { code?: unknown; message?: unknown };
    if (code === '42704') return true;
    if (
      code === 'XX000' &&
      typeof message === 'string' &&
      message.includes('text search configuration')
    ) {
      return true;
    }
  }
  return false;
}

function isTimeout(error: unknown): boolean {
  for (let current: unknown = error; current; current = (current as { cause?: unknown }).cause) {
    if ((current as { code?: unknown }).code === '57014') return true;
  }
  return false;
}

export interface SearchOptions {
  readonly guildId: bigint;
  readonly viewerId: bigint;
  /** The channels searched, their threads included (`threadIds`). */
  readonly channels: readonly bigint[];
  /** Which of `channels` are threads: the result names them (docs/02, threads). */
  readonly threadIds?: ReadonlySet<bigint> | undefined;
  readonly query: SearchMessages;
}

/**
 * A page of results. 25 at most (`limit`), always by cursor: the id in both date orders
 * and `(score, id)` for relevance. The total is only counted on the first page, and up
 * to 1000.
 */
export async function searchMessages(options: SearchOptions): Promise<SearchResult> {
  const { query, viewerId } = options;
  const empty: SearchResult = { total: 0, capped: false, messages: [], nextCursor: null };
  if (options.channels.length === 0) return empty;

  const tsquery = textSearchQuery(parseSearchQuery(query.content ?? '').terms);
  const order = query.sort === 'relevance' && tsquery === null ? 'recent' : query.sort;
  const [cursorScore, cursorId] = (() => {
    if (query.cursor === undefined) return [null, null] as const;
    const parts = query.cursor.split(':');
    return parts.length === 2
      ? ([Number(parts[0]), BigInt(parts[1] ?? '0')] as const)
      : ([null, BigInt(parts[0] ?? '0')] as const);
  })();

  let result: { total: number | null; page: MessageRow[]; nextCursor: string | null } | null = null;
  // Twice at most: the second time with the configuration looked up again (searchConfig).
  for (let attempt = 0; result === null; attempt++) {
    const config = await searchConfig();
    const where = conditions({ ...options, config, tsquery });
    try {
      result = await db.transaction(async (tx) => {
        // Raw SQL justified: session settings, only for this transaction.
        await tx.execute(sql.raw(`SET LOCAL statement_timeout = '${MAX_TIME}'`));
        if (tsquery !== null) {
          // Postgres can't estimate how many messages a word matches by its prefix
          // (`'x':*`): it assumes 2 %, and with that it prefers walking the primary key
          // backwards computing each row's tsvector until it gathers 25. With a common word
          // it doesn't matter; with a rare one it walks the whole server (300 ms with 100 000
          // messages, measured; no ceiling with more). Without plain index scans it uses the
          // GIN, as a bitmap: 0.5 ms the rare one and 4 ms one that appears 7000 times. The
          // other indexes' bitmaps (author, pinned) still work. Measured in docs/02.
          await tx.execute(sql.raw('SET LOCAL enable_indexscan = off'));
          // The OR with the v2 messages' index (0078) makes the plan look dearer, and Postgres
          // went parallel: two workers to start for a few rows, 12 ms a rare word instead of
          // 1-7 without them (1.5 M messages, docs/02). Without workers, the same times as
          // before the OR.
          await tx.execute(sql.raw('SET LOCAL max_parallel_workers_per_gather = 0'));
        }

        const total =
          query.cursor === undefined
            ? ((
                await tx.select({ n: count() }).from(
                  tx
                    .select({ id: m.id })
                    .from(m)
                    .where(where)
                    .limit(SEARCH_TOTAL_CAP + 1)
                    .as('matches'),
                )
              )[0]?.n ?? 0)
            : null;

        let rows: MessageRow[];
        let scores = new Map<bigint, number>();

        if (order === 'relevance' && tsquery !== null) {
          // The 1000 most recent first, and only those get scored: that way `ts_rank` (which
          // recomputes the tsvector) runs 1000 times at most, not once per match.
          const candidates = tx
            .select({
              id: m.id,
              // What's scored: the text, and a v2 message's text displays after it (NULL
              // without components, so nothing is added).
              text: sql<string>`${m.content} || coalesce(E'\\n' || ${componentsTextOf(m.components)}, '')`.as(
                'text',
              ),
            })
            .from(m)
            .where(where)
            .orderBy(desc(m.id))
            .limit(RELEVANCE_CANDIDATES)
            .as('candidates');
          const scored = tx
            .select({
              id: candidates.id,
              // `::real` so the cursor's score compares equal again.
              rank: sql<number>`ts_rank(${vectorOf(config, sql`${candidates.text}`)}, ${queryOf(config, tsquery)})::real`.as(
                'rank',
              ),
            })
            .from(candidates)
            .as('scored');
          const page = await tx
            .select({ id: scored.id, rank: scored.rank })
            .from(scored)
            .where(
              cursorScore === null
                ? undefined
                : sql`(${scored.rank}, ${scored.id}) < (${cursorScore}::real, ${cursorId.toString()}::bigint)`,
            )
            .orderBy(desc(scored.rank), desc(scored.id))
            .limit(query.limit + 1);

          scores = new Map(page.map((row) => [row.id, row.rank]));
          const ids = page.map((row) => row.id);
          const full =
            ids.length === 0
              ? []
              : await tx.select().from(m).where(inArray(m.id, ids)).limit(ids.length);
          const byId = new Map(full.map((row) => [row.id, row]));
          rows = ids.flatMap((id) => byId.get(id) ?? []);
        } else {
          const newest = order === 'recent';
          rows = await tx
            .select()
            .from(m)
            .where(
              and(
                where,
                cursorId === null ? undefined : newest ? lt(m.id, cursorId) : gt(m.id, cursorId),
              ),
            )
            .orderBy(newest ? desc(m.id) : asc(m.id))
            .limit(query.limit + 1);
        }

        const hasMore = rows.length > query.limit;
        const page = rows.slice(0, query.limit);
        const last = page.at(-1);
        const nextCursor =
          !hasMore || !last
            ? null
            : order === 'relevance'
              ? `${String(scores.get(last.id) ?? 0)}:${last.id.toString()}`
              : last.id.toString();

        return { total, page, nextCursor };
      });
    } catch (error) {
      if (isTimeout(error)) throw new ApiError(ErrorCode.SEARCH_TIMEOUT, 503);
      if (attempt === 0 && isStaleSearchConfig(error)) {
        forgetSearchConfig();
        continue;
      }
      throw error;
    }
  }

  // Outside the transaction: filling in authors, attachments and reactions doesn't need to
  // keep the search's connection busy (nor count towards its max time).
  const { total } = result;
  // The threads of the messages written in one (docs/02, threads), so the result says which.
  const inThreads = [...new Set(result.page.map((row) => row.channelId))].filter(
    (id) => options.threadIds?.has(id) === true,
  );
  const [messages, threads] = await Promise.all([
    hydrate(result.page, viewerId),
    threadsById(inThreads),
  ]);
  return {
    total: total === null ? null : Math.min(total, SEARCH_TOTAL_CAP),
    capped: total !== null && total > SEARCH_TOTAL_CAP,
    messages,
    nextCursor: result.nextCursor,
    ...(threads.length === 0 ? {} : { threads }),
  };
}
