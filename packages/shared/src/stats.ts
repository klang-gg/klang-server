/**
 * Server statistics (docs/02, stats; October 2026). The
 * source of truth of what can be measured and of how a dashboard is stored: the API validates
 * with this and the web paints with this.
 *
 * - **Stored series** (`SERIE`): what is really counted, in aggregates per day (with channel
 *   and person) and per hour (with channel). Never a loose event.
 * - **Metrics** (`METRICAS`): what whoever builds a dashboard picks. Each one comes from one or
 *   several series (a sum, a maximum, how many distinct people…) and says how it can be
 *   grouped, filtered and painted.
 * - **Dashboards** (`dashboardSchema`): a name, a date range, whether it compares with the previous
 *   period and its widgets on a 12-column grid.
 *
 * All in UTC: a day is a UTC day. Only the heatmap (weekday × hour) is painted in the viewer's
 * time zone, because it comes from the hours, which are instants.
 */
import { z } from 'zod';

import type { Language } from './languages.js';
import { Permission, has } from './permissions.js';
import { snowflakeSchema } from './user.js';

// ---------------------------------------------------------------------------------------
// Permissions (docs/04)
// ---------------------------------------------------------------------------------------

/** Viewing the statistics and making your own dashboards. */
export function canViewStats(permissions: bigint): boolean {
  return has(permissions, Permission.VIEW_GUILD_INSIGHTS);
}

/**
 * Creating, editing, ordering and deleting the **shared** dashboards: viewing the statistics
 * and, also, managing the server. What everyone looking sees isn't changed by just anyone.
 */
export function canManageSharedDashboards(permissions: bigint): boolean {
  return canViewStats(permissions) && has(permissions, Permission.MANAGE_GUILD);
}

/**
 * Whether someone can touch a dashboard: a shared one (`ownerId` null), with both permissions;
 * a personal one, only its owner and while they can view the statistics. Nobody touches
 * someone else's personal dashboard, not even the server owner: they don't even see it.
 */
export function canEditDashboard(
  permissions: bigint,
  panel: { readonly ownerId: string | null },
  userId: string,
): boolean {
  if (panel.ownerId === null) return canManageSharedDashboards(permissions);
  return panel.ownerId === userId && canViewStats(permissions);
}

/** Whether someone can view a dashboard: shared ones, whoever views stats; personal ones, their owner. */
export function canViewDashboard(
  permissions: bigint,
  panel: { readonly ownerId: string | null },
  userId: string,
): boolean {
  if (!canViewStats(permissions)) return false;
  return panel.ownerId === null || panel.ownerId === userId;
}

// ---------------------------------------------------------------------------------------
// What's stored
// ---------------------------------------------------------------------------------------

/**
 * The series that are stored, with the number they carry in the `serie` column (smallint: in
 * tables that grow with every server, a number weighs less than a text). A number is never
 * reused: if a series stops being counted, its number stays reserved.
 *
 * `target_id` holds the channel (messages, voice, the invite) or the game; `user_id`, the
 * person (who writes, reacts or is in voice; who invites; who kicks or bans). Zero is "none".
 */
export const STAT_SERIES = {
  /** Text messages sent (not the system notices). Channel and author. */
  messages: 1,
  /** Of those, the ones with some attachment. */
  messagesWithAttachments: 2,
  /** Reactions added. Channel and who reacts. */
  reactions: 3,
  /** Seconds in a voice channel, sampled every minute. Channel and person. */
  voiceSeconds: 4,
  /** Server joins (by invite, from Discovery or when creating it). */
  joins: 5,
  /** Voluntary leaves. */
  leaves: 6,
  /** Kicks; `user_id` is who kicks. */
  kicks: 7,
  /** Bans; `user_id` is who bans. */
  bans: 8,
  /** Joins with an invite; `target_id` the invite's channel, `user_id` who created it. */
  inviteUses: 9,
  /** How many people were in voice at once, at most (`target_id` 0: the whole server; or a channel). */
  voicePeak: 10,
  /** How many people were online at once, at most (only servers whose statistics are viewed). */
  onlinePeak: 11,
  /** Minutes played by everyone on a catalogue game (`target_id`), sampled every 10 min. No person. */
  gameMinutes: 12,
} as const;

export type StatSeries = (typeof STAT_SERIES)[keyof typeof STAT_SERIES];

/** The ones that store their bucket's maximum instead of the sum. */
export const MAX_SERIES: ReadonlySet<StatSeries> = new Set([
  STAT_SERIES.voicePeak,
  STAT_SERIES.onlinePeak,
]);

/** How long hourly buckets are kept: what the heatmap and the hourly series get. */
export const HOURLY_RETENTION_DAYS = 90;
/**
 * How long daily buckets are kept: two years and a month, to be able to compare a year with
 * the previous one. What's older is deleted by a sweep every hour.
 */
export const DAILY_RETENTION_DAYS = 760;

/** How often who is in voice is sampled (and how much each sample adds). */
export const VOICE_SAMPLE_SECONDS = 60;
/** How often who is online and what they play is sampled (and how much each sample adds). */
export const ONLINE_SAMPLE_MINUTES = 10;
/**
 * Online presence and games are only measured in servers whose statistics someone opened less
 * than this ago: counting the presence of every member of every server every ten minutes
 * would be paying for data nobody looks at.
 */
