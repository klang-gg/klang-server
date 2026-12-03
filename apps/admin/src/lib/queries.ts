/**
 * What the panel asks the API for. No gateway: the panel doesn't need real time, and what
 * changes shows when you come back to the screen (or with "Refresh").
 *
 * The query keys (`['user', id]`…) are internal strings, also used by the screens'
 * `invalidateQueries`: renaming a segment means renaming it in every screen at once.
 */
import {
  type AdminApplication,
  type AdminBotBetaRequest,
  type AdminBotDeveloper,
  type AdminUserFilter,
  type AdminGameCounts,
  type AdminGameDetail,
  type AdminGameRow,
  type GameTasksState,
  type AdminDiscoveryFilter,
  type GameFilter,
  type AdminUserBilling,
  type AdminServerBilling,
  type AdminGrant,
  type AdminPaymentsPage,
  type AdminSubscription,
  type AdminSubscriptionRow,
  type Product,
  type SubscriptionStatus,
  type SubscriptionKind,
  type AdminMetrics,
  type AdminChannel,
  type AdminModifiedClientRow,
  type AdminSignupAttempt,
  type AdminSignupFlagRow,
  type SignupFlagStatus,
  type AdminInvestigation,
  type AdminMessage,
  type AdminStaffMember,
  type AdminPage,
  type AdminLogRow,
  type AdminReport,
  type AdminReportRow,
  type AdminSummary,
  type AdminServerDetail,
  type AdminServerRow,
  type AdminUserDetail,
  type AdminUserRow,
  type BetaCodePage,
  type ReportStatus,
  type StaffMe,
  signupAttemptSearch,
} from '@klang/shared';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

import { api } from './api.js';
import { API_URL } from './env.js';

const A = '/api/admin/v1';

/**
 * The user list's filters (besides `all`, which is not filtering). `modified`, `flagged` and
 * `refused` aren't `GET /users` filters: they're their own lists (`GET /modified-clients`, and
 * since 0.0.26 `GET /signup-flags` and `GET /signup-attempts`).
 */
export const USER_FILTERS = [
  'online',
  'voice',
  'sanctioned',
  'modified',
  'flagged',
  'refused',
] as const;
export type UserFilter = (typeof USER_FILTERS)[number];

function withCursor(
  path: string,
  extra: Record<string, string | undefined>,
  cursor: string | null,
) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(extra)) if (value) params.set(key, value);
  if (cursor) params.set('before', cursor);
  const q = params.toString();
  return q === '' ? path : `${path}?${q}`;
}

function usePages<T>(
  key: readonly unknown[],
  path: string,
  extra: Record<string, string | undefined>,
) {
  return useInfiniteQuery({
    queryKey: key,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api.get<AdminPage<T>>(withCursor(path, extra, pageParam)),
    getNextPageParam: (last) => last.next ?? undefined,
  });
}

export const useMe = () =>
  useQuery({ queryKey: ['me'], queryFn: () => api.get<StaffMe>(`${A}/me`), retry: false });

/**
 * What this instance has (0.0.30, docs/14), from `/me`, which the panel already asks for on
 * entering: Klang Cloud sells plans and has Discovery; a self-hosted install, maybe neither.
 * Before it answers (or from an older API), Klang Cloud.
 */
export function useInstanceFeatures(): {
  readonly billing: boolean;
  readonly discovery: boolean;
  /** Where people write to whoever runs it (`CONTACT_EMAIL`), or null. */
  readonly contactEmail: string | null;
} {
  const instance = useMe().data?.instance;
  return {
    billing: instance?.billing ?? true,
    discovery: instance?.discovery ?? true,
    contactEmail: instance?.contactEmail ?? null,
  };
}

export const useMetrics = () =>
  useQuery({ queryKey: ['metrics'], queryFn: () => api.get<AdminMetrics>(`${A}/metrics`) });

export const useOverview = () =>
  useQuery({ queryKey: ['overview'], queryFn: () => api.get<AdminSummary>(`${A}/stats`) });

export const useReports = (status: ReportStatus) =>
  usePages<AdminReportRow>(['reports', status], `${A}/reports`, { status });

export const useReport = (id: string) =>
  useQuery({
    queryKey: ['report', id],
    queryFn: () => api.get<AdminReport>(`${A}/reports/${id}`),
  });

export const useUsers = (q: string, filter?: AdminUserFilter) =>
  usePages<AdminUserRow>(['users', q, filter ?? 'all'], `${A}/users`, {
    q,
    filter,
  });

