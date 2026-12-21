/**
 * Add or edit a widget (docs/08, stats): on the left the metrics catalogue by
 * groups; on the right how it's drawn (chart, grouping, filters, period, title) and,
 * below, the preview with the real data. It only lets you pick what the metric supports
 * (the catalogue in @klang/shared, the same one the API validates with).
 */
import { useMembers } from '@klang/client/gateway-store';
import {
  METRIC_GROUPS,
  ROW_LIMIT,
  METRICS,
  RANGE_PRESETS,
  groupingsFor,
  metricsInGroup,
  invalidWidgetReason,
  newWidgetId,
  type Grouping,
  type Breakdown,
  type MetricId,
  type StatsRange,
  type Server,
  type WidgetType,
  type Widget,
} from '@klang/shared';
import { Button, Dialog, DialogContent, Input, cn } from '@klang/ui';
import {
  AreaChart,
  BarChart3,
  ChartColumnStacked,
  Grid3x3,
  Hash as NumberIcon,
  LineChart,
  List,
  ListOrdered,
  PieChart,
} from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useStatsQuery } from '../../lib/stats.js';

import { Chart } from './charts.js';
import { initialWidgetSize } from './widget-grid.js';
import { useWidgetTitle } from './widget-title.js';

const ICONS: Record<WidgetType, typeof LineChart> = {
  number: NumberIcon,
  line: LineChart,
  area: AreaChart,
  bar: BarChart3,
  stacked_bar: ChartColumnStacked,
  donut: PieChart,
  ranking: ListOrdered,
  heatmap: Grid3x3,
  list: List,
};

function Field({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-sm font-medium text-secondary">{label}</span>
      {children}
    </div>
  );
}

/** A few buttons in a well, the selected one lit (like Discovery's sort order). */
function Options<T extends string>({
  label,
  value,
  options,
  labelOf,
  iconOf,
  onChange,
}: {
  readonly label: string;
  readonly value: T;
  readonly options: readonly T[];
  readonly labelOf: (option: T) => string;
  readonly iconOf?: (option: T) => ReactNode;
  readonly onChange: (option: T) => void;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="flex flex-wrap gap-0.5 rounded-ui bg-surface-ground p-1 ring-1 ring-inset ring-line"
    >
      {options.map((option) => (
        <button
          key={option}
          type="button"
          role="radio"
          aria-checked={value === option}
          onClick={() => {
            onChange(option);
          }}
          className={cn(
            'flex h-8 items-center gap-1.5 rounded-[6px] px-2.5 text-sm font-medium outline-none transition-[background-color,color] duration-150 ease-out',
            'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-hover [&_svg]:size-4',
            value === option
              ? 'bg-surface-raised text-primary shadow-raised'
              : 'text-secondary hover:text-primary',
          )}
        >
          {iconOf?.(option)}
          {labelOf(option)}
        </button>
      ))}
    </div>
  );
}

const SELECT_STYLE =
  'h-9 rounded-ui bg-surface-ground px-3 text-base text-primary outline-none ring-1 ring-inset ring-line focus-visible:ring-2 focus-visible:ring-accent-hover';

/** What's being edited: a widget without its place in the grid. */
type Draft = Omit<Widget, 'layout'>;

function newDraft(metric: MetricId): Draft {
  const defaults = METRICS[metric].defaults;
  return {
    id: newWidgetId(),
    metric,
    type: defaults.type,
    groupBy: defaults.groupBy,
    breakdown: null,
    filters: {},
    limit: ROW_LIMIT.defaultValue,
    range: null,
    title: null,
  };
}

/** When the metric or the chart changes, whatever stops being valid fixes itself. */
function normalize(draft: Draft): Draft {
  const metric = METRICS[draft.metric];
  const type = metric.types.includes(draft.type) ? draft.type : metric.defaults.type;
  const groupings = groupingsFor(draft.metric, type);
  const groupBy = groupings.includes(draft.groupBy) ? draft.groupBy : (groupings[0] ?? 'none');
  const breakdown: Breakdown | null =
    type === 'stacked_bar' ? (draft.breakdown ?? metric.breakdowns[0] ?? null) : null;
  const byHour = groupBy === 'hour' || groupBy === 'weekday_hour';
  const filters = {
    ...(metric.filters.includes('channel') && draft.filters.channelIds?.length
      ? { channelIds: draft.filters.channelIds }
      : {}),
    ...(metric.filters.includes('member') && !byHour && draft.filters.userIds?.length
      ? { userIds: draft.filters.userIds }
      : {}),
    ...(metric.filters.includes('role') && !byHour && draft.filters.roleId !== undefined
      ? { roleId: draft.filters.roleId }
      : {}),
  };
  return { ...draft, type, groupBy, breakdown, filters };
}

