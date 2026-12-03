/**
 * Computing a panel's widgets (docs/02, stats, queries).
 *
 * Everything comes from the aggregates (`stats_daily`, `stats_hourly`), never from
 * `messages`: each query is a walk of the primary key (a server, a series, some days) and
 * every list has a `LIMIT`. What can't be expressed with Drizzle's operators (sums with
 * `coalesce`, `date_trunc`, the time zone) goes in parameterized `sql` fragments, never with
 * pasted text.
 *
 * The viewer only sees what's in the channels they can see (`canales`; `null` if they see
 * everything), and never someone who turned off "Show me in server insights" (they count
 * in the totals, without a name) nor a deleted account.
 */
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  lt,
  lte,
  ne,
  notExists,
  or,
  schema,
  sql,
  type SQL,
} from '@klang/db';
import {
  TIME_GROUPINGS,
  METRICS,
  STAT_SERIES,
  previousPeriod,
  effectivePeriod,
  resolveRange,
  addDays,
  type Grouping,
  type WidgetQuery,
  type ResultLabel,
  type Metric,
  type Period,
  type StatsRange,
  type PeriodResult,
  type WidgetResult,
  getEntitlements,
} from '@klang/shared';

import { db } from '../db.js';

const d = schema.statsDaily;
const h = schema.statsHourly;

export interface QueryContext {
  readonly guildId: bigint;
  /** Today, in UTC (`YYYY-MM-DD`). */
  readonly today: string;
  /** The viewer's time zone: the heat map goes in it. */
  readonly tz: string;
  /** The channels the viewer sees; `null` if they see everything (owner or `ADMINISTRATOR`). */
  readonly channels: readonly bigint[] | null;
  readonly compare: boolean;
}

/** How many are stacked in stacked bars (the rest go together in "others"). */
const STACKED = 5;

/** A user column (from `stats_daily` or `guild_members`) for the privacy filters. */
type Column = Parameters<typeof eq>[0];

// ---------------------------------------------------------------------------------------
// Units and buckets
// ---------------------------------------------------------------------------------------

/** From what's stored to what's shown: seconds to minutes, minutes to hours (with one decimal). */
function inItsUnit(metric: Metric, value: number): number {
  if (metric.id === 'voice_minutes') return Math.round(value / 60);
  if (metric.id === 'game_hours') return Math.round(value / 6) / 10;
  return value;
}

