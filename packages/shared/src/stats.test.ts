import { describe, expect, it } from 'vitest';

import { LANGUAGES } from './languages.js';
import {
  GROUPINGS,
  DAILY_RETENTION_DAYS,
  HOURLY_RETENTION_DAYS,
  METRIC_GROUPS,
  MAX_WIDGETS_PER_DASHBOARD,
  METRICS,
  METRIC_IDS,
  DEFAULT_DASHBOARD_NAME,
  DASHBOARD_TEMPLATES,
  STAT_SERIES,
  MIN_WIDGET_SIZE,
  WIDGET_TYPES,
  groupingsFor,
  statsQuerySchema,
  createDashboardSchema,
  updateDashboardSchema,
  metricsInGroup,
  invalidWidgetReason,
  newWidgetId,
  previousPeriod,
  effectivePeriod,
  statsRangeSchema,
  resolveRange,
  resultToCsv,
  addDays,
  widgetTypeSupportsGrouping,
  widgetSchema,
  templateWidgets,
  timeZoneSchema,
  type Period,
  type Widget,
} from './stats.js';

function widget(extra: Partial<Widget> = {}): Widget {
  return {
    id: 'abc123',
    type: 'line',
    metric: 'messages',
    groupBy: 'day',
    breakdown: null,
    filters: {},
    limit: 10,
    range: null,
    title: null,
    layout: { x: 0, y: 0, w: 6, h: 4 },
    ...extra,
  };
}

describe('metric catalogue', () => {
  it('each metric is coherent: its types and groupings can be combined', () => {
    for (const id of METRIC_IDS) {
      const metric = METRICS[id];
      expect(metric.id).toBe(id);
      expect(METRIC_GROUPS).toContain(metric.group);
      // What it brings by default is valid.
      expect(metric.types).toContain(metric.defaults.type);
      expect(metric.groupings).toContain(metric.defaults.groupBy);
      expect(widgetTypeSupportsGrouping(metric.defaults.type, metric.defaults.groupBy)).toBe(true);
      // Each type it supports has at least one grouping to be painted with.
      for (const type of metric.types) expect(groupingsFor(id, type).length).toBeGreaterThan(0);
      // The ones that stack say so.
      if (metric.types.includes('stacked_bar')) expect(metric.breakdowns.length).toBeGreaterThan(0);
      // What isn't a list comes from some stored series.
      if (metric.aggregate !== 'list') expect(metric.series.length).toBeGreaterThan(0);
    }
  });

  it('each group has metrics and all of them are in some group', () => {
    const all = METRIC_GROUPS.flatMap((group) => metricsInGroup(group).map((m) => m.id));
    expect(new Set(all)).toEqual(new Set(METRIC_IDS));
    for (const group of METRIC_GROUPS) expect(metricsInGroup(group).length).toBeGreaterThan(0);
  });

  it('series numbers do not repeat', () => {
    const numbers = Object.values(STAT_SERIES);
    expect(new Set(numbers).size).toBe(numbers.length);
  });

  it('metrics with people are not counted per head without their permission', () => {
    // The "how many people" ones carry no names: they have no per-person grouping.
    for (const id of METRIC_IDS) {
      const metric = METRICS[id];
      if (metric.groupings.includes('member')) expect(metric.withPeople).toBe(true);
    }
  });

  it('each widget type knows which groupings it paints', () => {
    expect(widgetTypeSupportsGrouping('number', 'none')).toBe(true);
    expect(widgetTypeSupportsGrouping('number', 'day')).toBe(false);
    expect(widgetTypeSupportsGrouping('line', 'day')).toBe(true);
    expect(widgetTypeSupportsGrouping('line', 'channel')).toBe(false);
    expect(widgetTypeSupportsGrouping('bar', 'channel')).toBe(true);
    expect(widgetTypeSupportsGrouping('donut', 'member')).toBe(true);
    expect(widgetTypeSupportsGrouping('donut', 'week')).toBe(false);
    expect(widgetTypeSupportsGrouping('heatmap', 'weekday_hour')).toBe(true);
    expect(widgetTypeSupportsGrouping('heatmap', 'hour')).toBe(false);
    for (const type of WIDGET_TYPES) {
      expect(GROUPINGS.some((a) => widgetTypeSupportsGrouping(type, a))).toBe(true);
    }
  });
});