export const ONLINE_TRACKING_VIEWED_DAYS = 30;

// ---------------------------------------------------------------------------------------
// Metric catalogue
// ---------------------------------------------------------------------------------------

export const METRIC_GROUPS = [
  'messages',
  'members',
  'voice',
  'invites',
  'activity',
  'games',
] as const;
export type MetricGroup = (typeof METRIC_GROUPS)[number];

export const GROUPINGS = [
  'none',
  'hour',
  'day',
  'week',
  'month',
  'channel',
  'member',
  'game',
  'weekday_hour',
] as const;
export type Grouping = (typeof GROUPINGS)[number];

export const TIME_GROUPINGS: readonly Grouping[] = ['hour', 'day', 'week', 'month'];
export const CATEGORY_GROUPINGS: readonly Grouping[] = ['channel', 'member', 'game'];

export const BREAKDOWNS = ['channel', 'member'] as const;
export type Breakdown = (typeof BREAKDOWNS)[number];

export const STAT_FILTERS = ['channel', 'member', 'role'] as const;
export type StatFilter = (typeof STAT_FILTERS)[number];

export const WIDGET_TYPES = [
  'number',
  'line',
  'area',
  'bar',
  'stacked_bar',
  'donut',
  'ranking',
  'heatmap',
  'list',
] as const;
export type WidgetType = (typeof WIDGET_TYPES)[number];

export const METRIC_IDS = [
  'messages',
  'attachments',
  'reactions',
  'active_writers',
  'voice_minutes',
  'voice_users',
  'voice_peak',
  'member_joins',
  'member_leaves',
  'member_kicks',
  'member_bans',
  'member_net',
  'member_total',
  'recent_joins',
  'invite_uses',
  'top_invites',
  'active_members',
  'online_peak',
  'game_hours',
] as const;
export type MetricId = (typeof METRIC_IDS)[number];

/**
 * How a metric's number comes out of its series:
 * - `sum`: the sum (messages, minutes…);
 * - `max`: the largest of the buckets (peaks);
 * - `distinct`: how many distinct people appear (who writes, who is active);
 * - `net`: joins minus leaves, kicks and bans;
 * - `total`: the members there were, backwards from the current ones (docs/02);
 * - `list`: it isn't a number, it's a list (latest joins, most used invites).
 */
export type MetricAggregate = 'sum' | 'max' | 'distinct' | 'net' | 'total' | 'list';
export type MetricUnit = 'count' | 'minutes' | 'hours' | 'people';

/** What a metric's widget is born with when added. */
export interface MetricDefaults {
  readonly type: WidgetType;
  readonly groupBy: Grouping;
}

export interface Metric {
  readonly id: MetricId;
  readonly group: MetricGroup;
  readonly unit: MetricUnit;
  readonly aggregate: MetricAggregate;
  /** The series it comes from. */
  readonly series: readonly StatSeries[];
  readonly groupings: readonly Grouping[];
  /** What it can be stacked by in `stacked_bar`. */
  readonly breakdowns: readonly Breakdown[];
  readonly filters: readonly StatFilter[];
  readonly types: readonly WidgetType[];
  /** What it's born with when added. */
  readonly defaults: MetricDefaults;
  /** Whether its number depends on the channels the viewer sees (docs/04: what's in a channel you don't see doesn't count). */
  readonly perChannel: boolean;
  /** Whether it carries named people: whoever turns off "Show me in server insights" doesn't show. */
  readonly withPeople: boolean;
}

const ALL_TIME: readonly Grouping[] = ['none', 'hour', 'day', 'week', 'month'];
const BY_DAYS: readonly Grouping[] = ['none', 'day', 'week', 'month'];
const TIME_CHARTS: readonly WidgetType[] = ['number', 'line', 'area', 'bar'];
const ALL_CHARTS: readonly WidgetType[] = [
  'number',
  'line',
  'area',
  'bar',
  'stacked_bar',
  'donut',
  'ranking',
  'heatmap',
];

/** What channel-and-person metrics share (messages, attachments, reactions, voice). */
function byPeopleAndChannels(
  id: MetricId,
  group: MetricGroup,
  seriesId: StatSeries,
  unit: MetricUnit,
  defaults: MetricDefaults,
): Metric {
  return {
    id,
    group,
    unit,
    aggregate: 'sum',
    series: [seriesId],
    groupings: [...ALL_TIME, 'channel', 'member', 'weekday_hour'],
    breakdowns: ['channel', 'member'],
    filters: ['channel', 'member', 'role'],
    types: ALL_CHARTS,
    defaults,
    perChannel: true,
    withPeople: true,
  };
}

