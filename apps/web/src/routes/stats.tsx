/**
 * A server's stats (`/servers/:id/stats`, docs/00 and docs/08): a view of its own, large,
 * with the dashboards in the frame's column (components/stats) and here the chosen
 * one: its header (range, compare, when it was updated, edit) and its widget grid.
 *
 * Changing the range or the comparison while viewing saves nothing: it's your view. In
 * edit mode it's saved with the dashboard, together with the widgets, their place and size.
 */
import { selectStatus, selectUser, useGatewayStore, useServer } from '@klang/client/gateway-store';
import {
  RANGE_PRESETS,
  Permission,
  utcDay,
  canEditDashboard,
  addDays,
  type Dashboard,
  type StatsRange,
  type Server,
  type Widget,
} from '@klang/shared';
import {
  Button,
  IconButton,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Skeleton,
  Switch,
  showToast,
  cn,
} from '@klang/ui';
import { Plus } from '@klang/ui/icons';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  CalendarRange,
  ChartColumn,
  LayoutDashboard,
  LoaderCircle,
  Pencil,
  RefreshCw,
  Users,
  UserRound,
} from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { EmptyState } from '../components/pane.js';
import { isEmptyResult } from '../components/stats/charts.js';
import { WidgetEditor } from '../components/stats/widget-editor.js';
import { WidgetGrid, useIsMobile } from '../components/stats/widget-grid.js';
import { useFormatter } from '../i18n/format.js';
import { can } from '../lib/servers.js';
import { compactLayout, inReadingOrder, freeSlot } from '../lib/stats-grid.js';
import {
  errorMessage,
  useStatsQuery,
  useEditDashboard,
  useDashboards,
  useBackfillDone,
} from '../lib/stats.js';
import { statsRoute } from '../router.js';

/** The dashboard's range: the usual four and a custom one, in a well with the chosen one lit. */
function RangePicker({
  value,
  onChange,
}: {
  readonly value: StatsRange;
  readonly onChange: (range: StatsRange) => void;
}) {
  const { t } = useTranslation('stats');
  const format = useFormatter();
  const today = utcDay(Date.now());
  const custom = !('preset' in value);
  const [from, setFrom] = useState(custom ? value.from : addDays(today, -29));
  const [to, setTo] = useState(custom ? value.to : today);
  const [open, setOpen] = useState(false);
  const id = useId();
  const buttonClass = (active: boolean) =>
    cn(
      'flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[6px] px-2.5 text-sm font-medium outline-none transition-[background-color,color] duration-150 ease-out',
      'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-hover',
      active ? 'bg-surface-raised text-primary shadow-raised' : 'text-secondary hover:text-primary',
    );
  return (
    <div
      role="radiogroup"
      aria-label={t('range.label')}
      className="flex h-10 max-w-full items-center gap-0.5 overflow-x-auto rounded-ui bg-surface-ground p-1 ring-1 ring-inset ring-line"
    >
      {RANGE_PRESETS.map((preset) => (
        <button
          key={preset}
          type="button"
          role="radio"
          aria-checked={'preset' in value && value.preset === preset}
          className={buttonClass('preset' in value && value.preset === preset)}
          onClick={() => {
            onChange({ preset });
          }}
        >
          {t(`range.tooShort.${preset}`)}
        </button>
      ))}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button type="button" role="radio" aria-checked={custom} className={buttonClass(custom)}>
            <CalendarRange aria-hidden="true" className="size-4" />
            {custom
              ? t('range.fromTo', {
                  from: format.date(`${value.from}T00:00:00Z`, {
                    day: 'numeric',
                    month: 'short',
                    timeZone: 'UTC',
                  }),
                  until: format.date(`${value.to}T00:00:00Z`, {
                    day: 'numeric',
                    month: 'short',
                    timeZone: 'UTC',
                  }),
                })
              : t('range.custom')}
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-72 p-4">
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (from > to) return;
              onChange({ from, to });
              setOpen(false);
            }}
          >
            <label
              htmlFor={`${id}-from`}
              className="flex flex-col gap-1.5 text-sm font-medium text-secondary"
            >
              {t('range.from')}
              <Input
                id={`${id}-from`}
                type="date"
                value={from}
                max={to}
                onChange={(e) => {
                  setFrom(e.target.value);
                }}
              />
            </label>
            <label
              htmlFor={`${id}-to`}
              className="flex flex-col gap-1.5 text-sm font-medium text-secondary"
            >
              {t('range.until')}
              <Input
                id={`${id}-to`}
                type="date"
                value={to}
                min={from}
                max={today}
                onChange={(e) => {
                  setTo(e.target.value);
                }}
              />
            </label>
            <p className="text-xs text-muted">{t('range.inUtc')}</p>
            <Button type="submit" size="sm" disabled={from === '' || to === '' || from > to}>
              {t('range.apply')}
            </Button>
          </form>
        </PopoverContent>
      </Popover>
    </div>
  );
}

