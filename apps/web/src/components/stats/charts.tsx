/**
 * The stats charts, in our own SVG (no chart library: a few simple charts
 * don't justify a dependency in the bundle).
 * docs/08, stats.
 *
 * - The colours come from `--chart-1…6` (tokens.css): six hues in a fixed order, checked
 *   for colour blindness on the panel; whatever doesn't fit, in `--chart-other`. Never the
 *   accent: a series isn't an action.
 * - Thin strokes (2 px), bars with a rounded tip and stuck to the baseline, the grid and
 *   the axes muted, and the previous period in dashed grey.
 * - On hover, the vertical line and a tooltip with the value; each chart also carries its
 *   table for the screen reader. Text always goes in the text colours, not the series'.
 */
import {
  METRICS,
  INVITE_PATH,
  type Grouping,
  type ResultLabel,
  type WidgetResult,
  type WidgetType,
  type MetricUnit,
} from '@klang/shared';
import { Avatar, cn } from '@klang/ui';
import { ArrowDownRight, ArrowUpRight, Gamepad2, Hash, Link2, Minus } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter, type Formatter } from '../../i18n/format.js';
import { percentChange } from '../../lib/stats.js';

const COLORS = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
  'var(--chart-6)',
] as const;
const OTHERS = 'var(--chart-other)';

/** An SVG path with numbers inside (without `String()` on each one). */
function p(chunks: TemplateStringsArray, ...values: (number | string)[]): string {
  return chunks.reduce(
    (text, chunk, i) => text + chunk + (i < values.length ? String(values[i]) : ''),
    '',
  );
}

export function chartColor(index: number): string {
  return COLORS[index % COLORS.length] ?? OTHERS;
}

/** An element's size, right away and when it changes (the widget gets resized). */
function useSize<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = (): void => {
      setSize({ width: node.clientWidth, height: node.clientHeight });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, []);
  return { ref, ...size };
}

/** A number in its unit: "1.2K", "45 min", "3.5 h". */
export function formatInUnit(format: Formatter, unit: MetricUnit, value: number): string {
  if (unit === 'minutes') {
    if (value >= 120) {
      return format.number(value / 60, {
        style: 'unit',
        unit: 'hour',
        unitDisplay: 'short',
        maximumFractionDigits: value >= 6000 ? 0 : 1,
      });
    }
    return format.number(value, { style: 'unit', unit: 'minute', unitDisplay: 'short' });
  }
  if (unit === 'hours') {
    return format.number(value, {
      style: 'unit',
      unit: 'hour',
      unitDisplay: 'short',
      maximumFractionDigits: 1,
    });
  }
  return format.number(value, value >= 10_000 ? { notation: 'compact' } : {});
}

/** The name of a time bucket. */
export function bucketLabel(
  format: Formatter,
  groupBy: Grouping,
  bucket: string,
  long = false,
): string {
  const date = bucket.length === 10 ? `${bucket}T00:00:00Z` : bucket;
  if (groupBy === 'hour') {
    return format.date(
      date,
      long ? { dateStyle: 'medium', timeStyle: 'short' } : { hour: '2-digit', minute: '2-digit' },
    );
  }
  if (groupBy === 'month') {
    return format.date(date, {
      month: long ? 'long' : 'short',
      year: long ? 'numeric' : '2-digit',
      timeZone: 'UTC',
    });
  }
  return format.date(date, {
    day: 'numeric',
    month: 'short',
    ...(long ? { year: 'numeric' } : {}),
    timeZone: 'UTC',
  });
}

/** A round maximum for the axis: 1, 2, 2.5 or 5 times a power of ten. */
export function niceAxisMax(value: number): number {
  if (value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (value <= step * power) return step * power;
  }
  return 10 * power;
}

function ChartTooltip({
  x,
  y,
  width,
  children,
}: {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly children: ReactNode;
}) {
  // On the side where it fits: to the right of the pointer except in the right half.
  const toTheLeft = x > width / 2;
  return (
    <div
      role="presentation"
      className="pointer-events-none absolute z-10 min-w-28 rounded-ui bg-surface-overlay px-2.5 py-1.5 text-sm shadow-overlay"
      style={{
        top: Math.max(0, y),
        ...(toTheLeft ? { right: width - x + 12 } : { left: x + 12 }),
      }}
    >
      {children}
    </div>
  );
}