const METRIC_LIST: readonly Metric[] = [
  byPeopleAndChannels('messages', 'messages', STAT_SERIES.messages, 'count', {
    type: 'line',
    groupBy: 'day',
  }),
  byPeopleAndChannels('attachments', 'messages', STAT_SERIES.messagesWithAttachments, 'count', {
    type: 'bar',
    groupBy: 'day',
  }),
  byPeopleAndChannels('reactions', 'messages', STAT_SERIES.reactions, 'count', {
    type: 'number',
    groupBy: 'none',
  }),
  {
    id: 'active_writers',
    group: 'messages',
    unit: 'people',
    aggregate: 'distinct',
    series: [STAT_SERIES.messages],
    groupings: BY_DAYS,
    breakdowns: [],
    filters: ['channel', 'role'],
    types: TIME_CHARTS,
    defaults: { type: 'number', groupBy: 'none' },
    perChannel: true,
    withPeople: false,
  },
  byPeopleAndChannels('voice_minutes', 'voice', STAT_SERIES.voiceSeconds, 'minutes', {
    type: 'area',
    groupBy: 'day',
  }),
  {
    id: 'voice_users',
    group: 'voice',
    unit: 'people',
    aggregate: 'distinct',
    series: [STAT_SERIES.voiceSeconds],
    groupings: BY_DAYS,
    breakdowns: [],
    filters: ['channel', 'role'],
    types: TIME_CHARTS,
    defaults: { type: 'number', groupBy: 'none' },
    perChannel: true,
    withPeople: false,
  },
  {
    id: 'voice_peak',
    group: 'voice',
    unit: 'people',
    aggregate: 'max',
    series: [STAT_SERIES.voicePeak],
    groupings: [...ALL_TIME, 'channel'],
    breakdowns: [],
    filters: ['channel'],
    types: ['number', 'line', 'bar', 'ranking'],
    defaults: { type: 'line', groupBy: 'day' },
    perChannel: true,
    withPeople: false,
  },
  {
    id: 'member_joins',
    group: 'members',
    unit: 'count',
    aggregate: 'sum',
    series: [STAT_SERIES.joins],
    groupings: [...ALL_TIME, 'weekday_hour'],
    breakdowns: [],
    filters: [],
    types: [...TIME_CHARTS, 'heatmap'],
    defaults: { type: 'bar', groupBy: 'day' },
    perChannel: false,
    withPeople: false,
  },
  {
    id: 'member_leaves',
    group: 'members',
    unit: 'count',
    aggregate: 'sum',
    series: [STAT_SERIES.leaves],
    groupings: ALL_TIME,
    breakdowns: [],
    filters: [],
    types: TIME_CHARTS,
    defaults: { type: 'bar', groupBy: 'day' },
    perChannel: false,
    withPeople: false,
  },
  {
    id: 'member_kicks',
    group: 'members',
    unit: 'count',
    aggregate: 'sum',
    series: [STAT_SERIES.kicks],
    groupings: [...BY_DAYS, 'member'],
    breakdowns: [],
    filters: ['member', 'role'],
    types: [...TIME_CHARTS, 'ranking', 'donut'],
    defaults: { type: 'number', groupBy: 'none' },
    perChannel: false,
    withPeople: true,
  },
  {
    id: 'member_bans',
    group: 'members',
    unit: 'count',
    aggregate: 'sum',
    series: [STAT_SERIES.bans],
    groupings: [...BY_DAYS, 'member'],
    breakdowns: [],
    filters: ['member', 'role'],
    types: [...TIME_CHARTS, 'ranking', 'donut'],
    defaults: { type: 'number', groupBy: 'none' },
    perChannel: false,
    withPeople: true,
  },
  {
    id: 'member_net',
    group: 'members',
    unit: 'count',
    aggregate: 'net',
    series: [STAT_SERIES.joins, STAT_SERIES.leaves, STAT_SERIES.kicks, STAT_SERIES.bans],
    groupings: BY_DAYS,
    breakdowns: [],
    filters: [],
    types: TIME_CHARTS,
    defaults: { type: 'number', groupBy: 'none' },
    perChannel: false,
    withPeople: false,
  },
  {
    id: 'member_total',
    group: 'members',
    unit: 'count',
    aggregate: 'total',
    series: [STAT_SERIES.joins, STAT_SERIES.leaves, STAT_SERIES.kicks, STAT_SERIES.bans],
    groupings: BY_DAYS,
    breakdowns: [],
    filters: [],
    types: ['number', 'line', 'area'],
    defaults: { type: 'area', groupBy: 'day' },
    perChannel: false,
    withPeople: false,
  },
  {
    id: 'recent_joins',
    group: 'members',
    unit: 'people',
    aggregate: 'list',
    series: [],
    groupings: ['none'],
    breakdowns: [],
    filters: [],
    types: ['list'],
    defaults: { type: 'list', groupBy: 'none' },
    perChannel: false,
    withPeople: true,
  },
  {
    id: 'invite_uses',
    group: 'invites',
    unit: 'count',
    aggregate: 'sum',
    series: [STAT_SERIES.inviteUses],
    groupings: [...BY_DAYS, 'member', 'channel'],
    breakdowns: [],
    filters: ['member', 'role'],
    types: [...TIME_CHARTS, 'ranking', 'donut'],
    defaults: { type: 'ranking', groupBy: 'member' },
    perChannel: true,
    withPeople: true,
  },
  {
    id: 'top_invites',
    group: 'invites',
    unit: 'count',
    aggregate: 'list',
    series: [],
    groupings: ['none'],
    breakdowns: [],
    filters: [],
    types: ['list'],
    defaults: { type: 'list', groupBy: 'none' },
    perChannel: false,
    withPeople: true,
  },
  {
    id: 'active_members',
    group: 'activity',
    unit: 'people',
    aggregate: 'distinct',
    series: [STAT_SERIES.messages, STAT_SERIES.voiceSeconds],
    groupings: BY_DAYS,
    breakdowns: [],
    filters: ['role'],
    types: TIME_CHARTS,
    defaults: { type: 'line', groupBy: 'day' },
    perChannel: true,
    withPeople: false,
  },
  {
    id: 'online_peak',
    group: 'activity',
    unit: 'people',
    aggregate: 'max',
    series: [STAT_SERIES.onlinePeak],
    groupings: ALL_TIME,
    breakdowns: [],
    filters: [],
    types: TIME_CHARTS,
    defaults: { type: 'line', groupBy: 'day' },
    perChannel: false,
    withPeople: false,
  },
  {
    id: 'game_hours',
    group: 'games',
    unit: 'hours',
    aggregate: 'sum',
    series: [STAT_SERIES.gameMinutes],
    groupings: [...BY_DAYS, 'game'],
    breakdowns: [],
    filters: [],
    types: [...TIME_CHARTS, 'ranking', 'donut'],
    defaults: { type: 'ranking', groupBy: 'game' },
    perChannel: false,
    withPeople: false,
  },
];