/** "Updated 1 min ago", which repaints itself every half minute (without requesting anything). */
function UpdatedAgo({ at }: { readonly at: string }) {
  const { t } = useTranslation('stats');
  const format = useFormatter();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 30_000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  return (
    <time
      dateTime={at}
      className="text-xs text-muted"
      title={format.date(at, { dateStyle: 'medium', timeStyle: 'medium' })}
    >
      {t('header.updated', { when: format.timeAgo(at, Math.max(now, Date.parse(at))) })}
    </time>
  );
}

interface Draft {
  readonly widgets: Widget[];
  readonly range: StatsRange;
  readonly compare: boolean;
}

/**
 * The first time they're opened, the API counts the past in the background (docs/02,
 * backfill): it's said here, small, without covering what's already there.
 * When it finishes, `STATS_DASHBOARDS_UPDATE` brings the new numbers and this goes away
 * on its own.
 */
function BackfillingBadge() {
  const { t } = useTranslation('stats');
  return (
    <span
      role="status"
      title={t('header.backfillingText')}
      className="flex items-center gap-1.5 text-xs text-muted animate-[fade-in_200ms_var(--ease-out)]"
    >
      <LoaderCircle
        aria-hidden="true"
        className="size-3.5 animate-spin motion-reduce:animate-none"
      />
      {t('header.backfilling')}
      <span className="sr-only">{t('header.backfillingText')}</span>
    </span>
  );
}