/** The accounts with a modified client, from the most recent last time to the oldest. */
export const useModifiedClients = () =>
  usePages<AdminModifiedClientRow>(['modified-clients'], `${A}/modified-clients`, {});

/** The new accounts flagged for coming from a sanctioned IP (0.0.26), to review or reviewed. */
export const useSignupFlags = (status: SignupFlagStatus) =>
  usePages<AdminSignupFlagRow>(['signup-flags', status], `${A}/signup-flags`, { status });

/**
 * The refused sign-ups with that email or IP (0.0.26). Only searching: without something that
 * looks like one, nothing is asked (each search goes to the staff audit log).
 */
export const useSignupAttempts = (q: string) =>
  useInfiniteQuery({
    queryKey: ['signup-attempts', q],
    enabled: signupAttemptSearch(q) !== null,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api.get<AdminPage<AdminSignupAttempt>>(
        withCursor(`${A}/signup-attempts`, { q: q.trim() }, pageParam),
      ),
    getNextPageParam: (last) => last.next ?? undefined,
  });

export const useUser = (id: string) =>
  useQuery({
    queryKey: ['user', id],
    queryFn: () => api.get<AdminUserDetail>(`${A}/users/${id}`),
  });

/** With `discovery`, only the Discovery ones: listed, featured or removed (docs/02). */
export const useServers = (q: string, discovery?: AdminDiscoveryFilter) =>
  usePages<AdminServerRow>(['servers', q, discovery ?? 'all'], `${A}/guilds`, {
    q,
    discovery,
  });

export const useServer = (id: string) =>
  useQuery({
    queryKey: ['server', id],
    queryFn: () => api.get<AdminServerDetail>(`${A}/guilds/${id}`),
  });

export const useInvestigations = () =>
  useQuery({
    queryKey: ['investigations'],
    queryFn: () => api.get<AdminInvestigation[]>(`${A}/investigations`),
  });

export const useMessages = (channelId: string, enabled: boolean) =>
  useInfiniteQuery({
    queryKey: ['messages', channelId],
    enabled,
    // Each page read stays in the audit log (`content_view`): coming back to the tab isn't
    // reading again.
    refetchOnWindowFocus: false,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api.get<AdminPage<AdminMessage>>(
        withCursor(`${A}/channels/${channelId}/messages`, {}, pageParam),
      ),
    getNextPageParam: (last) => last.next ?? undefined,
  });

/** What a conversation is: metadata, without an investigation (docs/09). */
export const useChannel = (channelId: string) =>
  useQuery({
    queryKey: ['channel', channelId],
    // Viewing it stays in the audit log (`channel_view`), like the messages.
    refetchOnWindowFocus: false,
    queryFn: () => api.get<AdminChannel>(`${A}/channels/${channelId}`),
  });

export const useStaff = () =>
  useQuery({ queryKey: ['staff'], queryFn: () => api.get<AdminStaffMember[]>(`${A}/staff`) });

export const useAuditLog = () => usePages<AdminLogRow>(['audit-log'], `${A}/audit-logs`, {});

/** The closed beta's codes (fase 9), with whether it's closed right now. */
export const useBetaCodes = () =>
  useInfiniteQuery({
    queryKey: ['beta'],
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api.get<BetaCodePage>(withCursor(`${A}/beta-invites`, {}, pageParam)),
    getNextPageParam: (last) => last.next ?? undefined,
  });

// --- Bots (Klang 0.0.25, U9) ---

/** The bots beta's list (admins), newest first. */
export const useBotDevelopers = () =>
  usePages<AdminBotDeveloper>(['bot-developers'], `${A}/bot-developers`, {});

/** The pending requests to join the bots beta (admins, U15), newest first. */
export const useBotBetaRequests = () =>
  usePages<AdminBotBetaRequest>(['bot-beta-requests'], `${A}/bot-beta-requests`, {});

/**
 * An application, by either id (`application_view` in the staff log: coming back to the tab
 * isn't viewing again). A bot's account asks for its own: the same id.
 */
export const useApplication = (id: string, enabled = true) =>
  useQuery({
    queryKey: ['application', id],
    enabled,
    refetchOnWindowFocus: false,
    queryFn: () => api.get<AdminApplication>(`${A}/applications/${id}`),
  });

