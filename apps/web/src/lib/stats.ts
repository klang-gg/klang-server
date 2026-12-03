/**
 * A server's stats on the web (docs/02, stats; docs/08): the dashboards, the
 * queries and what is done with them.
 *
 * Nothing is requested by itself every so often (no polling). The dashboards
 * are kept up to date with `STATS_DASHBOARDS_UPDATE`; the numbers are requested when a
 * dashboard opens, when the range changes and **when coming back to the tab**
 * (`refetchOnWindowFocus`), which is when someone wants the latest. The API keeps them for a
 * minute, so looking again costs nothing.
 */
import {
  resultToCsv,
  type WidgetQuery,
  type CreateDashboard,
  type UpdateDashboard,
  type Dashboard,
  type ServerDashboards,
  type StatsRange,
  type StatsResponse,
  type WidgetResult,
  type Widget,
} from '@klang/shared';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { create } from 'zustand';

import { ApiRequestError, api } from './api.js';

export const dashboardsQueryKey = (guildId: string) => ['stats', guildId, 'dashboards'] as const;

/**
 * The servers whose backfill of past data has already announced it finished
 * (STATS_DASHBOARDS_UPDATE with `refreshed`). In a small server it finishes in milliseconds
 * and the notice can arrive before the response that still said `backfilling`: without
 * this, "Calculating earlier activity…" stayed on.
 */
export const useBackfillDone = create<{
  readonly done: ReadonlySet<string>;
  readonly markDone: (guildId: string) => void;
}>((set) => ({
  done: new Set(),
  markDone: (guildId) => {
    set((state) => ({ done: new Set(state.done).add(guildId) }));
  },
}));

export function useDashboards(guildId: string) {
  return useQuery({
    queryKey: dashboardsQueryKey(guildId),
    queryFn: () => api.get<ServerDashboards>(`/api/v1/guilds/${guildId}/stats/dashboards`),
    staleTime: 5 * 60_000,
    enabled: guildId !== '',
  });
}

/** The viewer's time zone: the heatmap goes in it. */
export function viewerTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** What is needed to compute a widget: without title or position. */
export function toWidgetQuery(widget: Widget): WidgetQuery {
  const { title: _title, layout: _layout, ...query } = widget;
  return query;
}

/**
 * The numbers of some widgets, in one go. While those of another range arrive, the previous
 * ones stay in view (no jumps or skeletons when switching from 7 to 30 days).
 */
export function useStatsQuery(
  guildId: string,
  widgets: readonly Widget[],
  range: StatsRange,
  compare: boolean,
  enabled = true,
) {
  const queries = widgets.map(toWidgetQuery);
  const tz = viewerTimeZone();
  return useQuery({
    queryKey: ['stats', guildId, 'query', queries, range, compare, tz] as const,
    queryFn: () =>
      api.post<StatsResponse>(`/api/v1/guilds/${guildId}/stats/query`, {
        widgets: queries,
        range,
        compare,
        tz,
      }),
    enabled: enabled && queries.length > 0,
    staleTime: 60_000,
    refetchOnWindowFocus: true,
    placeholderData: keepPreviousData,
  });
}

export function useCreateDashboard(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateDashboard) =>
      api.post<Dashboard>(`/api/v1/guilds/${guildId}/stats/dashboards`, data),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: dashboardsQueryKey(guildId) }),
  });
}

export function useEditDashboard(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, changes }: { id: string; changes: UpdateDashboard }) =>
      api.patch<Dashboard>(`/api/v1/guilds/${guildId}/stats/dashboards/${id}`, changes),
    onSuccess: (panel) => {
      // At once, without waiting for the list to come back: what was saved is what is seen.
      queryClient.setQueryData<ServerDashboards>(dashboardsQueryKey(guildId), (before) =>
        before
          ? {
              ...before,
              shared: before.shared.map((p) => (p.id === panel.id ? panel : p)),
              mine: before.mine.map((p) => (p.id === panel.id ? panel : p)),
            }
          : before,
      );
    },
  });
}

export function useDeleteDashboard(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete(`/api/v1/guilds/${guildId}/stats/dashboards/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: dashboardsQueryKey(guildId) }),
  });
}

export function useReorderDashboards(guildId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ shared, ids }: { shared: boolean; ids: string[] }) =>
      api.put(`/api/v1/guilds/${guildId}/stats/dashboards/order`, { shared, ids }),
    onMutate: ({ shared, ids }) => {
      // It looks sorted on drop, without waiting for the network.
      queryClient.setQueryData<ServerDashboards>(dashboardsQueryKey(guildId), (before) => {
        if (!before) return before;
        const list = shared ? before.shared : before.mine;
        const sorted = ids.flatMap((id) => list.filter((p) => p.id === id));
        return shared ? { ...before, shared: sorted } : { ...before, mine: sorted };
      });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: dashboardsQueryKey(guildId) }),
  });
}

/** Downloads a widget's data as CSV (headers in English: they're data, not interface). */
export function downloadCsv(name: string, result: WidgetResult): void {
  const blob = new Blob([`﻿${resultToCsv(result)}`], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  // A file name without what some system doesn't accept.
  link.download = `${name.replace(/[\\/:*?"<>|]+/g, '-').trim() || 'klang'}.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}

/** The change from the previous period, in %, or `null` if it can't be said (from 0 to something). */
export function percentChange(value: number, previous: number | null): number | null {
  if (previous === null) return null;
  if (previous === 0) return value === 0 ? 0 : null;
  return ((value - previous) / previous) * 100;
}

/** The text of an API failure (already in its language), or a default one if it's not from the API. */
export function errorMessage(error: unknown, fallback: string): string {
  return error instanceof ApiRequestError ? error.message : fallback;
}