function DashboardView({
  server,
  panel,
  allDashboards,
  backfilling,
}: {
  readonly server: Server;
  readonly panel: Dashboard;
  readonly allDashboards: readonly Dashboard[];
  readonly backfilling: boolean;
}) {
  const { t } = useTranslation('stats');
  const navigate = useNavigate();
  const me = useGatewayStore(selectUser);
  const isMobile = useIsMobile();
  const editable = canEditDashboard(BigInt(server.permissions), panel, me?.id ?? '') && !isMobile;
  const save = useEditDashboard(server.id);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [viewing, setViewing] = useState<{ range: StatsRange; compare: boolean }>({
    range: panel.range,
    compare: panel.compare,
  });
  const [editor, setEditor] = useState<{ widget: Widget | null } | null>(null);

  const widgets = draft?.widgets ?? panel.widgets;
  const activeRange = draft?.range ?? viewing.range;
  const activeCompare = draft?.compare ?? viewing.compare;
  const query = useStatsQuery(server.id, widgets, activeRange, activeCompare);
  const results = query.data?.results;
  const allEmpty =
    !backfilling &&
    results !== undefined &&
    widgets.length > 0 &&
    widgets.every((w) => {
      const r = results[w.id]?.result;
      return !r || isEmptyResult(r) || (r.kind === 'number' && r.value === 0);
    });

  const setWidgets = (next: Widget[]): void => {
    setDraft((prev) => (prev ? { ...prev, widgets: next } : prev));
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-2">
        <div className="flex min-w-48 flex-1 items-center gap-2">
          <ChartColumn aria-hidden="true" className="size-5 shrink-0 text-muted" />
          <h1 className="min-w-0 truncate text-lg font-semibold">{panel.name}</h1>
          <span className="flex shrink-0 items-center gap-1 text-xs text-muted" data-still-icons>
            {panel.ownerId === null ? (
              <Users aria-hidden="true" className="size-3.5" />
            ) : (
              <UserRound aria-hidden="true" className="size-3.5" />
            )}
            {panel.ownerId === null ? t('header.shared') : t('header.onlyYou')}
          </span>
        </div>
        {/* On mobile there's no column: the dashboards, in a dropdown. */}
        {isMobile && allDashboards.length > 1 ? (
          <select
            aria-label={t('column.title')}
            value={panel.id}
            onChange={(event) => {
              void navigate({
                to: '/servers/$guildId/stats',
                params: { guildId: server.id },
                search: { panel: event.target.value },
              });
            }}
            className="h-9 w-full rounded-ui bg-surface-ground px-3 text-base text-primary outline-none ring-1 ring-inset ring-line focus-visible:ring-2 focus-visible:ring-accent-hover"
          >
            {allDashboards.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <RangePicker
            value={activeRange}
            onChange={(range) => {
              if (draft) setDraft({ ...draft, range });
              else setViewing((prev) => ({ ...prev, range }));
            }}
          />
          <label className="flex h-10 items-center gap-2 px-1 text-sm text-secondary">
            <Switch
              label={t('header.compare')}
              checked={activeCompare}
              onCheckedChange={(compare) => {
                if (draft) setDraft({ ...draft, compare });
                else setViewing((prev) => ({ ...prev, compare }));
              }}
            />
            <span aria-hidden="true">{t('header.compare')}</span>
          </label>
          {draft ? (
            <>
              <Button
                variant="secondary"
                onClick={() => {
                  setEditor({ widget: null });
                }}
              >
                <Plus aria-hidden="true" />
                {t('header.add')}
              </Button>
              <Button
                variant="ghost"
                onClick={() => {
                  setDraft(null);
                }}
              >
                {t('editor.cancel')}
              </Button>
              <Button
                disabled={save.isPending}
                onClick={() => {
                  save.mutate(
                    {
                      id: panel.id,
                      changes: {
                        // In reading order: the mobile one and the screen reader's.
                        widgets: inReadingOrder(draft.widgets),
                        range: draft.range,
                        compare: draft.compare,
                      },
                    },
                    {
                      onSuccess: (saved) => {
                        setDraft(null);
                        setViewing({ range: saved.range, compare: saved.compare });
                        showToast(t('header.saved'));
                      },
                      onError: (error) => {
                        showToast(errorMessage(error, t('header.saveFailed')), { kind: 'error' });
                      },
                    },
                  );
                }}
              >
                {t('header.save')}
              </Button>
            </>
          ) : (
            <>
              {backfilling ? (
                <BackfillingBadge />
              ) : query.data ? (
                <UpdatedAgo at={query.data.generatedAt} />
              ) : null}
              <IconButton
                label={t('header.refresh')}
                size="sm"
                disabled={query.isFetching}
                onClick={() => {
                  void query.refetch();
                }}
              >
                <RefreshCw
                  aria-hidden="true"
                  className={cn(query.isFetching && 'animate-spin motion-reduce:animate-none')}
                />
              </IconButton>
              {editable ? (
                <Button
                  variant="secondary"
                  onClick={() => {
                    setDraft({
                      widgets: panel.widgets,
                      range: viewing.range,
                      compare: viewing.compare,
                    });
                  }}
                >
                  <Pencil aria-hidden="true" />
                  {t('header.edit')}
                </Button>
              ) : null}
            </>
          )}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto" data-scrollable>
        <div className="mx-auto flex w-full max-w-[1600px] flex-col gap-4 p-4 md:p-6">
          {draft ? (
            <p role="status" className="text-sm text-secondary">
              {t('editor.help')}
            </p>
          ) : null}
          {allEmpty ? (
            <p className="rounded-card bg-surface-raised px-4 py-3 text-sm text-secondary shadow-raised [text-wrap:pretty]">
              {t('empty.newServer')}
            </p>
          ) : null}
          {query.isError ? (
            <div
              role="alert"
              className="flex items-center justify-between gap-3 rounded-card bg-surface-raised px-4 py-3 text-sm shadow-raised"
            >
              <span className="text-danger-text">{errorMessage(query.error, t('error.text'))}</span>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  void query.refetch();
                }}
              >
                {t('error.retry')}
              </Button>
            </div>
          ) : null}
          {widgets.length === 0 ? (
            <div className="flex flex-1 items-center justify-center py-16">
              <EmptyState title={t('empty.emptyDashboard')} icon={LayoutDashboard}>
                <p className="max-w-sm text-base text-secondary [text-wrap:pretty]">
                  {editable ? t('empty.emptyDashboardText') : t('empty.emptyDashboardNoPermission')}
                </p>
                {editable ? (
                  <Button
                    variant="secondary"
                    onClick={() => {
                      setDraft(
                        (prev) =>
                          prev ?? { widgets: [], range: viewing.range, compare: viewing.compare },
                      );
                      setEditor({ widget: null });
                    }}
                  >
                    <Plus aria-hidden="true" />
                    {t('header.add')}
                  </Button>
                ) : null}
              </EmptyState>
            </div>
          ) : (
            <WidgetGrid
              widgets={widgets}
              results={results}
              loading={query.isFetching}
              editing={draft !== null}
              onChange={setWidgets}
              onEdit={(widget) => {
                setEditor({ widget });
              }}
              onDuplicate={(widget) => {
                const copy: Widget = {
                  ...widget,
                  id: `${widget.id.slice(0, 8)}${Math.random().toString(36).slice(2, 6)}`,
                  layout: freeSlot(widgets, widget.layout.w, widget.layout.h),
                };
                setWidgets([...widgets, copy]);
              }}
              onRemove={(widget) => {
                setWidgets(compactLayout(widgets.filter((w) => w.id !== widget.id)));
              }}
            />
          )}
        </div>
      </div>

      {editor ? (
        <WidgetEditor
          server={server}
          open
          initial={editor.widget}
          dashboardRange={activeRange}
          compare={activeCompare}
          onOpenChange={(open) => {
            if (!open) setEditor(null);
          }}
          onSave={(widget) => {
            const base = draft?.widgets ?? panel.widgets;
            const exists = base.some((w) => w.id === widget.id);
            const layout = widget.layout ?? { x: 0, y: 0, w: 6, h: 4 };
            const updated: Widget = {
              ...widget,
              layout: exists ? layout : freeSlot(base, layout.w, layout.h),
            };
            const list = exists
              ? base.map((w) => (w.id === updated.id ? updated : w))
              : [...base, updated];
            setDraft((prev) => ({
              widgets: compactLayout(list),
              range: prev?.range ?? viewing.range,
              compare: prev?.compare ?? viewing.compare,
            }));
            setEditor(null);
          }}
        />
      ) : null}
    </div>
  );
}

export function Stats() {
  const { t } = useTranslation('stats');
  const { guildId } = statsRoute.useParams();
  const { panel: selectedId } = statsRoute.useSearch();
  const server = useServer(guildId);
  const status = useGatewayStore(selectStatus);
  const navigate = useNavigate();
  const canView = server ? can(server.permissions, Permission.VIEW_GUILD_INSIGHTS) : false;
  const dashboards = useDashboards(canView ? guildId : '');
  const backfillDone = useBackfillDone((state) => state.done.has(guildId));

  useEffect(() => {
    if (status === 'ready' && !server) void navigate({ to: '/messages' });
  }, [status, server, navigate]);

  if (!server) return null;
  if (!canView) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <EmptyState title={t('noPermission.title')} icon={ChartColumn}>
          <p className="max-w-sm text-base text-secondary [text-wrap:pretty]">
            {t('noPermission.text')}
          </p>
          <Button variant="secondary" asChild>
            <Link to="/servers/$guildId" params={{ guildId }}>
              {t('noPermission.back')}
            </Link>
          </Button>
        </EmptyState>
      </div>
    );
  }

  const data = dashboards.data;
  const allDashboards = [...(data?.shared ?? []), ...(data?.mine ?? [])];
  const panel = allDashboards.find((p) => p.id === selectedId) ?? allDashboards[0] ?? null;

  if (dashboards.isPending) {
    return (
      <div className="flex min-w-0 flex-1 flex-col" aria-busy="true" aria-label={t('loading')}>
        <div className="flex h-14 items-center border-b border-line px-4">
          <Skeleton className="h-5 w-40" />
        </div>
        <div className="grid grid-cols-1 gap-3 p-4 md:grid-cols-12 md:p-6">
          {[3, 3, 3, 3, 8, 4].map((w, i) => (
            <Skeleton
              key={i}
              className={cn(
                'rounded-card',
                w === 3
                  ? 'h-36 md:col-span-3'
                  : w === 8
                    ? 'h-80 md:col-span-8'
                    : 'h-80 md:col-span-4',
              )}
            />
          ))}
        </div>
      </div>
    );
  }

  if (!panel) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <EmptyState title={t('empty.noDashboards')} icon={LayoutDashboard}>
          <p className="max-w-sm text-base text-secondary [text-wrap:pretty]">
            {t('empty.noDashboardsText')}
          </p>
        </EmptyState>
      </div>
    );
  }

  // Changing dashboard starts from scratch (range, editing): it's another dashboard.
  return (
    <DashboardView
      key={panel.id}
      server={server}
      panel={panel}
      allDashboards={allDashboards}
      backfilling={(data?.backfilling ?? false) && !backfillDone}
    />
  );
}