/** An account's applications, deleted ones too (its Applications tab). */
export const useUserApplications = (userId: string, enabled: boolean) =>
  useQuery({
    queryKey: ['user-applications', userId],
    enabled,
    queryFn: () => api.get<AdminApplication[]>(`${A}/users/${userId}/applications`),
  });

// --- Billing (admins only) ---

export interface SubscriptionFilters {
  readonly kind?: SubscriptionKind | undefined;
  readonly product?: Product | undefined;
  readonly status?: SubscriptionStatus | undefined;
  readonly q?: string | undefined;
}

export const useSubscriptions = (filters: SubscriptionFilters) =>
  usePages<AdminSubscriptionRow>(
    ['subscriptions', filters.kind, filters.product, filters.status, filters.q],
    `${A}/subscriptions`,
    {
      type: filters.kind,
      product: filters.product,
      status: filters.status,
      q: filters.q,
    },
  );

export const useSubscription = (id: string) =>
  useQuery({
    queryKey: ['subscription', id],
    queryFn: () => api.get<AdminSubscription>(`${A}/subscriptions/${id}`),
  });

/**
 * Stripe's payments go by Stripe's cursor (`after`, the id of the last one seen), not by pages:
 * the first page has none.
 */
function usePayments(key: readonly unknown[], path: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: key,
    enabled,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api.get<AdminPaymentsPage>(
        pageParam === null ? path : `${path}?after=${encodeURIComponent(pageParam)}`,
      ),
    getNextPageParam: (last) => last.next ?? undefined,
    retry: false,
  });
}

export const usePersonPayments = (userId: string, enabled = true) =>
  usePayments(['payments', 'user', userId], `${A}/users/${userId}/payments`, enabled);

export const useSubscriptionPayments = (id: string, enabled = true) =>
  usePayments(['payments', 'subscription', id], `${A}/subscriptions/${id}/payments`, enabled);

export const usePersonBilling = (userId: string, enabled: boolean) =>
  useQuery({
    queryKey: ['billing', 'user', userId],
    enabled,
    queryFn: () => api.get<AdminUserBilling>(`${A}/users/${userId}/billing`),
  });

export const useServerBilling = (guildId: string, enabled: boolean) =>
  useQuery({
    queryKey: ['billing', 'server', guildId],
    enabled,
    queryFn: () => api.get<AdminServerBilling>(`${A}/guilds/${guildId}/billing`),
  });

export const useGrants = (active: boolean) =>
  usePages<AdminGrant>(['grants', active], `${A}/grants`, {
    active: active ? '1' : undefined,
  });

// --- The games catalogue (admins only) ---

export const useGames = (q: string, filter?: GameFilter) =>
  usePages<AdminGameRow>(['games', 'list', q, filter ?? 'all'], `${A}/games`, {
    q,
    filter,
  });

export const useGameStats = () =>
  useQuery({
    queryKey: ['games', 'stats'],
    queryFn: () => api.get<AdminGameCounts>(`${A}/games/stats`),
  });

export const useGame = (id: string) =>
  useQuery({
    queryKey: ['game', id],
    queryFn: () => api.get<AdminGameDetail>(`${A}/games/${id}`),
  });

const TASKS_KEY = ['games', 'tasks'] as const;

/**
 * The catalogue's tasks, live: the state is asked once and, while the screen is open, each
 * change arrives through Server-Sent Events (the API pushes it; nothing is polled here).
 * When a task finishes, the list and the figures are asked for again.
 */
export function useGameTasks() {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: TASKS_KEY,
    queryFn: () => api.get<GameTasksState>(`${A}/games/tasks`),
  });

  // A subscription to something external (the connection), not derived state: it goes in an effect.
  useEffect(() => {
    const source = new EventSource(`${API_URL}${A}/games/tasks/events`, {
      withCredentials: true,
    });
    const onMessage = (event: MessageEvent<string>): void => {
      const next = JSON.parse(event.data) as GameTasksState;
      const previous = queryClient.getQueryData<GameTasksState>(TASKS_KEY);
      queryClient.setQueryData(TASKS_KEY, next);
      if (previous && previous.last?.id !== next.last?.id) {
        // One has finished: what the list and the figures show has changed.
        void queryClient.invalidateQueries({
          predicate: (q) =>
            (q.queryKey[0] === 'games' && q.queryKey[1] !== 'tasks') || q.queryKey[0] === 'game',
        });
      }
    };
    source.addEventListener('state', onMessage);
    return () => {
      source.removeEventListener('state', onMessage);
      source.close();
    };
  }, [queryClient]);

  return query;
}

export const routes = { A };