export const METRICS: Readonly<Record<MetricId, Metric>> = Object.fromEntries(
  METRIC_LIST.map((metric) => [metric.id, metric]),
) as Record<MetricId, Metric>;

/** A group's metrics, in catalogue order. */
export function metricsInGroup(group: MetricGroup): Metric[] {
  return METRIC_LIST.filter((metric) => metric.group === group);
}

/** Whether a widget type can paint a grouping (without looking at the metric). */
export function widgetTypeSupportsGrouping(type: WidgetType, grouping: Grouping): boolean {
  switch (type) {
    case 'number':
    case 'list':
      return grouping === 'none';
    case 'line':
    case 'area':
    case 'stacked_bar':
      return TIME_GROUPINGS.includes(grouping);
    case 'bar':
      return TIME_GROUPINGS.includes(grouping) || CATEGORY_GROUPINGS.includes(grouping);
    case 'donut':
    case 'ranking':
      return CATEGORY_GROUPINGS.includes(grouping);
    case 'heatmap':
      return grouping === 'weekday_hour';
  }
}

/** The groupings a metric can be painted with for a type. */
export function groupingsFor(metric: MetricId, type: WidgetType): Grouping[] {
  return METRICS[metric].groupings.filter((a) => widgetTypeSupportsGrouping(type, a));
}

// ---------------------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------------------

/** A UTC day, `YYYY-MM-DD`. */
export const statsDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, { message: 'A date is YYYY-MM-DD.' })
  .refine((text) => !Number.isNaN(Date.parse(`${text}T00:00:00Z`)) && isRealDate(text), {
    message: 'That date doesn’t exist.',
  });

function isRealDate(text: string): boolean {
  return new Date(`${text}T00:00:00Z`).toISOString().slice(0, 10) === text;
}

export const RANGE_PRESETS = ['7d', '30d', '90d', '365d'] as const;
export type RangePreset = (typeof RANGE_PRESETS)[number];

/** The longest that can be asked for at once (a leap year and a day). */
export const MAX_RANGE_DAYS = 367;

export const statsRangeSchema = z.union([
  z.strictObject({ preset: z.enum(RANGE_PRESETS) }),
  z
    .strictObject({ from: statsDateSchema, to: statsDateSchema })
    .refine((r) => r.from <= r.to, { message: 'The range ends before it starts.' })
    .refine((r) => daysBetween(r.from, r.to) + 1 <= MAX_RANGE_DAYS, {
      message: 'A range is a year at most.',
    }),
]);
export type StatsRange = z.infer<typeof statsRangeSchema>;

const DAY_MS = 86_400_000;

/** `YYYY-MM-DD` of the instant, in UTC. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Adds days to a `YYYY-MM-DD` date. */
export function addDays(day: string, days: number): string {
  return utcDay(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS);
}

/** Days from `from` to `to` (0 if they're the same). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

export interface Period {
  /** First day, included. */
  readonly from: string;
  /** Last day, included. */
  readonly to: string;
}

/**
 * The period of a range as seen today. "7 days" are today and the six before; a custom one
 * stays as it is, without going past today or past what's stored.
 */
export function resolveRange(range: StatsRange, today: string): Period {
  if ('preset' in range) {
    const days = Number.parseInt(range.preset, 10);
    return { from: addDays(today, -(days - 1)), to: today };
  }
  const first = addDays(today, -(DAILY_RETENTION_DAYS - 1));
  let to = range.to > today ? today : range.to;
  if (to < first) to = first;
  const from = range.from < first ? first : range.from;
  return { from: from > to ? to : from, to };
}

/** The period of the same length right before (to compare). */
export function previousPeriod(period: Period): Period {
  const days = daysBetween(period.from, period.to) + 1;
  return { from: addDays(period.from, -days), to: addDays(period.from, -1) };
}

/** The most asked for by hours: a month (744 points). More is cut to the latest. */
export const MAX_HOURLY_DAYS = 31;

/**
 * The period that's really computed for a grouping. By hours, the last month at most; the
 * heatmap, whatever hours there are (90 days). The rest, as is. It's cut from the start:
 * what's recent is what's looked at.
 */
export function effectivePeriod(period: Period, grouping: Grouping, today: string): Period {
  let from = period.from;
  if (grouping === 'hour') {
    const min = addDays(period.to, -(MAX_HOURLY_DAYS - 1));
    if (from < min) from = min;
  }
  if (grouping === 'hour' || grouping === 'weekday_hour') {
    const firstHour = addDays(today, -(HOURLY_RETENTION_DAYS - 1));
    if (from < firstHour) from = firstHour;
  }
  return { from: from > period.to ? period.to : from, to: period.to };
}