function toNumber(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** The Monday of a day's ISO week. */
function mondayOf(day: string): string {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  return addDays(day, -((weekday + 6) % 7));
}

/** A period's buckets, in the format the query returns them. */
export function bucketsOf(grouping: Grouping, period: Period): string[] {
  const buckets: string[] = [];
  if (grouping === 'hour') {
    const end = Date.parse(`${addDays(period.to, 1)}T00:00:00Z`);
    for (let ms = Date.parse(`${period.from}T00:00:00Z`); ms < end; ms += 3_600_000) {
      buckets.push(new Date(ms).toISOString().replace('.000Z', 'Z'));
    }
    return buckets;
  }
  if (grouping === 'week') {
    for (let day = mondayOf(period.from); day <= period.to; day = addDays(day, 7)) {
      buckets.push(day);
    }
    return buckets;
  }
  if (grouping === 'month') {
    let day = `${period.from.slice(0, 7)}-01`;
    while (day <= period.to) {
      buckets.push(day);
      const date = new Date(`${day}T00:00:00Z`);
      date.setUTCMonth(date.getUTCMonth() + 1);
      day = date.toISOString().slice(0, 10);
    }
    return buckets;
  }
  for (let day = period.from; day <= period.to; day = addDays(day, 1)) buckets.push(day);
  return buckets;
}

/** The bucket of a `stats_daily` row, as text (`to_char`: that way it doesn't go through `Date`). */
function dayBucket(grouping: Grouping): SQL<string> {
  if (grouping === 'week') return sql<string>`to_char(date_trunc('week', ${d.day}), 'YYYY-MM-DD')`;
  if (grouping === 'month')
    return sql<string>`to_char(date_trunc('month', ${d.day}), 'YYYY-MM-DD')`;
  return sql<string>`to_char(${d.day}, 'YYYY-MM-DD')`;
}

/** The bucket of a `stats_hourly` row: the hour's instant, in ISO and in UTC. */
const hourBucket = sql<string>`to_char(${h.hour} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:00:00"Z"')`;

function startOf(day: string): Date {
  return new Date(`${day}T00:00:00Z`);
}

// ---------------------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------------------

/** Who doesn't appear by name: they turned it off in Privacy. */
function optedOut(column: Column): SQL {
  return notExists(
    db
      .select({ one: sql`1` })
      .from(schema.userSettings)
      .where(
        and(
          eq(schema.userSettings.userId, column),
          eq(schema.userSettings.showInServerStats, false),
        ),
      ),
  );
}

/** A deleted account doesn't appear either. */
function deleted(column: Column): SQL {
  return notExists(
    db
      .select({ one: sql`1` })
      .from(schema.users)
      .where(and(eq(schema.users.id, column), isNotNull(schema.users.deletedAt))),
  );
}

/** Of some users, the ones that appear in the statistics (for a per-user filter). */
async function visibleUsers(ids: readonly string[]): Promise<bigint[]> {
  if (ids.length === 0) return [];
  const requested = ids.map((id) => BigInt(id));
  const hidden = await db
    .select({ userId: schema.userSettings.userId })
    .from(schema.userSettings)
    .where(
      and(
        inArray(schema.userSettings.userId, requested),
        eq(schema.userSettings.showInServerStats, false),
      ),
    )
    .limit(requested.length);
  const out = new Set(hidden.map((row) => row.userId.toString()));
  return requested.filter((id) => !out.has(id.toString()));
}

/**
 * The channels that count for this widget: the filter's, if any, and only the ones the
 * viewer sees. `undefined` is "all"; an empty list, "none" (there's nothing to see).
 */
function countingChannels(widget: WidgetQuery, ctx: QueryContext): readonly bigint[] | undefined {
  const requested = widget.filters.channelIds?.length
    ? widget.filters.channelIds.map((id) => BigInt(id))
    : undefined;
  if (ctx.channels === null) return requested;
  if (requested === undefined) return ctx.channels;
  const visible = new Set(ctx.channels.map(String));
  return requested.filter((id) => visible.has(id.toString()));
}

/**
 * The whole server's voice peak is in `target_id` 0 (it doesn't come from adding channels):
 * it's used unless it's asked per channel or filtered by channels.
 */
function wholeServerPeak(widget: WidgetQuery): boolean {
  return (
    widget.metric === 'voice_peak' &&
    widget.groupBy !== 'channel' &&
    !widget.filters.channelIds?.length
  );
}

interface Filter {
  /** The conditions; `null` if nothing can come out (a filter that leaves nobody). */
  readonly day: SQL | null;
  readonly hour: SQL | null;
}

async function filter(
  widget: WidgetQuery,
  ctx: QueryContext,
  period: Period,
  series: readonly number[],
): Promise<Filter> {
  const metric = METRICS[widget.metric];
  const day: SQL[] = [
    eq(d.guildId, ctx.guildId),
    inArray(d.series, [...series]),
    gte(d.day, period.from),
    lte(d.day, period.to),
  ];
  const hour: SQL[] = [
    eq(h.guildId, ctx.guildId),
    inArray(h.series, [...series]),
    gte(h.hour, startOf(period.from)),
    lt(h.hour, startOf(addDays(period.to, 1))),
  ];

  if (wholeServerPeak(widget)) {
    day.push(eq(d.targetId, 0n));
    hour.push(eq(h.targetId, 0n));
  } else if (metric.perChannel) {
    const channels = countingChannels(widget, ctx);
    if (channels !== undefined) {
      if (channels.length === 0) return { day: null, hour: null };
      day.push(inArray(d.targetId, [...channels]));
      hour.push(inArray(h.targetId, [...channels]));
    }
    if (widget.metric === 'voice_peak') {
      day.push(ne(d.targetId, 0n));
      hour.push(ne(h.targetId, 0n));
    }
  }

  if (widget.filters.userIds?.length) {
    const users = await visibleUsers(widget.filters.userIds);
    if (users.length === 0) return { day: null, hour: null };
    day.push(inArray(d.userId, users));
  }
  if (widget.filters.roleId !== undefined) {
    day.push(
      inArray(
        d.userId,
        db
          .select({ userId: schema.memberRoles.userId })
          .from(schema.memberRoles)
          .where(
            and(
              eq(schema.memberRoles.guildId, ctx.guildId),
              eq(schema.memberRoles.roleId, BigInt(widget.filters.roleId)),
            ),
          ),
      ),
    );
  }
  return { day: and(...day) ?? null, hour: and(...hour) ?? null };
}

// ---------------------------------------------------------------------------------------
// Aggregates
// ---------------------------------------------------------------------------------------

/** The expression that aggregates a metric over `stats_daily`. */
function dayAggregate(metric: Metric): SQL<string> {
  switch (metric.aggregate) {
    case 'max':
      return sql<string>`coalesce(max(${d.value}), 0)`;
    case 'distinct':
      return sql<string>`count(distinct ${d.userId}) filter (where ${d.userId} <> 0)`;
    case 'net':
    case 'total':
      return sql<string>`coalesce(sum(case when ${d.series} = ${STAT_SERIES.joins} then ${d.value} else -${d.value} end), 0)`;
    default:
      return sql<string>`coalesce(sum(${d.value}), 0)`;
  }
}

function hourAggregate(metric: Metric): SQL<string> {
  return metric.aggregate === 'max'
    ? sql<string>`coalesce(max(${h.value}), 0)`
    : sql<string>`coalesce(sum(${h.value}), 0)`;
}

async function numberOf(widget: WidgetQuery, ctx: QueryContext, period: Period): Promise<number> {
  const metric = METRICS[widget.metric];
  const { day } = await filter(widget, ctx, period, metric.series);
  if (!day) return 0;
  const [row] = await db
    .select({ v: dayAggregate(metric) })
    .from(d)
    .where(day)
    .limit(1);
  return inItsUnit(metric, toNumber(row?.v));
}

async function seriesOf(widget: WidgetQuery, ctx: QueryContext, period: Period): Promise<number[]> {
  const metric = METRICS[widget.metric];
  const buckets = bucketsOf(widget.groupBy, period);
  const conditions = await filter(widget, ctx, period, metric.series);
  const values = new Map<string, number>();

  if (widget.groupBy === 'hour') {
    if (conditions.hour) {
      const rows = await db
        .select({ bucket: hourBucket, v: hourAggregate(metric) })
        .from(h)
        .where(conditions.hour)
        .groupBy(hourBucket)
        .limit(buckets.length + 1);
      for (const row of rows) values.set(row.bucket, toNumber(row.v));
    }
  } else if (conditions.day) {
    const bucket = dayBucket(widget.groupBy);
    const rows = await db
      .select({ bucket, v: dayAggregate(metric) })
      .from(d)
      .where(conditions.day)
      .groupBy(bucket)
      .limit(buckets.length + 1);
    for (const row of rows) values.set(row.bucket, toNumber(row.v));
  }
  return buckets.map((b) => inItsUnit(metric, values.get(b) ?? 0));
}

/** The previous period, bucket by bucket, aligned with the current one (extra or missing, zero). */
async function previousSeries(
  widget: WidgetQuery,
  ctx: QueryContext,
  period: Period,
  length: number,
): Promise<number[]> {
  const previous = await seriesOf(widget, ctx, previousPeriod(period));
  return Array.from({ length }, (_, i) => previous[previous.length - length + i] ?? 0);
}

// ---------------------------------------------------------------------------------------
// Member total (backwards from the current one)
// ---------------------------------------------------------------------------------------

/**
 * The members there were at the end of each day, from `from` to today: the current number
 * (`guilds.member_count`) minus the net (joins − leaves − kicks − bans) of each later day
 * (docs/02).
 */
async function membersPerDay(ctx: QueryContext, from: string): Promise<Map<string, number>> {
  const [guild] = await db
    .select({ members: schema.guilds.memberCount })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, ctx.guildId))
    .limit(1);
  const metric = METRICS.member_total;
  const bucket = dayBucket('day');
  const rows = await db
    .select({ bucket, v: dayAggregate(metric) })
    .from(d)
    .where(
      and(
        eq(d.guildId, ctx.guildId),
        inArray(d.series, [...metric.series]),
        gte(d.day, from),
        lte(d.day, ctx.today),
      ),
    )
    .groupBy(bucket)
    .limit(800);
  const net = new Map(rows.map((row) => [row.bucket, toNumber(row.v)]));

  const total = new Map<string, number>();
  let current = guild?.members ?? 0;
  for (let day = ctx.today; day >= from; day = addDays(day, -1)) {
    total.set(day, Math.max(0, current));
    current -= net.get(day) ?? 0;
  }
  // The one before the first day: what there was when the period started.
  total.set(addDays(from, -1), Math.max(0, current));
  return total;
}