describe('validating a widget', () => {
  it('a well-formed one passes', () => {
    expect(widgetSchema.safeParse(widget()).success).toBe(true);
  });

  it('the type has to match the metric and the grouping', () => {
    expect(invalidWidgetReason(widget({ type: 'heatmap', groupBy: 'day' }))).not.toBeNull();
    expect(invalidWidgetReason(widget({ metric: 'member_total', type: 'donut' }))).not.toBeNull();
    expect(
      invalidWidgetReason(widget({ metric: 'recent_joins', type: 'list', groupBy: 'none' })),
    ).toBeNull();
    expect(
      invalidWidgetReason(widget({ metric: 'active_writers', groupBy: 'member', type: 'bar' })),
    ).not.toBeNull();
  });

  it('stacked bars need something to stack by, and the rest do not carry it', () => {
    expect(invalidWidgetReason(widget({ type: 'stacked_bar' }))).not.toBeNull();
    expect(invalidWidgetReason(widget({ type: 'stacked_bar', breakdown: 'channel' }))).toBeNull();
    expect(invalidWidgetReason(widget({ breakdown: 'member' }))).not.toBeNull();
    expect(
      invalidWidgetReason(
        widget({ metric: 'member_joins', type: 'stacked_bar', breakdown: 'channel' }),
      ),
    ).not.toBeNull();
  });

  it('only the filters the metric supports', () => {
    expect(invalidWidgetReason(widget({ filters: { channelIds: ['1'] } }))).toBeNull();
    expect(
      invalidWidgetReason(
        widget({ metric: 'member_joins', type: 'bar', filters: { channelIds: ['1'] } }),
      ),
    ).not.toBeNull();
    expect(
      invalidWidgetReason(
        widget({ metric: 'active_writers', type: 'line', filters: { userIds: ['1'] } }),
      ),
    ).not.toBeNull();
    // An empty filter is like not having it.
    expect(
      invalidWidgetReason(
        widget({ metric: 'member_joins', type: 'bar', filters: { channelIds: [] } }),
      ),
    ).toBeNull();
  });

  it('by the hour there are no people: no member or role filter', () => {
    const hourly = { type: 'heatmap', groupBy: 'weekday_hour' } as const;
    expect(invalidWidgetReason(widget({ ...hourly, filters: { userIds: ['1'] } }))).not.toBeNull();
    expect(invalidWidgetReason(widget({ ...hourly, filters: { roleId: '1' } }))).not.toBeNull();
    expect(
      invalidWidgetReason(widget({ groupBy: 'hour', filters: { roleId: '1' } })),
    ).not.toBeNull();
    expect(invalidWidgetReason(widget({ ...hourly, filters: { channelIds: ['1'] } }))).toBeNull();
    expect(invalidWidgetReason(widget({ filters: { userIds: ['1'], roleId: '2' } }))).toBeNull();
  });

  it('fits the grid and does not go below its minimum size', () => {
    expect(widgetSchema.safeParse(widget({ layout: { x: 8, y: 0, w: 6, h: 4 } })).success).toBe(
      false,
    );
    expect(
      widgetSchema.safeParse(
        widget({ type: 'heatmap', groupBy: 'weekday_hour', layout: { x: 0, y: 0, w: 4, h: 4 } }),
      ).success,
    ).toBe(false);
    const min = MIN_WIDGET_SIZE.number;
    expect(
      widgetSchema.safeParse(
        widget({ type: 'number', groupBy: 'none', layout: { x: 0, y: 0, ...min } }),
      ).success,
    ).toBe(true);
  });

  it('no extra keys, no titles with control characters, no more than 10 channels', () => {
    expect(widgetSchema.safeParse({ ...widget(), extra: 1 }).success).toBe(false);
    expect(widgetSchema.safeParse(widget({ title: 'a\u0000b' })).success).toBe(false);
    expect(widgetSchema.safeParse(widget({ title: 'x'.repeat(61) })).success).toBe(false);
    const channels = Array.from({ length: 11 }, (_, i) => String(i + 1));
    expect(widgetSchema.safeParse(widget({ filters: { channelIds: channels } })).success).toBe(
      false,
    );
    expect(widgetSchema.safeParse(widget({ id: 'NO VALE' })).success).toBe(false);
    expect(widgetSchema.safeParse(widget({ limit: 100 })).success).toBe(false);
  });
});