/** An IANA time zone ("Europe/Madrid") or `UTC`. Whoever uses it really checks it. */
export const timeZoneSchema = z
  .string()
  .max(64)
  .regex(/^(UTC|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+){1,2})$/, { message: 'Unknown time zone.' });

// ---------------------------------------------------------------------------------------
// Dashboards and widgets
// ---------------------------------------------------------------------------------------

/** Grid columns. On mobile, a single column with the widgets in their order. */
export const GRID_COLUMNS = 12;
/** Caps (cost): shared dashboards per server, personal ones per person and server, widgets per dashboard. */
export const MAX_SHARED_DASHBOARDS = 20;
export const MAX_PERSONAL_DASHBOARDS = 20;
export const MAX_WIDGETS_PER_DASHBOARD = 24;
/** What's shown in a ranking or a list. */
export const ROW_LIMIT = { min: 3, max: 25, defaultValue: 10 } as const;

/** The minimum size of each type, in cells (width × height). */
export const MIN_WIDGET_SIZE: Readonly<Record<WidgetType, { w: number; h: number }>> = {
  number: { w: 2, h: 2 },
  line: { w: 3, h: 3 },
  area: { w: 3, h: 3 },
  bar: { w: 3, h: 3 },
  stacked_bar: { w: 4, h: 3 },
  donut: { w: 3, h: 3 },
  ranking: { w: 3, h: 3 },
  heatmap: { w: 6, h: 4 },
  list: { w: 3, h: 3 },
};

const NO_CONTROL = /^[^\p{Cc}]*$/u;

export const widgetIdSchema = z.string().regex(/^[a-z0-9]{6,16}$/, {
  message: 'Invalid widget ID.',
});

export const widgetFiltersSchema = z.strictObject({
  channelIds: z.array(snowflakeSchema).max(10).optional(),
  userIds: z.array(snowflakeSchema).max(10).optional(),
  roleId: snowflakeSchema.optional(),
});
export type WidgetFilters = z.infer<typeof widgetFiltersSchema>;

export const widgetLayoutSchema = z
  .strictObject({
    x: z
      .number()
      .int()
      .min(0)
      .max(GRID_COLUMNS - 1),
    y: z.number().int().min(0).max(1000),
    w: z.number().int().min(1).max(GRID_COLUMNS),
    h: z.number().int().min(1).max(12),
  })
  .refine((p) => p.x + p.w <= GRID_COLUMNS, {
    message: 'The widget doesn’t fit in the grid.',
  });
export type WidgetLayout = z.infer<typeof widgetLayoutSchema>;

/** What's needed to compute a widget: without a title or a place on the grid. */
const widgetQueryBase = z.strictObject({
  id: widgetIdSchema,
  type: z.enum(WIDGET_TYPES),
  metric: z.enum(METRIC_IDS),
  groupBy: z.enum(GROUPINGS),
  breakdown: z.enum(BREAKDOWNS).nullable(),
  filters: widgetFiltersSchema,
  limit: z.number().int().min(ROW_LIMIT.min).max(ROW_LIMIT.max),
  /** Its own, or `null`: the dashboard's. */
  range: statsRangeSchema.nullable(),
});

type UnvalidatedWidgetQuery = z.infer<typeof widgetQueryBase>;

/**
 * Why a combination isn't valid, or `null`. It's what the API checks when saving and querying,
 * and the web editor before letting you choose.
 */
export function invalidWidgetReason(widget: UnvalidatedWidgetQuery): string | null {
  const metric = METRICS[widget.metric];
  if (!metric.types.includes(widget.type)) return 'That chart doesn’t fit that metric.';
  if (!metric.groupings.includes(widget.groupBy)) return 'That metric can’t be grouped that way.';
  if (!widgetTypeSupportsGrouping(widget.type, widget.groupBy))
    return 'That chart can’t show that grouping.';
  if (widget.type === 'stacked_bar') {
    if (widget.breakdown === null || !metric.breakdowns.includes(widget.breakdown)) {
      return 'A stacked bar needs something to stack by.';
    }
  } else if (widget.breakdown !== null) {
    return 'Only a stacked bar is stacked.';
  }
  const { channelIds, userIds, roleId } = widget.filters;
  if (channelIds?.length && !metric.filters.includes('channel')) return 'No channel filter here.';
  if (userIds?.length && !metric.filters.includes('member')) return 'No member filter here.';
  if (roleId !== undefined && !metric.filters.includes('role')) return 'No role filter here.';
  // What goes by hours comes from `stats_hourly`, which stores no people (docs/02).
  const hourly = widget.groupBy === 'hour' || widget.groupBy === 'weekday_hour';
  if (hourly && (Boolean(userIds?.length) || roleId !== undefined)) {
    return 'By the hour there are no people: no member or role filter.';
  }
  return null;
}

export const widgetQuerySchema = widgetQueryBase.superRefine((widget, ctx) => {
  const reason = invalidWidgetReason(widget);
  if (reason) ctx.addIssue({ code: 'custom', message: reason });
});
export type WidgetQuery = z.infer<typeof widgetQuerySchema>;