/** The total at the end of each bucket (the bucket's last day that doesn't go past `hasta`). */
function totalsPerBucket(
  grouping: Grouping,
  period: Period,
  perDay: ReadonlyMap<string, number>,
): number[] {
  const buckets = bucketsOf(grouping, period);
  return buckets.map((bucket, i) => {
    const next = buckets[i + 1];
    const last = next === undefined ? period.to : addDays(next, -1);
    return perDay.get(last > period.to ? period.to : last) ?? 0;
  });
}

// ---------------------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------------------

async function channelLabels(ids: readonly bigint[]): Promise<Map<string, ResultLabel>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: schema.channels.id, name: schema.channels.name })
    .from(schema.channels)
    .where(inArray(schema.channels.id, [...ids]))
    .limit(ids.length);
  return new Map(rows.map((r) => [r.id.toString(), { id: r.id.toString(), name: r.name }]));
}

async function userLabels(
  guildId: bigint,
  ids: readonly bigint[],
): Promise<Map<string, ResultLabel>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      id: schema.users.id,
      displayName: schema.users.displayName,
      avatarUrl: schema.users.avatarUrl,
      accentColor: schema.users.accentColor,
      nickname: schema.guildMembers.nickname,
      guildAvatarUrl: schema.guildMembers.avatarUrl,
    })
    .from(schema.users)
    .leftJoin(
      schema.guildMembers,
      and(
        eq(schema.guildMembers.userId, schema.users.id),
        eq(schema.guildMembers.guildId, guildId),
      ),
    )
    .where(inArray(schema.users.id, [...ids]))
    .limit(ids.length);
  return new Map(
    rows.map((r) => [
      r.id.toString(),
      {
        id: r.id.toString(),
        name: r.nickname ?? r.displayName,
        avatarUrl: r.guildAvatarUrl ?? r.avatarUrl,
        accentColor: r.accentColor,
      },
    ]),
  );
}