function EmptyChart() {
  const { t } = useTranslation('stats');
  return (
    <div className="flex h-full min-h-16 items-center justify-center px-4 text-center">
      <p className="text-sm text-muted [text-wrap:balance]">{t('empty.noData')}</p>
    </div>
  );
}

// ---------------------------------------------------------------------------------------
// Number
// ---------------------------------------------------------------------------------------

function NumberChart({
  value,
  previous,
  unit,
}: {
  readonly value: number;
  readonly previous: number | null;
  readonly unit: MetricUnit;
}) {
  const { t } = useTranslation('stats');
  const format = useFormatter();
  const change = percentChange(value, previous);
  const up = change !== null && change > 0.5;
  const down = change !== null && change < -0.5;
  return (
    <div className="flex h-full flex-col justify-end gap-1">
      <p className="text-3xl font-semibold tabular-nums tracking-tight">
        {formatInUnit(format, unit, value)}
      </p>
      {previous === null ? null : (
        <p className="flex items-center gap-1.5 text-sm text-muted" data-still-icons>
          {change === null ? (
            <span>{t('number.before', { value: formatInUnit(format, unit, previous) })}</span>
          ) : !up && !down ? (
            <span>{t('number.same')}</span>
          ) : (
            <>
              {/* Shape and colour: the arrow says which way even if the colour can't be seen. */}
              <span
                className={cn(
                  'inline-flex items-center gap-0.5 font-medium tabular-nums',
                  up && 'text-success',
                  down && 'text-danger-text',
                  !up && !down && 'text-secondary',
                )}
              >
                {up ? (
                  <ArrowUpRight aria-hidden="true" className="size-3.5" />
                ) : down ? (
                  <ArrowDownRight aria-hidden="true" className="size-3.5" />
                ) : (
                  <Minus aria-hidden="true" className="size-3.5" />
                )}
                {format.number(Math.abs(change) / 100, {
                  style: 'percent',
                  maximumFractionDigits: Math.abs(change) < 10 ? 1 : 0,
                })}
              </span>
              <span>{t('number.vsPrevious')}</span>
            </>
          )}
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------
// Over time: line, area and bars
// ---------------------------------------------------------------------------------------

const MARGIN = { top: 8, right: 8, bottom: 22, left: 40 } as const;

/** A few labels on the horizontal axis, spread out, that don't overlap. */
function xLabels(count: number, width: number): number[] {
  const fit = Math.max(2, Math.floor(width / 72));
  if (count <= fit) return Array.from({ length: count }, (_, i) => i);
  const step = Math.ceil(count / fit);
  const indices: number[] = [];
  for (let i = 0; i < count; i += step) indices.push(i);
  // Always the last one: it's today, what's looked at most. If it ends up stuck to the
  // previous one, it replaces it.
  const last = indices.at(-1) ?? 0;
  if (last !== count - 1) {
    if (count - 1 - last < step / 2) indices[indices.length - 1] = count - 1;
    else indices.push(count - 1);
  }
  return indices;
}

function TimeSeries({
  type,
  groupBy,
  buckets,
  values,
  previous,
  unit,
}: {
  readonly type: 'line' | 'area' | 'bar';
  readonly groupBy: Grouping;
  readonly buckets: readonly string[];
  readonly values: readonly number[];
  readonly previous: readonly number[] | null;
  readonly unit: MetricUnit;
}) {
  const { t } = useTranslation('stats');
  const format = useFormatter();
  const { ref, width, height } = useSize<HTMLDivElement>();
  const [hovered, setHovered] = useState<number | null>(null);

  const max = niceAxisMax(Math.max(...values, ...(previous ?? []), 0));
  const plotWidth = Math.max(1, width - MARGIN.left - MARGIN.right);
  const plotHeight = Math.max(1, height - MARGIN.top - MARGIN.bottom);
  const n = Math.max(1, buckets.length);
  const band = plotWidth / n;
  const xOf = (i: number): number =>
    MARGIN.left +
    (type === 'bar' ? band * i + band / 2 : n === 1 ? plotWidth / 2 : (plotWidth * i) / (n - 1));
  const yOf = (v: number): number => MARGIN.top + plotHeight - (v / max) * plotHeight;
  const base = MARGIN.top + plotHeight;

  const path = (series: readonly number[]): string =>
    series
      .map((v, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`)
      .join(' ');

  const onMove = (event: React.PointerEvent<SVGSVGElement>): void => {
    const box = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - box.left - MARGIN.left;
    const i = type === 'bar' ? Math.floor(x / band) : Math.round((x / plotWidth) * (n - 1));
    setHovered(i >= 0 && i < n ? i : null);
  };

  const ticks = [0, max / 2, max];
  return (
    <div ref={ref} className="relative h-full min-h-0 w-full">
      {width > 0 && height > 0 ? (
        <svg
          width={width}
          height={height}
          className="block overflow-visible"
          onPointerMove={onMove}
          onPointerLeave={() => {
            setHovered(null);
          }}
          aria-hidden="true"
        >
          {ticks.map((tick) => (
            <g key={tick}>
              <line
                x1={MARGIN.left}
                x2={width - MARGIN.right}
                y1={yOf(tick)}
                y2={yOf(tick)}
                stroke="var(--border)"
                strokeWidth={1}
              />
              <text
                x={MARGIN.left - 6}
                y={yOf(tick)}
                textAnchor="end"
                dominantBaseline="middle"
                className="fill-muted text-2xs tabular-nums"
              >
                {formatInUnit(format, unit, tick)}
              </text>
            </g>
          ))}
          {xLabels(n, plotWidth).map((i) => (
            <text
              key={i}
              x={xOf(i)}
              y={height - 4}
              textAnchor={
                type === 'bar' ? 'middle' : i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'
              }
              className="fill-muted text-2xs"
            >
              {bucketLabel(format, groupBy, buckets[i] ?? '')}
            </text>
          ))}

          {type === 'bar' ? (
            values.map((v, i) => {
              const barWidth = Math.max(1, Math.min(32, band * 0.7));
              const x = xOf(i) - barWidth / 2;
              const y = yOf(v);
              const r = Math.min(4, barWidth / 2, base - y);
              return v > 0 ? (
                <path
                  key={buckets[i] ?? i}
                  d={p`M${x},${base} V${y + r} Q${x},${y} ${x + r},${y} H${x + barWidth - r} Q${x + barWidth},${y} ${x + barWidth},${y + r} V${base} Z`}
                  fill={chartColor(0)}
                  opacity={hovered === null || hovered === i ? 1 : 0.55}
                />
              ) : null;
            })
          ) : (
            <>
              {type === 'area' ? (
                <path
                  d={p`${path(values)} L${xOf(n - 1).toFixed(1)},${base} L${xOf(0).toFixed(1)},${base} Z`}
                  fill={chartColor(0)}
                  opacity={0.14}
                />
              ) : null}
              <path
                d={path(values)}
                fill="none"
                stroke={chartColor(0)}
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            </>
          )}
          {previous ? (
            <path
              d={path(previous)}
              fill="none"
              stroke={OTHERS}
              strokeWidth={1.5}
              strokeDasharray="4 4"
              strokeLinejoin="round"
            />
          ) : null}

          {hovered !== null ? (
            <g>
              <line
                x1={xOf(hovered)}
                x2={xOf(hovered)}
                y1={MARGIN.top}
                y2={base}
                stroke="var(--border-strong)"
                strokeWidth={1}
                opacity={0.6}
              />
              {type === 'bar' ? null : (
                <circle
                  cx={xOf(hovered)}
                  cy={yOf(values[hovered] ?? 0)}
                  r={4}
                  fill={chartColor(0)}
                  stroke="var(--surface-raised)"
                  strokeWidth={2}
                />
              )}
            </g>
          ) : null}
        </svg>
      ) : null}

      {hovered !== null ? (
        <ChartTooltip x={xOf(hovered)} y={MARGIN.top} width={width}>
          <p className="text-xs text-muted">
            {bucketLabel(format, groupBy, buckets[hovered] ?? '', true)}
          </p>
          <p className="font-medium tabular-nums text-primary">
            {formatInUnit(format, unit, values[hovered] ?? 0)}
          </p>
          {previous ? (
            <p className="text-xs tabular-nums text-muted">
              {t('tooltip.previous', {
                value: formatInUnit(format, unit, previous[hovered] ?? 0),
              })}
            </p>
          ) : null}
        </ChartTooltip>
      ) : null}

      <div className="sr-only">
        <table>
          <tbody>
            {buckets.map((bucket, i) => (
              <tr key={bucket}>
                <th scope="row">{bucketLabel(format, groupBy, bucket, true)}</th>
                <td>{formatInUnit(format, unit, values[i] ?? 0)}</td>
                {previous ? <td>{formatInUnit(format, unit, previous[i] ?? 0)}</td> : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------
// Stacked
// ---------------------------------------------------------------------------------------

function labelOf(item: ResultLabel | 'others', t: (key: 'others' | 'deleted') => string): string {
  if (item === 'others') return t('others');
  return item.name ?? t('deleted');
}

function Legend({ entries }: { readonly entries: readonly { name: string; color: string }[] }) {
  return (
    <ul className="flex max-h-9 shrink-0 flex-wrap gap-x-3 gap-y-1 overflow-hidden text-xs text-secondary">
      {entries.map((e) => (
        <li key={e.name} className="flex min-w-0 items-center gap-1.5">
          <span
            aria-hidden="true"
            className="size-2 shrink-0 rounded-[3px]"
            style={{ background: e.color }}
          />
          <span className="truncate">{e.name}</span>
        </li>
      ))}
    </ul>
  );
}

function StackedBars({
  groupBy,
  buckets,
  series,
  unit,
}: {
  readonly groupBy: Grouping;
  readonly buckets: readonly string[];
  readonly series: readonly { item: ResultLabel | 'others'; values: number[] }[];
  readonly unit: MetricUnit;
}) {
  const { t } = useTranslation('stats');
  const format = useFormatter();
  const { ref, width, height } = useSize<HTMLDivElement>();
  const [hovered, setHovered] = useState<number | null>(null);
  const name = (item: ResultLabel | 'others'): string =>
    labelOf(item, (key) => t(key === 'others' ? 'legend.others' : 'legend.deleted'));
  const color = (i: number, item: ResultLabel | 'others'): string =>
    item === 'others' ? OTHERS : chartColor(i);

  const totals = buckets.map((_, i) => series.reduce((s, line) => s + (line.values[i] ?? 0), 0));
  const max = niceAxisMax(Math.max(0, ...totals));
  const plotWidth = Math.max(1, width - MARGIN.left - MARGIN.right);
  const plotHeight = Math.max(1, height - MARGIN.top - MARGIN.bottom);
  const n = Math.max(1, buckets.length);
  const band = plotWidth / n;
  const barWidth = Math.max(1, Math.min(32, band * 0.7));
  const base = MARGIN.top + plotHeight;
  const heightOf = (v: number): number => (v / max) * plotHeight;

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <Legend entries={series.map((s, i) => ({ name: name(s.item), color: color(i, s.item) }))} />
      <div ref={ref} className="relative min-h-0 flex-1">
        {width > 0 && height > 0 ? (
          <svg
            width={width}
            height={height}
            className="block"
            aria-hidden="true"
            onPointerMove={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              const i = Math.floor((event.clientX - box.left - MARGIN.left) / band);
              setHovered(i >= 0 && i < n ? i : null);
            }}
            onPointerLeave={() => {
              setHovered(null);
            }}
          >
            {[0, max / 2, max].map((tick) => (
              <g key={tick}>
                <line
                  x1={MARGIN.left}
                  x2={width - MARGIN.right}
                  y1={base - heightOf(tick)}
                  y2={base - heightOf(tick)}
                  stroke="var(--border)"
                />
                <text
                  x={MARGIN.left - 6}
                  y={base - heightOf(tick)}
                  textAnchor="end"
                  dominantBaseline="middle"
                  className="fill-muted text-2xs tabular-nums"
                >
                  {formatInUnit(format, unit, tick)}
                </text>
              </g>
            ))}
            {xLabels(n, plotWidth).map((i) => (
              <text
                key={i}
                x={MARGIN.left + band * i + band / 2}
                y={height - 4}
                textAnchor="middle"
                className="fill-muted text-2xs"
              >
                {bucketLabel(format, groupBy, buckets[i] ?? '')}
              </text>
            ))}
            {buckets.map((bucket, i) => {
              let y = base;
              const x = MARGIN.left + band * i + (band - barWidth) / 2;
              return (
                <g key={bucket} opacity={hovered === null || hovered === i ? 1 : 0.55}>
                  {series.map((line, j) => {
                    const h = heightOf(line.values[i] ?? 0);
                    if (h <= 0) return null;
                    y -= h;
                    // 1 px of the card's colour between segments: they read separately.
                    return (
                      <rect
                        key={j}
                        x={x}
                        y={y}
                        width={barWidth}
                        height={Math.max(0, h - 1)}
                        fill={color(j, line.item)}
                      />
                    );
                  })}
                </g>
              );
            })}
          </svg>
        ) : null}
        {hovered !== null ? (
          <ChartTooltip x={MARGIN.left + band * hovered + band / 2} y={0} width={width}>
            <p className="text-xs text-muted">
              {bucketLabel(format, groupBy, buckets[hovered] ?? '', true)}
            </p>
            <ul className="mt-1 flex flex-col gap-0.5">
              {series.map((line, j) => (
                <li key={j} className="flex items-center gap-2 text-xs">
                  <span
                    aria-hidden="true"
                    className="size-2 rounded-[3px]"
                    style={{ background: color(j, line.item) }}
                  />
                  <span className="min-w-0 flex-1 truncate text-secondary">{name(line.item)}</span>
                  <span className="tabular-nums text-primary">
                    {formatInUnit(format, unit, line.values[hovered] ?? 0)}
                  </span>
                </li>
              ))}
            </ul>
          </ChartTooltip>
        ) : null}
      </div>
      <div className="sr-only">
        <table>
          <tbody>
            {buckets.map((bucket, i) => (
              <tr key={bucket}>
                <th scope="row">{bucketLabel(format, groupBy, bucket, true)}</th>
                {series.map((line, j) => (
                  <td key={j}>
                    {name(line.item)}: {formatInUnit(format, unit, line.values[i] ?? 0)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------
// By category: ranking, bars and donut
// ---------------------------------------------------------------------------------------

type Item = ResultLabel & { readonly value: number };

function ItemIcon({ item, groupBy }: { readonly item: Item; readonly groupBy: Grouping }) {
  const { t } = useTranslation('stats');
  if (groupBy === 'member') {
    return (
      <Avatar
        size="xs"
        name={item.name ?? t('legend.deleted')}
        src={item.avatarUrl ?? null}
        accentColor={item.accentColor ?? null}
      />
    );
  }
  const Icon = groupBy === 'game' ? Gamepad2 : groupBy === 'channel' ? Hash : Link2;
  return (
    <span
      className="flex size-6 shrink-0 items-center justify-center rounded-ui bg-surface-hover text-muted"
      data-still-icons
    >
      <Icon aria-hidden="true" className="size-3.5" />
    </span>
  );
}

function Ranking({
  items,
  others,
  groupBy,
  unit,
  numbered,
}: {
  readonly items: readonly Item[];
  readonly others: number;
  readonly groupBy: Grouping;
  readonly unit: MetricUnit;
  readonly numbered: boolean;
}) {
  const { t } = useTranslation('stats');
  const format = useFormatter();
  const max = Math.max(1, ...items.map((i) => i.value));
  return (
    <ol className="flex flex-col gap-0.5">
      {items.map((item, index) => (
        <li
          key={item.id}
          className="relative flex h-9 items-center gap-2.5 rounded-ui px-2"
          data-animates-images
        >
          {/* The bar goes behind the row, faint: the number leads, the bar compares. */}
          <span
            aria-hidden="true"
            className="absolute inset-y-1 left-0 rounded-ui opacity-[0.1]"
            style={{ width: `${String((item.value / max) * 100)}%`, background: chartColor(0) }}
          />
          {numbered ? (
            <span className="relative w-4 shrink-0 text-right text-xs tabular-nums text-muted">
              {index + 1}
            </span>
          ) : null}
          <span className="relative">
            <ItemIcon item={item} groupBy={groupBy} />
          </span>
          <span
            className={cn(
              'relative min-w-0 flex-1 truncate text-sm',
              item.name === null ? 'italic text-muted' : 'text-primary',
            )}
          >
            {item.name ?? t(groupBy === 'channel' ? 'legend.deletedChannel' : 'legend.deleted')}
          </span>
          <span className="relative shrink-0 text-sm font-medium tabular-nums text-secondary">
            {formatInUnit(format, unit, item.value)}
          </span>
        </li>
      ))}
      {others > 0 ? (
        <li className="flex h-8 items-center justify-between gap-2 px-2 text-sm text-muted">
          <span>{t('legend.others')}</span>
          <span className="tabular-nums">{formatInUnit(format, unit, others)}</span>
        </li>
      ) : null}
    </ol>
  );
}

function Donut({
  items,
  others,
  total,
  unit,
}: {
  readonly items: readonly Item[];
  readonly others: number;
  readonly total: number;
  readonly unit: MetricUnit;
}) {
  const { t } = useTranslation('stats');
  const format = useFormatter();
  const { ref, width, height } = useSize<HTMLDivElement>();
  const [hovered, setHovered] = useState<number | null>(null);
  const slices = [
    ...items.map((item, i) => ({
      name: item.name ?? t('legend.deleted'),
      value: item.value,
      color: chartColor(i),
    })),
    ...(others > 0 ? [{ name: t('legend.others'), value: others, color: OTHERS }] : []),
  ];
  const sum = Math.max(
    1,
    slices.reduce((s, x) => s + x.value, 0),
  );
  const side = Math.max(0, Math.min(width, height));
  const radius = side / 2 - 2;
  const thickness = Math.max(10, radius * 0.32);
  const center = side / 2;
  let angle = -Math.PI / 2;
  const arc = (from: number, to: number): string => {
    const r = radius - thickness / 2;
    const large = to - from > Math.PI ? 1 : 0;
    const a = { x: center + r * Math.cos(from), y: center + r * Math.sin(from) };
    const b = { x: center + r * Math.cos(to), y: center + r * Math.sin(to) };
    return p`M${a.x},${a.y} A${r},${r} 0 ${large} 1 ${b.x},${b.y}`;
  };
  const selected = hovered === null ? null : slices[hovered];
  return (
    <div className="flex h-full min-h-0 items-center gap-4 max-sm:flex-col">
      <div ref={ref} className="relative h-full min-h-0 min-w-24 flex-1">
        {side > 0 ? (
          <svg width={side} height={side} className="mx-auto block" aria-hidden="true">
            {slices.map((slice, i) => {
              const sweep = (slice.value / sum) * Math.PI * 2;
              const from = angle;
              angle += sweep;
              if (slice.value <= 0) return null;
              // A 2 px gap between slices, in the card's colour.
              const gap = slices.length > 1 ? Math.min(sweep / 3, 2 / Math.max(1, radius)) : 0;
              return (
                <path
                  key={slice.name + String(i)}
                  d={
                    sweep >= Math.PI * 2 - 0.001
                      ? p`M${center},${center - radius + thickness / 2} a${radius - thickness / 2},${radius - thickness / 2} 0 1 1 -0.01,0`
                      : arc(from + gap, angle - gap)
                  }
                  fill="none"
                  stroke={slice.color}
                  strokeWidth={thickness}
                  opacity={hovered === null || hovered === i ? 1 : 0.45}
                  onPointerEnter={() => {
                    setHovered(i);
                  }}
                  onPointerLeave={() => {
                    setHovered(null);
                  }}
                />
              );
            })}
          </svg>
        ) : null}
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center text-center">
          <span className="text-lg font-semibold tabular-nums">
            {formatInUnit(format, unit, selected ? selected.value : total)}
          </span>
          <span className="max-w-[60%] truncate text-xs text-muted">
            {selected ? selected.name : t('legend.total')}
          </span>
        </div>
      </div>
      <ul className="flex max-h-full min-w-0 max-w-[50%] flex-col gap-1 overflow-y-auto text-sm max-sm:max-w-full">
        {slices.map((slice, i) => (
          <li
            key={slice.name + String(i)}
            className="flex min-w-0 items-center gap-2"
            onPointerEnter={() => {
              setHovered(i);
            }}
            onPointerLeave={() => {
              setHovered(null);
            }}
          >
            <span
              aria-hidden="true"
              className="size-2.5 shrink-0 rounded-[3px]"
              style={{ background: slice.color }}
            />
            <span className="min-w-0 flex-1 truncate text-secondary">{slice.name}</span>
            <span className="shrink-0 tabular-nums text-muted">
              {format.number(slice.value / sum, { style: 'percent' })}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------------------
// Heatmap
// ---------------------------------------------------------------------------------------

function Heatmap({
  cells,
  unit,
}: {
  readonly cells: readonly number[];
  readonly unit: MetricUnit;
}) {
  const { t } = useTranslation('stats');
  const format = useFormatter();
  const { ref, width, height } = useSize<HTMLDivElement>();
  const [hovered, setHovered] = useState<number | null>(null);
  const max = Math.max(1, ...cells);
  // Monday to Sunday, with the language's names (5 January 2026 is a Monday).
  const days = Array.from({ length: 7 }, (_, i) =>
    format.date(`2026-01-${String(5 + i).padStart(2, '0')}T12:00:00Z`, {
      weekday: 'short',
      timeZone: 'UTC',
    }),
  );
  const left = 36;
  const bottom = 16;
  // The cells fill what there is, with no minimum: they never overflow the widget.
  const cellWidth = Math.max(0, (width - left) / 24);
  const cellHeight = Math.max(0, (height - bottom) / 7);
  // If not all the labels fit, every other one (the days) or more spaced out (the hours).
  const dayStep = cellHeight >= 13 ? 1 : 2;
  const hourStep = [3, 6, 12].find((step) => step * cellWidth >= 40) ?? 24;
  const hours = Array.from({ length: 24 / hourStep }, (_, i) => i * hourStep);
  return (
    <div ref={ref} className="relative h-full min-h-0 w-full">
      {width > 0 && height > 0 ? (
        <svg
          width={width}
          height={height}
          className="block"
          aria-hidden="true"
          onPointerLeave={() => {
            setHovered(null);
          }}
        >
          {days.map((day, d) =>
            d % dayStep !== 0 ? null : (
              <text
                key={day}
                x={left - 6}
                y={d * cellHeight + cellHeight / 2}
                textAnchor="end"
                dominantBaseline="middle"
                className="fill-muted text-2xs"
              >
                {day}
              </text>
            ),
          )}
          {hours.map((h) => (
            <text
              key={h}
              x={left + h * cellWidth}
              y={height - 3}
              className="fill-muted text-2xs tabular-nums"
            >
              {format.date(`2026-01-05T${String(h).padStart(2, '0')}:00:00Z`, {
                hour: 'numeric',
                timeZone: 'UTC',
              })}
            </text>
          ))}
          {cells.map((value, i) => {
            const d = Math.floor(i / 24);
            const h = i % 24;
            return (
              <rect
                key={i}
                x={left + h * cellWidth + 1}
                y={d * cellHeight + 1}
                width={Math.max(1, cellWidth - 2)}
                height={Math.max(1, cellHeight - 2)}
                rx={Math.min(3, cellWidth / 4)}
                // A single hue, from almost nothing to full: the intensity is the data.
                fill={value > 0 ? chartColor(0) : 'var(--surface-hover)'}
                fillOpacity={value > 0 ? 0.18 + 0.82 * (value / max) : 1}
                stroke={hovered === i ? 'var(--text-primary)' : 'none'}
                strokeWidth={1.5}
                onPointerEnter={() => {
                  setHovered(i);
                }}
              />
            );
          })}
        </svg>
      ) : null}
      {hovered !== null ? (
        <ChartTooltip
          x={left + (hovered % 24) * cellWidth + cellWidth / 2}
          y={Math.floor(hovered / 24) * cellHeight - 44}
          width={width}
        >
          <p className="text-xs text-muted">
            {t('tooltip.dayAndHour', {
              day: days[Math.floor(hovered / 24)] ?? '',
              time: format.date(`2026-01-05T${String(hovered % 24).padStart(2, '0')}:00:00Z`, {
                hour: '2-digit',
                minute: '2-digit',
                timeZone: 'UTC',
              }),
            })}
          </p>
          <p className="font-medium tabular-nums text-primary">
            {formatInUnit(format, unit, cells[hovered] ?? 0)}
          </p>
        </ChartTooltip>
      ) : null}
      <div className="sr-only">
        <table>
          <tbody>
            {days.map((day, d) => (
              <tr key={day}>
                <th scope="row">{day}</th>
                {Array.from({ length: 24 }, (_, h) => (
                  <td key={h}>{cells[d * 24 + h] ?? 0}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------------------

function RecentJoins({
  items,
}: {
  readonly items: Extract<WidgetResult, { kind: 'joins' }>['items'];
}) {
  const { t } = useTranslation('stats');
  const format = useFormatter();
  const now = Date.now();
  return (
    <ul className="flex flex-col gap-0.5">
      {items.map((item) => (
        <li
          key={item.user.id}
          className="flex h-10 items-center gap-2.5 rounded-ui px-2"
          data-animates-images
        >
          <Avatar
            size="sm"
            name={item.user.name ?? t('legend.deleted')}
            src={item.user.avatarUrl ?? null}
            accentColor={item.user.accentColor ?? null}
          />
          <span className="min-w-0 flex-1 truncate text-sm">
            {item.user.name ?? t('legend.deleted')}
          </span>
          <time
            dateTime={item.joinedAt}
            title={format.date(item.joinedAt, { dateStyle: 'long', timeStyle: 'short' })}
            className="shrink-0 text-xs text-muted"
          >
            {format.timeAgo(item.joinedAt, now)}
          </time>
        </li>
      ))}
    </ul>
  );
}

function Invites({
  items,
}: {
  readonly items: Extract<WidgetResult, { kind: 'invites' }>['items'];
}) {
  const { t } = useTranslation('stats');
  const format = useFormatter();
  return (
    <ul className="flex flex-col gap-0.5">
      {items.map((item) => (
        <li key={item.code} className="flex h-11 items-center gap-2.5 rounded-ui px-2">
          <span
            className="flex size-6 shrink-0 items-center justify-center rounded-ui bg-surface-hover text-muted"
            data-still-icons
          >
            <Link2 aria-hidden="true" className="size-3.5" />
          </span>
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate font-mono text-sm">
              {item.custom === true ? `${INVITE_PATH}${item.code}` : item.code}
            </span>
            <span className="truncate text-xs text-muted">
              {/* The custom invite (Tier 2) belongs to nobody and to no channel. */}
              {item.custom === true
                ? t('invites.custom')
                : item.inviter?.name
                  ? t('invites.fromWhom', {
                      name: item.inviter.name,
                      channel: item.channel?.name ?? t('legend.deletedChannel'),
                    })
                  : t('invites.channelOnly', {
                      channel: item.channel?.name ?? t('legend.deletedChannel'),
                    })}
            </span>
          </span>
          <span className="shrink-0 text-sm tabular-nums text-secondary">
            {item.maxUses === null
              ? t('invites.uses', { count: item.uses, uses: format.number(item.uses) })
              : t('invites.usesOf', {
                  uses: format.number(item.uses),
                  max: format.number(item.maxUses),
                })}
          </span>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------------------
// A widget's result
// ---------------------------------------------------------------------------------------

/** Whether a result has nothing to show (a freshly created server). */
export function isEmptyResult(result: WidgetResult): boolean {
  switch (result.kind) {
    case 'number':
      return false;
    case 'series':
      return result.values.every((v) => v === 0) && (result.previous ?? []).every((v) => v === 0);
    case 'stacked':
      return result.series.every((s) => s.values.every((v) => v === 0));
    case 'categories':
      return result.items.length === 0 && result.others === 0;
    case 'heatmap':
      return result.cells.every((v) => v === 0);
    case 'joins':
    case 'invites':
      return result.items.length === 0;
  }
}

export function Chart({
  type,
  metric,
  groupBy,
  result,
}: {
  readonly type: WidgetType;
  readonly metric: keyof typeof METRICS;
  readonly groupBy: Grouping;
  readonly result: WidgetResult;
}) {
  const unit = METRICS[metric].unit;
  if (isEmptyResult(result)) return <EmptyChart />;
  switch (result.kind) {
    case 'number':
      return <NumberChart value={result.value} previous={result.previous} unit={unit} />;
    case 'series':
      return (
        <TimeSeries
          type={type === 'area' ? 'area' : type === 'bar' ? 'bar' : 'line'}
          groupBy={groupBy}
          buckets={result.buckets}
          values={result.values}
          previous={result.previous}
          unit={unit}
        />
      );
    case 'stacked':
      return (
        <StackedBars
          groupBy={groupBy}
          buckets={result.buckets}
          series={result.series}
          unit={unit}
        />
      );
    case 'categories':
      return type === 'donut' ? (
        <Donut items={result.items} others={result.others} total={result.total} unit={unit} />
      ) : (
        <Ranking
          items={result.items}
          others={result.others}
          groupBy={groupBy}
          unit={unit}
          numbered={type === 'ranking'}
        />
      );
    case 'heatmap':
      return <Heatmap cells={result.cells} unit={unit} />;
    case 'joins':
      return <RecentJoins items={result.items} />;
    case 'invites':
      return <Invites items={result.items} />;
  }
}