export const widgetSchema = widgetQueryBase
  .extend({
    title: z.string().trim().max(60).regex(NO_CONTROL).nullable(),
    layout: widgetLayoutSchema,
  })
  .superRefine((widget, ctx) => {
    const reason = invalidWidgetReason(widget);
    if (reason) ctx.addIssue({ code: 'custom', message: reason });
    const min = MIN_WIDGET_SIZE[widget.type];
    if (widget.layout.w < min.w || widget.layout.h < min.h) {
      ctx.addIssue({ code: 'custom', message: 'The widget is smaller than its chart allows.' });
    }
  });
export type Widget = z.infer<typeof widgetSchema>;

const dashboardNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(NO_CONTROL, { message: 'That name has characters that can’t be displayed.' });

const widgetsSchema = z
  .array(widgetSchema)
  .max(MAX_WIDGETS_PER_DASHBOARD)
  .refine((widgets) => new Set(widgets.map((w) => w.id)).size === widgets.length, {
    message: 'Two widgets have the same ID.',
  });

/** What's sent when creating a dashboard. */
export const createDashboardSchema = z.strictObject({
  /** Shared (everyone who views statistics sees it) or only yours. */
  shared: z.boolean(),
  name: dashboardNameSchema,
  widgets: widgetsSchema,
  range: statsRangeSchema,
  compare: z.boolean(),
});
export type CreateDashboard = z.infer<typeof createDashboardSchema>;

/** What's sent when editing: what changes. A dashboard doesn't go from shared to personal. */
export const updateDashboardSchema = z
  .strictObject({
    name: dashboardNameSchema,
    widgets: widgetsSchema,
    range: statsRangeSchema,
    compare: z.boolean(),
  })
  .partial();
export type UpdateDashboard = z.infer<typeof updateDashboardSchema>;

/** Ordering the dashboards of a section (the shared ones or yours), in full. */
export const reorderDashboardsSchema = z.strictObject({
  shared: z.boolean(),
  ids: z
    .array(snowflakeSchema)
    .max(Math.max(MAX_SHARED_DASHBOARDS, MAX_PERSONAL_DASHBOARDS))
    .refine((ids) => new Set(ids).size === ids.length, { message: 'Repeated panels.' }),
});