async function gameLabels(ids: readonly bigint[]): Promise<Map<string, ResultLabel>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({ id: schema.games.id, name: schema.games.name, cover: schema.games.igdbCover })
    .from(schema.games)
    .where(inArray(schema.games.id, [...ids]))
    .limit(ids.length);
  return new Map(
    rows.map((r) => [r.id.toString(), { id: r.id.toString(), name: r.name, avatarUrl: r.cover }]),
  );
}

async function labels(
  ctx: QueryContext,
  dimension: 'channel' | 'member' | 'game',
  ids: readonly bigint[],
): Promise<Map<string, ResultLabel>> {
  if (dimension === 'channel') return channelLabels(ids);
  if (dimension === 'member') return userLabels(ctx.guildId, ids);
  return gameLabels(ids);
}

// ---------------------------------------------------------------------------------------
// By category and stacked
// ---------------------------------------------------------------------------------------

function columnOf(dimension: 'channel' | 'member' | 'game'): typeof d.targetId | typeof d.userId {
  return dimension === 'member' ? d.userId : d.targetId;
}

/** The top ones of a dimension in the period: channels, users or games. */
async function top(
  widget: WidgetQuery,
  ctx: QueryContext,
  period: Period,
  dimension: 'channel' | 'member' | 'game',
  limit: number,
): Promise<{ id: bigint; v: number }[]> {
  const metric = METRICS[widget.metric];
  const { day } = await filter(widget, ctx, period, metric.series);
  if (!day) return [];
  const column = columnOf(dimension);
  const aggregate = dayAggregate(metric);
  const conditions: SQL[] = [day, ne(column, 0n)];
  if (dimension === 'member') conditions.push(optedOut(column), deleted(column));
  const rows = await db
    .select({ id: column, v: aggregate })
    .from(d)
    .where(and(...conditions))
    .groupBy(column)
    .orderBy(desc(aggregate), asc(column))
    .limit(limit);
  return rows.map((row) => ({ id: row.id, v: toNumber(row.v) }));
}