describe('validating a dashboard', () => {
  const base = {
    shared: false,
    name: 'Mío',
    widgets: [widget()],
    range: { preset: '30d' },
    compare: true,
  };

  it('a well-formed one passes, and the name is trimmed', () => {
    const r = createDashboardSchema.safeParse({ ...base, name: '  Mío  ' });
    expect(r.success && r.data.name).toBe('Mío');
  });

  it('without a name, with a long name or with two widgets with the same id, no', () => {
    expect(createDashboardSchema.safeParse({ ...base, name: '   ' }).success).toBe(false);
    expect(createDashboardSchema.safeParse({ ...base, name: 'x'.repeat(41) }).success).toBe(false);
    expect(
      createDashboardSchema.safeParse({ ...base, widgets: [widget(), widget()] }).success,
    ).toBe(false);
  });

  it(`${String(MAX_WIDGETS_PER_DASHBOARD)} widgets at most`, () => {
    const tooMany = Array.from({ length: MAX_WIDGETS_PER_DASHBOARD + 1 }, (_, i) =>
      widget({ id: `w${String(i).padStart(5, '0')}` }),
    );
    expect(createDashboardSchema.safeParse({ ...base, widgets: tooMany }).success).toBe(false);
    expect(createDashboardSchema.safeParse({ ...base, widgets: tooMany.slice(1) }).success).toBe(
      true,
    );
  });

  it('editing is partial, but does not allow changing whether it is shared', () => {
    expect(updateDashboardSchema.safeParse({ name: 'Otro' }).success).toBe(true);
    expect(updateDashboardSchema.safeParse({ shared: true }).success).toBe(false);
  });

  it('templates are valid dashboards, with different ids each time', () => {
    for (const template of DASHBOARD_TEMPLATES) {
      const widgets = templateWidgets(template);
      expect(createDashboardSchema.safeParse({ ...base, widgets }).success).toBe(true);
      // None goes off the grid or overlaps another.
      const taken = new Set<string>();
      for (const w of widgets) {
        for (let x = w.layout.x; x < w.layout.x + w.layout.w; x += 1) {
          for (let y = w.layout.y; y < w.layout.y + w.layout.h; y += 1) {
            const cell = `${String(x)},${String(y)}`;
            expect(taken.has(cell)).toBe(false);
            taken.add(cell);
          }
        }
      }
    }
    const a = templateWidgets('overview').map((w) => w.id);
    const b = templateWidgets('overview').map((w) => w.id);
    expect(a).not.toEqual(b);
  });

  it('the default dashboard has a name in the ten languages', () => {
    for (const language of LANGUAGES)
      expect(DEFAULT_DASHBOARD_NAME[language].length).toBeGreaterThan(0);
  });

  it('a new widget id is valid', () => {
    expect(widgetSchema.safeParse(widget({ id: newWidgetId() })).success).toBe(true);
  });
});