export const dashboardSchema = z.object({
  id: snowflakeSchema,
  guildId: snowflakeSchema,
  /** `null`: shared. */
  ownerId: snowflakeSchema.nullable(),
  name: z.string(),
  position: z.number().int(),
  widgets: z.array(widgetSchema),
  range: statsRangeSchema,
  compare: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Dashboard = z.infer<typeof dashboardSchema>;

/** `GET /guilds/:id/stats/dashboards`. */
export interface ServerDashboards {
  readonly shared: Dashboard[];
  readonly mine: Dashboard[];
  /** Whether the requester can create and edit the shared ones. */
  readonly canManageShared: boolean;
  /**
   * Whether the API is still counting what came before the statistics (the first time they're
   * opened; docs/02, backfill). When done it notifies with `STATS_DASHBOARDS_UPDATE`.
   */
  readonly backfilling: boolean;
}

// ---------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------

/** `POST /guilds/:id/stats/query`: several widgets at once, which is opening a dashboard. */
export const statsQuerySchema = z.strictObject({
  widgets: z
    .array(widgetQuerySchema)
    .min(1)
    .max(MAX_WIDGETS_PER_DASHBOARD)
    .refine((widgets) => new Set(widgets.map((w) => w.id)).size === widgets.length, {
      message: 'Two widgets have the same ID.',
    }),
  range: statsRangeSchema,
  compare: z.boolean(),
  tz: timeZoneSchema,
});
export type StatsQuery = z.infer<typeof statsQuerySchema>;

/** A person, a channel or a game in a result, with just enough to paint it. */
export interface ResultLabel {
  readonly id: string;
  /** The name; `null` if it no longer exists (a deleted channel, a game removed from the catalogue). */
  readonly name: string | null;
  /** A person's avatar or a game's icon (IGDB `image_id`), if it has one. */
  readonly avatarUrl?: string | null;
  readonly accentColor?: number | null;
}

export type WidgetResult =
  | {
      readonly kind: 'number';
      readonly value: number;
      readonly previous: number | null;
    }
  | {
      readonly kind: 'series';
      /** The start of each bucket: `YYYY-MM-DD` (day, week, month) or an ISO instant (hour). */
      readonly buckets: string[];
      readonly values: number[];
      /** The previous period, bucket by bucket, if comparing. */
      readonly previous: number[] | null;
    }
  | {
      readonly kind: 'stacked';
      readonly buckets: string[];
      /** The largest of the period and, if there's more, `others` with the rest. */
      readonly series: {
        readonly item: ResultLabel | 'others';
        readonly values: number[];
      }[];
    }
  | {
      readonly kind: 'categories';
      readonly items: (ResultLabel & { readonly value: number })[];
      /** What's left outside the limit, added up. */
      readonly others: number;
      readonly total: number;
    }
  | {
      readonly kind: 'heatmap';
      /** 7 × 24: Monday to Sunday and 0 to 23, in the viewer's time zone. */
      readonly cells: number[];
    }
  | {
      readonly kind: 'joins';
      readonly items: {
        readonly user: ResultLabel;
        readonly joinedAt: string;
      }[];
    }
  | {
      readonly kind: 'invites';
      readonly items: {
        readonly code: string;
        readonly uses: number;
        readonly maxUses: number | null;
        readonly inviter: ResultLabel | null;
        readonly channel: ResultLabel | null;
        readonly expiresAt: string | null;
        /**
         * The server's custom invite link (Tier 2, docs/06), which isn't from `invites`: no
         * creator, no channel and no expiry. Optional: an older API doesn't send it.
         */
        readonly custom?: boolean;
      }[];
    };

export interface PeriodResult {
  /** The period that was really computed (the range's, cut if the grouping asks for it). */
  readonly from: string;
  readonly to: string;
  readonly result: WidgetResult;
}

export interface StatsResponse {
  /** When the oldest part of the response was computed (queries are cached for a minute). */
  readonly generatedAt: string;
  readonly results: Record<string, PeriodResult>;
}

// ---------------------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------------------

/** A new widget id: six to sixteen letters and digits. */
export function newWidgetId(random: () => number = Math.random): string {
  let id = '';
  while (id.length < 10) id += Math.floor(random() * 36).toString(36);
  return id;
}

type Piece = Omit<Widget, 'id' | 'filters' | 'limit' | 'range' | 'breakdown' | 'title'> &
  Partial<Pick<Widget, 'breakdown' | 'limit' | 'title'>>;

function build(pieces: readonly Piece[], random?: () => number): Widget[] {
  return pieces.map((piece) => ({
    id: newWidgetId(random),
    title: piece.title ?? null,
    type: piece.type,
    metric: piece.metric,
    groupBy: piece.groupBy,
    breakdown: piece.breakdown ?? null,
    filters: {},
    limit: piece.limit ?? ROW_LIMIT.defaultValue,
    range: null,
    layout: piece.layout,
  }));
}

const n = (metric: MetricId, x: number, y: number): Piece => ({
  type: 'number',
  metric,
  groupBy: 'none',
  layout: { x, y, w: 3, h: 2 },
});

export const DASHBOARD_TEMPLATES = [
  'overview',
  'growth',
  'conversation',
  'voice',
  'activity',
  'blank',
] as const;
export type DashboardTemplate = (typeof DASHBOARD_TEMPLATES)[number];

const PIECES: Readonly<Record<DashboardTemplate, readonly Piece[]>> = {
  overview: [
    n('messages', 0, 0),
    n('active_members', 3, 0),
    n('member_joins', 6, 0),
    n('voice_minutes', 9, 0),
    { type: 'line', metric: 'messages', groupBy: 'day', layout: { x: 0, y: 2, w: 8, h: 4 } },
    {
      type: 'ranking',
      metric: 'messages',
      groupBy: 'channel',
      limit: 5,
      layout: { x: 8, y: 2, w: 4, h: 4 },
    },
    {
      type: 'area',
      metric: 'member_total',
      groupBy: 'day',
      layout: { x: 0, y: 6, w: 6, h: 4 },
    },
    {
      type: 'heatmap',
      metric: 'messages',
      groupBy: 'weekday_hour',
      layout: { x: 6, y: 6, w: 6, h: 4 },
    },
    {
      type: 'ranking',
      metric: 'messages',
      groupBy: 'member',
      limit: 5,
      layout: { x: 0, y: 10, w: 4, h: 4 },
    },
    {
      type: 'ranking',
      metric: 'voice_minutes',
      groupBy: 'member',
      limit: 5,
      layout: { x: 4, y: 10, w: 4, h: 4 },
    },
    {
      type: 'list',
      metric: 'recent_joins',
      groupBy: 'none',
      limit: 5,
      layout: { x: 8, y: 10, w: 4, h: 4 },
    },
  ],
  growth: [
    n('member_total', 0, 0),
    n('member_joins', 3, 0),
    n('member_leaves', 6, 0),
    n('member_net', 9, 0),
    { type: 'area', metric: 'member_total', groupBy: 'day', layout: { x: 0, y: 2, w: 8, h: 4 } },
    { type: 'list', metric: 'recent_joins', groupBy: 'none', layout: { x: 8, y: 2, w: 4, h: 4 } },
    { type: 'bar', metric: 'member_joins', groupBy: 'day', layout: { x: 0, y: 6, w: 6, h: 4 } },
    { type: 'bar', metric: 'member_leaves', groupBy: 'day', layout: { x: 6, y: 6, w: 6, h: 4 } },
    {
      type: 'ranking',
      metric: 'invite_uses',
      groupBy: 'member',
      layout: { x: 0, y: 10, w: 6, h: 4 },
    },
    { type: 'list', metric: 'top_invites', groupBy: 'none', layout: { x: 6, y: 10, w: 6, h: 4 } },
  ],
  conversation: [
    n('messages', 0, 0),
    n('active_writers', 3, 0),
    n('attachments', 6, 0),
    n('reactions', 9, 0),
    {
      type: 'stacked_bar',
      metric: 'messages',
      groupBy: 'day',
      breakdown: 'channel',
      layout: { x: 0, y: 2, w: 8, h: 4 },
    },
    {
      type: 'donut',
      metric: 'messages',
      groupBy: 'channel',
      limit: 5,
      layout: { x: 8, y: 2, w: 4, h: 4 },
    },
    {
      type: 'heatmap',
      metric: 'messages',
      groupBy: 'weekday_hour',
      layout: { x: 0, y: 6, w: 7, h: 4 },
    },
    { type: 'ranking', metric: 'messages', groupBy: 'member', layout: { x: 7, y: 6, w: 5, h: 4 } },
  ],
  voice: [
    n('voice_minutes', 0, 0),
    n('voice_users', 3, 0),
    n('voice_peak', 6, 0),
    n('online_peak', 9, 0),
    { type: 'area', metric: 'voice_minutes', groupBy: 'day', layout: { x: 0, y: 2, w: 8, h: 4 } },
    {
      type: 'donut',
      metric: 'voice_minutes',
      groupBy: 'channel',
      limit: 5,
      layout: { x: 8, y: 2, w: 4, h: 4 },
    },
    {
      type: 'heatmap',
      metric: 'voice_minutes',
      groupBy: 'weekday_hour',
      layout: { x: 0, y: 6, w: 7, h: 4 },
    },
    {
      type: 'ranking',
      metric: 'voice_minutes',
      groupBy: 'member',
      layout: { x: 7, y: 6, w: 5, h: 4 },
    },
  ],
  activity: [
    n('active_members', 0, 0),
    n('active_writers', 3, 0),
    n('voice_users', 6, 0),
    n('online_peak', 9, 0),
    { type: 'line', metric: 'active_members', groupBy: 'day', layout: { x: 0, y: 2, w: 6, h: 4 } },
    { type: 'bar', metric: 'active_members', groupBy: 'week', layout: { x: 6, y: 2, w: 6, h: 4 } },
    { type: 'line', metric: 'online_peak', groupBy: 'day', layout: { x: 0, y: 6, w: 6, h: 4 } },
    { type: 'ranking', metric: 'game_hours', groupBy: 'game', layout: { x: 6, y: 6, w: 6, h: 4 } },
  ],
  blank: [],
};

/** A template's widgets, with new ids. */
export function templateWidgets(template: DashboardTemplate, random?: () => number): Widget[] {
  return build(PIECES[template], random);
}

/** The dashboard every server has the first time someone opens its statistics. */
export const DEFAULT_DASHBOARD_TEMPLATE: DashboardTemplate = 'overview';

/** Its name, in the language of whoever opens it first (what the app creates for you, docs/00). */
export const DEFAULT_DASHBOARD_NAME: Record<Language, string> = {
  es: 'Resumen',
  en: 'Overview',
  'pt-BR': 'Visão geral',
  fr: 'Vue d’ensemble',
  de: 'Übersicht',
  it: 'Panoramica',
  ru: 'Обзор',
  ja: '概要',
  tr: 'Genel bakış',
  pl: 'Przegląd',
};

/** The range a dashboard is born with. */
export const DEFAULT_RANGE: StatsRange = { preset: '30d' };

// ---------------------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------------------

function cell(value: string | number | null): string {
  if (value === null) return '';
  const text = String(value);
  // A cell starting with =, +, - or @ would be executed by a spreadsheet: an apostrophe is
  // put in front (formula injection).
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/**
 * A widget's data as CSV, with the headers in English (technical data). No translated names:
 * a day is `2026-10-12`, an hour is an ISO instant in UTC.
 */
export function resultToCsv(result: WidgetResult): string {
  const rows: (string | number | null)[][] = [];
  switch (result.kind) {
    case 'number':
      rows.push(['value', 'previous'], [result.value, result.previous]);
      break;
    case 'series':
      rows.push(result.previous ? ['bucket', 'value', 'previous'] : ['bucket', 'value']);
      result.buckets.forEach((bucket, i) => {
        const row: (string | number | null)[] = [bucket, result.values[i] ?? 0];
        if (result.previous) row.push(result.previous[i] ?? 0);
        rows.push(row);
      });
      break;
    case 'stacked':
      rows.push(['bucket', 'id', 'name', 'value']);
      for (const stack of result.series) {
        result.buckets.forEach((bucket, i) => {
          const item = stack.item;
          rows.push([
            bucket,
            item === 'others' ? 'others' : item.id,
            item === 'others' ? 'others' : item.name,
            stack.values[i] ?? 0,
          ]);
        });
      }
      break;
    case 'categories':
      rows.push(['id', 'name', 'value']);
      for (const item of result.items) rows.push([item.id, item.name, item.value]);
      if (result.others > 0) rows.push(['others', 'others', result.others]);
      break;
    case 'heatmap': {
      rows.push(['weekday', 'hour', 'value']);
      const days = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
      result.cells.forEach((value, i) => {
        rows.push([days[Math.floor(i / 24)] ?? '', i % 24, value]);
      });
      break;
    }
    case 'joins':
      rows.push(['user_id', 'name', 'joined_at']);
      for (const item of result.items) rows.push([item.user.id, item.user.name, item.joinedAt]);
      break;
    case 'invites':
      rows.push([
        'code',
        'uses',
        'max_uses',
        'inviter_id',
        'inviter_name',
        'channel',
        'expires_at',
      ]);
      for (const item of result.items) {
        rows.push([
          item.code,
          item.uses,
          item.maxUses,
          item.inviter?.id ?? null,
          item.inviter?.name ?? null,
          item.channel?.name ?? null,
          item.expiresAt,
        ]);
      }
      break;
  }
  return `${rows.map((row) => row.map(cell).join(',')).join('\r\n')}\r\n`;
}