async function byCategory(
  widget: WidgetQuery,
  ctx: QueryContext,
  period: Period,
): Promise<WidgetResult> {
  const metric = METRICS[widget.metric];
  const dimension = widget.groupBy as 'channel' | 'member' | 'game';
  const [rows, total] = await Promise.all([
    top(widget, ctx, period, dimension, widget.limit),
    numberOf(widget, ctx, period),
  ]);
  const names = await labels(
    ctx,
    dimension,
    rows.map((r) => r.id),
  );
  const items = rows.map((row) => ({
    ...(names.get(row.id.toString()) ?? { id: row.id.toString(), name: null }),
    value: inItsUnit(metric, row.v),
  }));
  const sum = items.reduce((accumulated, item) => accumulated + item.value, 0);
  // A maximum isn't split: "others" only makes sense for what's added up.
  const others = metric.aggregate === 'max' ? 0 : Math.max(0, Math.round((total - sum) * 10) / 10);
  return { kind: 'categories', items, others, total };
}

async function stacked(
  widget: WidgetQuery,
  ctx: QueryContext,
  period: Period,
): Promise<WidgetResult> {
  const metric = METRICS[widget.metric];
  const dimension = widget.breakdown ?? 'channel';
  const buckets = bucketsOf(widget.groupBy, period);
  const [topRows, totals] = await Promise.all([
    top(widget, ctx, period, dimension, STACKED),
    seriesOf(widget, ctx, period),
  ]);
  const { day } = await filter(widget, ctx, period, metric.series);

  const byKey = new Map<string, Map<string, number>>();
  if (day && topRows.length > 0) {
    const column = columnOf(dimension);
    const bucket = dayBucket(widget.groupBy);
    const rows = await db
      .select({ bucket, id: column, v: dayAggregate(metric) })
      .from(d)
      .where(
        and(
          day,
          inArray(
            column,
            topRows.map((t) => t.id),
          ),
        ),
      )
      .groupBy(bucket, column)
      .limit(buckets.length * STACKED + 1);
    for (const row of rows) {
      const ofId = byKey.get(row.id.toString()) ?? new Map<string, number>();
      ofId.set(row.bucket, toNumber(row.v));
      byKey.set(row.id.toString(), ofId);
    }
  }

  const names = await labels(
    ctx,
    dimension,
    topRows.map((t) => t.id),
  );
  const series: { item: ResultLabel | 'others'; values: number[] }[] = topRows.map((t) => ({
    item: names.get(t.id.toString()) ?? { id: t.id.toString(), name: null },
    values: buckets.map((b) => inItsUnit(metric, byKey.get(t.id.toString())?.get(b) ?? 0)),
  }));
  const others = buckets.map((_, i) =>
    Math.max(0, (totals[i] ?? 0) - series.reduce((s, one) => s + (one.values[i] ?? 0), 0)),
  );
  if (others.some((v) => v > 0)) series.push({ item: 'others', values: others });
  return { kind: 'stacked', buckets, series };
}