describe('date ranges (UTC)', () => {
  const today = '2026-10-12';

  it('presets end today and include today', () => {
    expect(resolveRange({ preset: '7d' }, today)).toEqual({
      from: '2026-10-06',
      to: today,
    } satisfies Period);
    expect(resolveRange({ preset: '30d' }, today)).toEqual({
      from: '2026-09-13',
      to: today,
    } satisfies Period);
    expect(resolveRange({ preset: '365d' }, today).from).toBe('2025-10-13');
  });

  it('a custom one goes past neither today nor what is stored', () => {
    expect(resolveRange({ from: '2026-10-01', to: '2026-12-31' }, today)).toEqual({
      from: '2026-10-01',
      to: today,
    } satisfies Period);
    const old = resolveRange({ from: '2020-01-01', to: '2020-06-01' }, today);
    expect(old.from <= old.to).toBe(true);
    expect(old.from >= addDays(today, -DAILY_RETENTION_DAYS)).toBe(true);
  });

  it('the previous period has the same length and ends right before', () => {
    expect(previousPeriod({ from: '2026-10-06', to: '2026-10-12' })).toEqual({
      from: '2026-09-29',
      to: '2026-10-05',
    } satisfies Period);
    // Crossing a month change and a leap year.
    expect(previousPeriod({ from: '2024-03-01', to: '2024-03-01' })).toEqual({
      from: '2024-02-29',
      to: '2024-02-29',
    } satisfies Period);
  });

  it('by hours, the last month at most; the heatmap, whatever hours there are', () => {
    const year = resolveRange({ preset: '365d' }, today);
    expect(effectivePeriod(year, 'hour', today).from).toBe('2026-09-12');
    expect(effectivePeriod(year, 'weekday_hour', today).from).toBe(
      addDays(today, -(HOURLY_RETENTION_DAYS - 1)),
    );
    expect(effectivePeriod(year, 'day', today)).toEqual(year);
  });

  it('a custom range: real dates, in order and a year at most', () => {
    expect(statsRangeSchema.safeParse({ from: '2026-02-30', to: '2026-03-01' }).success).toBe(
      false,
    );
    expect(statsRangeSchema.safeParse({ from: '2026-03-02', to: '2026-03-01' }).success).toBe(
      false,
    );
    expect(statsRangeSchema.safeParse({ from: '2024-01-01', to: '2025-06-01' }).success).toBe(
      false,
    );
    expect(statsRangeSchema.safeParse({ from: '2025-01-01', to: '2025-12-31' }).success).toBe(true);
    expect(statsRangeSchema.safeParse({ preset: '14d' }).success).toBe(false);
  });

  it('the time zone has an IANA shape', () => {
    expect(timeZoneSchema.safeParse('Europe/Madrid').success).toBe(true);
    expect(timeZoneSchema.safeParse('America/Argentina/Buenos_Aires').success).toBe(true);
    expect(timeZoneSchema.safeParse('UTC').success).toBe(true);
    expect(timeZoneSchema.safeParse("Europe/Madrid'; drop").success).toBe(false);
  });
});

describe('querying', () => {
  it('several widgets at once, neither none nor repeated', () => {
    const { layout: _layout, title: _title, ...query } = widget();
    const base = { range: { preset: '7d' }, compare: false, tz: 'UTC' };
    expect(statsQuerySchema.safeParse({ ...base, widgets: [query] }).success).toBe(true);
    expect(statsQuerySchema.safeParse({ ...base, widgets: [] }).success).toBe(false);
    expect(statsQuerySchema.safeParse({ ...base, widgets: [query, query] }).success).toBe(false);
    expect(
      statsQuerySchema.safeParse({
        ...base,
        widgets: [{ ...query, type: 'donut' }],
      }).success,
    ).toBe(false);
  });
});

describe('exporting to CSV', () => {
  it('a series, with the headers in English and the previous period', () => {
    expect(
      resultToCsv({
        kind: 'series',
        buckets: ['2026-10-11', '2026-10-12'],
        values: [3, 5],
        previous: [1, 0],
      }),
    ).toBe('bucket,value,previous\r\n2026-10-11,3,1\r\n2026-10-12,5,0\r\n');
  });

  it('names go in quotes when needed and without formulas', () => {
    const csv = resultToCsv({
      kind: 'categories',
      items: [
        { id: '1', name: 'Ana, la de "arriba"', value: 4 },
        { id: '2', name: '=HYPERLINK("x")', value: 2 },
        { id: '3', name: null, value: 1 },
      ],
      others: 7,
      total: 14,
    });
    expect(csv).toContain('1,"Ana, la de ""arriba""",4');
    expect(csv).toContain(`2,"'=HYPERLINK(""x"")",2`);
    expect(csv).toContain('3,,1');
    expect(csv).toContain('others,others,7');
  });

  it('the heatmap, day by day and hour by hour', () => {
    const csv = resultToCsv({ kind: 'heatmap', cells: Array.from({ length: 168 }, (_, i) => i) });
    const rows = csv.trim().split('\r\n');
    expect(rows).toHaveLength(169);
    expect(rows[1]).toBe('monday,0,0');
    expect(rows[168]).toBe('sunday,23,167');
  });
});