export function WidgetEditor({
  server,
  open,
  initial,
  dashboardRange,
  compare,
  onOpenChange,
  onSave,
}: {
  readonly server: Server;
  readonly open: boolean;
  /** The one being edited; `null` to add one. */
  readonly initial: Widget | null;
  readonly dashboardRange: StatsRange;
  readonly compare: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSave: (widget: Draft & { layout?: Widget['layout'] }) => void;
}) {
  const { t } = useTranslation('stats');
  const [draft, setDraft] = useState<Draft>(() =>
    initial ? { ...initial } : newDraft('messages'),
  );
  const [memberSearch, setMemberSearch] = useState('');
  const members = useMembers(server.id);
  const metric = METRICS[draft.metric];
  const defaultTitle = useWidgetTitle({ ...draft, title: null });
  const invalidReason = invalidWidgetReason(draft);

  const update = (change: Partial<Draft>): void => {
    setDraft((prev) => normalize({ ...prev, ...change }));
  };

  const channels = server.channels.filter((c) =>
    draft.metric.startsWith('voice') ? c.type === 'voice' : c.type === 'text',
  );
  const roles = server.roles.filter((r) => !r.isEveryone);
  const candidates = useMemo(() => {
    const query = memberSearch.trim().toLowerCase();
    if (query === '') return [];
    return Object.values(members)
      .filter((m) =>
        [m.nickname ?? '', m.user.displayName, m.user.username].some((n) =>
          n.toLowerCase().includes(query),
        ),
      )
      .slice(0, 6);
  }, [memberSearch, members]);

  // The preview: the same computation it will have on the dashboard.
  const preview = useStatsQuery(
    server.id,
    invalidReason === null ? [{ ...draft, layout: { x: 0, y: 0, w: 12, h: 4 } }] : [],
    dashboardRange,
    compare,
    open && invalidReason === null,
  );
  const result = preview.data?.results[draft.id];

  const memberFilter = draft.filters.userIds ?? [];
  const channelFilter = draft.filters.channelIds ?? [];
  const byHour = draft.groupBy === 'hour' || draft.groupBy === 'weekday_hour';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        size="xl"
        title={initial ? t('editor.editTitle') : t('editor.addTitle')}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                onOpenChange(false);
              }}
            >
              {t('editor.cancel')}
            </Button>
            <Button
              disabled={invalidReason !== null}
              onClick={() => {
                const size = initialWidgetSize(draft.type, draft.metric);
                onSave(
                  initial
                    ? { ...draft, layout: initial.layout }
                    : { ...draft, layout: { x: 0, y: 0, ...size } },
                );
              }}
            >
              {initial ? t('editor.save') : t('editor.add')}
            </Button>
          </>
        }
      >
        <div className="grid min-h-0 gap-5 md:grid-cols-[13rem_1fr]">
          {/* The catalogue, by groups. */}
          <nav
            aria-label={t('editor.catalog')}
            className="flex flex-col gap-4 md:max-h-[60vh] md:overflow-y-auto"
          >
            {METRIC_GROUPS.map((group) => (
              <div key={group} className="flex flex-col gap-0.5">
                <p className="px-2 pb-1 text-xs font-medium text-muted">{t(`groups.${group}`)}</p>
                {metricsInGroup(group).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    aria-pressed={draft.metric === m.id}
                    data-metric={m.id}
                    onClick={() => {
                      update({
                        metric: m.id,
                        type: m.defaults.type,
                        groupBy: m.defaults.groupBy,
                      });
                    }}
                    className={cn(
                      'flex h-8 items-center rounded-ui px-2 text-left text-sm outline-none transition-colors duration-150 ease-out',
                      'focus-visible:outline-2 focus-visible:outline-accent-hover',
                      draft.metric === m.id
                        ? 'bg-surface-selected font-medium text-primary'
                        : 'text-secondary hover:bg-surface-hover hover:text-primary',
                    )}
                  >
                    <span className="truncate">{t(`metrics.${m.id}.name`)}</span>
                  </button>
                ))}
              </div>
            ))}
          </nav>

          <div className="flex min-w-0 flex-col gap-4">
            <p className="text-sm text-secondary [text-wrap:pretty]">
              {t(`metrics.${draft.metric}.description`)}
            </p>

            <section aria-label={t('editor.preview')} className="flex flex-col gap-2">
              <p className="text-xs font-medium text-muted">{t('editor.preview')}</p>
              <div className="h-52 rounded-card bg-surface-raised p-4 shadow-raised">
                {invalidReason !== null ? (
                  <p className="text-sm text-muted">{t('editor.invalid')}</p>
                ) : result ? (
                  <div className={cn('h-full overflow-y-auto', preview.isFetching && 'opacity-60')}>
                    <Chart
                      type={draft.type}
                      metric={draft.metric}
                      groupBy={draft.groupBy}
                      result={result.result}
                    />
                  </div>
                ) : (
                  <div className="h-full animate-pulse rounded-ui bg-surface-hover" />
                )}
              </div>
            </section>

            <Field label={t('editor.chart')}>
              <Options
                label={t('editor.chart')}
                value={draft.type}
                options={metric.types}
                labelOf={(type) => t(`types.${type}`)}
                iconOf={(type) => {
                  const Icon = ICONS[type];
                  return <Icon aria-hidden="true" />;
                }}
                onChange={(type) => {
                  update({ type });
                }}
              />
            </Field>

            {groupingsFor(draft.metric, draft.type).length > 1 ? (
              <Field label={t('editor.groupBy')}>
                <Options
                  label={t('editor.groupBy')}
                  value={draft.groupBy}
                  options={groupingsFor(draft.metric, draft.type)}
                  labelOf={(a: Grouping) => t(`groupings.${a}`)}
                  onChange={(groupBy) => {
                    update({ groupBy });
                  }}
                />
              </Field>
            ) : null}

            {draft.type === 'stacked_bar' && draft.breakdown ? (
              <Field label={t('editor.stackBy')}>
                <Options
                  label={t('editor.stackBy')}
                  value={draft.breakdown}
                  options={metric.breakdowns}
                  labelOf={(d) => t(`groupings.${d}`)}
                  onChange={(breakdown) => {
                    update({ breakdown });
                  }}
                />
              </Field>
            ) : null}

            <div className="grid gap-4 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-secondary">{t('editor.period')}</span>
                <select
                  className={SELECT_STYLE}
                  value={draft.range && 'preset' in draft.range ? draft.range.preset : ''}
                  onChange={(event) => {
                    const value = event.target.value;
                    const preset = RANGE_PRESETS.find((p) => p === value);
                    update({ range: preset ? { preset } : null });
                  }}
                >
                  <option value="">{t('editor.dashboardPeriod')}</option>
                  {RANGE_PRESETS.map((p) => (
                    <option key={p} value={p}>
                      {t(`range.${p}`)}
                    </option>
                  ))}
                </select>
              </label>
              {draft.type === 'ranking' ||
              draft.type === 'list' ||
              draft.type === 'donut' ||
              draft.type === 'bar' ? (
                draft.groupBy === 'none' ||
                ['channel', 'member', 'game'].includes(draft.groupBy) ? (
                  <label className="flex flex-col gap-1.5">
                    <span className="text-sm font-medium text-secondary">{t('editor.rows')}</span>
                    <select
                      className={SELECT_STYLE}
                      value={draft.limit}
                      onChange={(event) => {
                        update({ limit: Number(event.target.value) });
                      }}
                    >
                      {[5, 10, 15, 25].map((n) => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null
              ) : null}
            </div>

            {metric.filters.length > 0 ? (
              <div className="flex flex-col gap-3 rounded-card bg-surface-ground p-3 ring-1 ring-inset ring-line">
                <p className="text-sm font-medium text-secondary">{t('editor.filters')}</p>
                {metric.filters.includes('channel') && channels.length > 0 ? (
                  <fieldset className="flex flex-col gap-1.5">
                    <legend className="mb-1.5 text-xs text-muted">{t('editor.channels')}</legend>
                    <div className="flex flex-wrap gap-1.5">
                      {channels.map((channel) => {
                        const selected = channelFilter.includes(channel.id);
                        return (
                          <button
                            key={channel.id}
                            type="button"
                            aria-pressed={selected}
                            disabled={!selected && channelFilter.length >= 10}
                            onClick={() => {
                              const channelIds = selected
                                ? channelFilter.filter((id) => id !== channel.id)
                                : [...channelFilter, channel.id];
                              update({ filters: { ...draft.filters, channelIds } });
                            }}
                            className={cn(
                              'h-7 max-w-48 truncate rounded-full px-2.5 text-xs font-medium outline-none ring-1 ring-inset transition-colors duration-150',
                              'focus-visible:outline-2 focus-visible:outline-accent-hover disabled:opacity-40',
                              selected
                                ? 'bg-surface-selected text-primary ring-line-strong'
                                : 'text-secondary ring-line hover:text-primary',
                            )}
                          >
                            {channel.type === 'text' ? '#' : ''}
                            {channel.name}
                          </button>
                        );
                      })}
                    </div>
                  </fieldset>
                ) : null}
                {metric.filters.includes('role') && roles.length > 0 && !byHour ? (
                  <label className="flex flex-col gap-1.5">
                    <span className="text-xs text-muted">{t('editor.role')}</span>
                    <select
                      className={SELECT_STYLE}
                      value={draft.filters.roleId ?? ''}
                      onChange={(event) => {
                        const { roleId: _removed, ...rest } = draft.filters;
                        update({
                          filters:
                            event.target.value === ''
                              ? rest
                              : { ...rest, roleId: event.target.value },
                        });
                      }}
                    >
                      <option value="">{t('editor.anyRole')}</option>
                      {roles.map((role) => (
                        <option key={role.id} value={role.id}>
                          {role.name}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
                {metric.filters.includes('member') && !byHour ? (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs text-muted">{t('editor.people')}</span>
                    {memberFilter.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {memberFilter.map((id) => {
                          const m = members[id];
                          return (
                            <button
                              key={id}
                              type="button"
                              onClick={() => {
                                update({
                                  filters: {
                                    ...draft.filters,
                                    userIds: memberFilter.filter((x) => x !== id),
                                  },
                                });
                              }}
                              className="h-7 rounded-full bg-surface-selected px-2.5 text-xs font-medium text-primary ring-1 ring-inset ring-line-strong outline-none focus-visible:outline-2 focus-visible:outline-accent-hover"
                              aria-label={t('editor.removePerson', {
                                name: m?.nickname ?? m?.user.displayName ?? id,
                              })}
                            >
                              {m?.nickname ?? m?.user.displayName ?? id} ×
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                    <Input
                      value={memberSearch}
                      placeholder={t('editor.searchPerson')}
                      aria-label={t('editor.searchPerson')}
                      onChange={(event) => {
                        setMemberSearch(event.target.value);
                      }}
                    />
                    {candidates.length > 0 ? (
                      <ul className="flex flex-col gap-0.5">
                        {candidates.map((m) => (
                          <li key={m.user.id}>
                            <button
                              type="button"
                              disabled={
                                memberFilter.includes(m.user.id) || memberFilter.length >= 10
                              }
                              onClick={() => {
                                update({
                                  filters: {
                                    ...draft.filters,
                                    userIds: [...memberFilter, m.user.id],
                                  },
                                });
                                setMemberSearch('');
                              }}
                              className="flex h-8 w-full items-center rounded-ui px-2 text-left text-sm text-secondary outline-none hover:bg-surface-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-accent-hover disabled:opacity-40"
                            >
                              {m.nickname ?? m.user.displayName}
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            <label className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-secondary">{t('editor.title')}</span>
              <Input
                value={draft.title ?? ''}
                maxLength={60}
                placeholder={defaultTitle}
                onChange={(event) => {
                  const title = event.target.value;
                  setDraft((prev) => ({ ...prev, title: title.trim() === '' ? null : title }));
                }}
              />
            </label>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