async function heatMap(
  widget: WidgetQuery,
  ctx: QueryContext,
  period: Period,
): Promise<WidgetResult> {
  const metric = METRICS[widget.metric];
  const cells = Array.from({ length: 7 * 24 }, () => 0);
  const { hour } = await filter(widget, ctx, period, metric.series);
  if (hour) {
    // The time zone goes as a parameter: Postgres resolves it with its zone database (the same IANA).
    const weekday = sql<number>`extract(isodow from ${h.hour} at time zone ${ctx.tz})::int`;
    const localHour = sql<number>`extract(hour from ${h.hour} at time zone ${ctx.tz})::int`;
    const rows = await db
      .select({ day: weekday, hour: localHour, v: hourAggregate(metric) })
      .from(h)
      .where(hour)
      // By position: with the time zone as a parameter, Postgres doesn't recognize that the
      // two expressions in the SELECT and the GROUP BY are the same ($1 and $7 are different
      // parameters).
      .groupBy(sql`1`, sql`2`)
      .limit(7 * 24);
    for (const row of rows) {
      const index = (toNumber(row.day) - 1) * 24 + toNumber(row.hour);
      if (index >= 0 && index < cells.length) cells[index] = inItsUnit(metric, toNumber(row.v));
    }
  }
  return { kind: 'heatmap', cells };
}

// ---------------------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------------------

async function latestJoins(widget: WidgetQuery, ctx: QueryContext): Promise<WidgetResult> {
  const m = schema.guildMembers;
  const rows = await db
    .select({ userId: m.userId, joinedAt: m.joinedAt })
    .from(m)
    .where(and(eq(m.guildId, ctx.guildId), optedOut(m.userId), deleted(m.userId)))
    .orderBy(desc(m.joinedAt))
    .limit(widget.limit);
  const names = await userLabels(
    ctx.guildId,
    rows.map((r) => r.userId),
  );
  return {
    kind: 'joins',
    items: rows.map((row) => ({
      user: names.get(row.userId.toString()) ?? { id: row.userId.toString(), name: null },
      joinedAt: row.joinedAt.toISOString(),
    })),
  };
}

async function mostUsedInvites(widget: WidgetQuery, ctx: QueryContext): Promise<WidgetResult> {
  const i = schema.invites;
  const conditions: SQL[] = [
    eq(i.guildId, ctx.guildId),
    or(sql`${i.expiresAt} is null`, gte(i.expiresAt, new Date())) ?? sql`true`,
  ];
  if (ctx.channels !== null) {
    if (ctx.channels.length === 0) return { kind: 'invites', items: [] };
    conditions.push(inArray(i.channelId, [...ctx.channels]));
  }
  const [rows, [server]] = await Promise.all([
    db
      .select({
        code: i.code,
        uses: i.uses,
        maxUses: i.maxUses,
        inviterId: i.inviterId,
        channelId: i.channelId,
        expiresAt: i.expiresAt,
      })
      .from(i)
      .where(and(...conditions))
      .orderBy(desc(i.uses), desc(i.createdAt))
      .limit(widget.limit),
    db
      .select({
        code: schema.guilds.customInviteCode,
        uses: schema.guilds.customInviteUses,
        tier: schema.guilds.tier,
        tierExpiresAt: schema.guilds.tierExpiresAt,
      })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, ctx.guildId))
      .limit(1),
  ]);

  const inviters = [...new Set(rows.flatMap((r) => (r.inviterId === null ? [] : [r.inviterId])))];
  // Whoever doesn't appear in the statistics doesn't appear as the inviter either.
  const appearing = new Set((await visibleUsers(inviters.map(String))).map((id) => id.toString()));
  const [users, channels] = await Promise.all([
    userLabels(
      ctx.guildId,
      inviters.filter((id) => appearing.has(id.toString())),
    ),
    channelLabels([...new Set(rows.map((r) => r.channelId))]),
  ]);
  const items: Extract<WidgetResult, { kind: 'invites' }>['items'] = rows.map((row) => ({
    code: row.code,
    uses: row.uses,
    maxUses: row.maxUses === 0 ? null : row.maxUses,
    inviter: row.inviterId === null ? null : (users.get(row.inviterId.toString()) ?? null),
    channel: channels.get(row.channelId.toString()) ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
  }));
  // The custom invite (docs/06) is one more row, with its uses from `guilds` (the same that
  // `invites.uses` counts for the others: who joined through it since it was set). Only while
  // it works, as only live invites appear; and without looking at the viewer's channels,
  // because it doesn't lead to any nor say anything the link itself doesn't.
  if (server?.code != null && getEntitlements(server).customInvite) {
    items.push({
      code: server.code,
      uses: server.uses,
      maxUses: null,
      inviter: null,
      channel: null,
      expiresAt: null,
      custom: true,
    });
    // With the others by uses; on a tie, the custom one first (it's the one that's shared).
    items.sort((a, b) => b.uses - a.uses || Number(b.custom === true) - Number(a.custom === true));
  }
  return { kind: 'invites', items: items.slice(0, widget.limit) };
}

// ---------------------------------------------------------------------------------------
// One widget
// ---------------------------------------------------------------------------------------

/** The period a widget is computed for: its own or the panel's, trimmed if needed. */
export function widgetPeriod(widget: WidgetQuery, panelRange: StatsRange, today: string): Period {
  return effectivePeriod(resolveRange(widget.range ?? panelRange, today), widget.groupBy, today);
}

export async function computeWidget(
  widget: WidgetQuery,
  panelRange: StatsRange,
  ctx: QueryContext,
): Promise<PeriodResult> {
  const metric = METRICS[widget.metric];
  const period = widgetPeriod(widget, panelRange, ctx.today);
  const withPeriod = (result: WidgetResult): PeriodResult => ({
    from: period.from,
    to: period.to,
    result,
  });

  if (widget.metric === 'recent_joins') return withPeriod(await latestJoins(widget, ctx));
  if (widget.metric === 'top_invites') return withPeriod(await mostUsedInvites(widget, ctx));

  if (metric.aggregate === 'total') {
    const priorPeriod = previousPeriod(period);
    const perDay = await membersPerDay(ctx, ctx.compare ? priorPeriod.from : period.from);
    if (widget.groupBy === 'none') {
      return withPeriod({
        kind: 'number',
        value: perDay.get(period.to) ?? 0,
        previous: ctx.compare ? (perDay.get(priorPeriod.to) ?? 0) : null,
      });
    }
    const values = totalsPerBucket(widget.groupBy, period, perDay);
    const previous = ctx.compare ? totalsPerBucket(widget.groupBy, priorPeriod, perDay) : null;
    return withPeriod({
      kind: 'series',
      buckets: bucketsOf(widget.groupBy, period),
      values,
      previous: previous
        ? Array.from(
            { length: values.length },
            (_, i) => previous[previous.length - values.length + i] ?? 0,
          )
        : null,
    });
  }

  if (widget.groupBy === 'none') {
    const [value, previous] = await Promise.all([
      numberOf(widget, ctx, period),
      ctx.compare ? numberOf(widget, ctx, previousPeriod(period)) : Promise.resolve(null),
    ]);
    return withPeriod({ kind: 'number', value, previous });
  }
  if (widget.groupBy === 'weekday_hour') return withPeriod(await heatMap(widget, ctx, period));
  if (widget.type === 'stacked_bar') return withPeriod(await stacked(widget, ctx, period));
  if (TIME_GROUPINGS.includes(widget.groupBy)) {
    const values = await seriesOf(widget, ctx, period);
    const previous = ctx.compare ? await previousSeries(widget, ctx, period, values.length) : null;
    return withPeriod({
      kind: 'series',
      buckets: bucketsOf(widget.groupBy, period),
      values,
      previous,
    });
  }
  return withPeriod(await byCategory(widget, ctx, period));
}
