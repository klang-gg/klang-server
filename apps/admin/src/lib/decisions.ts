/**
 * What the 0.0.22 panel asks the API for (docs/09, the panel in 0.0.22): decisions and their
 * notice preview, internal notes, an account's relationships, the audit log with filters,
 * deleting all of an account's messages and the global banner. The routes and their bodies are
 * the ones in docs/09; the query keys follow lib/queries.ts.
 */
import type {
  AdminLogRow,
  AdminMessagesSummary,
  AdminPage,
  AdminRelationship,
  AdminStaffNote,
  DecisionNoticeContent,
  DecisionType,
  FeatureLimitKind,
  PlatformBanner,
  ReasonCode,
  RelationshipListType,
  RemovablePiece,
} from '@klang/shared';
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import { api } from './api.js';
import { routes } from './queries.js';

const A = routes.A;

/** The body of `POST /sanctions` and `POST /sanctions/preview` (`createDecisionSchema`). */
export interface DecisionInput {
  readonly type: DecisionType;
  readonly userId?: string;
  readonly guildId?: string;
  /** 0.0.25: a bot's application, in the preview (suspending it has its own route). */
  readonly applicationId?: string;
  readonly reportId?: string;
  readonly reasonCode: ReasonCode;
  readonly automatedDetection: boolean;
  /** The note for the person; never in the restricted ones. */
  readonly statement: string;
  readonly internalNote: string;
  readonly durationHours?: number;
  readonly limits?: readonly FeatureLimitKind[];
  /** The messages it's based on (or, removing content, the ones removed): 50 at most. */
  readonly messageIds?: readonly string[];
  readonly evidenceConfirmed?: boolean;
  readonly authorityNotice?: 'sent' | 'not_required';
  readonly authorityReference?: string;
  /** Removing something of a profile or a server: which, for the preview (docs/09). */
  readonly piece?: RemovablePiece;
}

/** The notice composed without writing anything: in the person's language and the staff's. */
export interface NoticePreview {
  readonly recipient: DecisionNoticeContent;
  readonly staff: DecisionNoticeContent;
}

/** Until the typing stops: the preview isn't composed on every key. */
function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => {
      setSettled(value);
    }, ms);
    return () => {
      clearTimeout(timer);
    };
  }, [value, ms]);
  return settled;
}

/**
 * The live preview of the notice (`POST /sanctions/preview`, which composes and writes
 * nothing). The previous one stays while the next arrives, so it doesn't blink.
 */
export function useNoticePreview(input: DecisionInput | null) {
  const settled = useDebounced(input, 300);
  return useQuery({
    queryKey: ['notice-preview', settled],
    enabled: settled !== null,
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    // Removing messages is previewed through the same route, with `type: content_removal`
    // and the messages: the API composes every notice with the same templates.
    queryFn: () => api.post<NoticePreview>(`${A}/sanctions/preview`, settled),
  });
}

export const useStaffNotes = (targetType: 'report' | 'decision', targetId: string) =>
  useQuery({
    queryKey: ['notes', targetType, targetId],
    queryFn: () =>
      api.get<{ items: AdminStaffNote[] }>(
        `${A}/notes?targetType=${targetType}&targetId=${targetId}`,
      ),
  });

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
  enabled = true,
) {
  return useInfiniteQuery({
    queryKey: key,
    enabled,
    // Each page read stays in the audit log (`relationships_view`): coming back to the tab
    // isn't reading again.
    refetchOnWindowFocus: false,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => api.get<AdminPage<T>>(withCursor(path, extra, pageParam)),
    getNextPageParam: (last) => last.next ?? undefined,
  });
}

/** Only with an open report about the account or an own investigation on it (403 if not). */
export const useRelationships = (userId: string, type: RelationshipListType, enabled: boolean) =>
  usePages<AdminRelationship>(
    ['relationships', userId, type],
    `${A}/users/${userId}/relationships`,
    { type },
    enabled,
  );

/** The audit log's filters (docs/02, the staff audit log): each one by its index. */
export interface AuditFilters {
  readonly staffId?: string;
  readonly targetType?: string;
  readonly targetId?: string;
  readonly action?: string;
  readonly q?: string;
}

export const useFilteredAuditLog = (filters: AuditFilters) =>
  usePages<AdminLogRow>(['audit-log', filters], `${A}/audit-logs`, { ...filters });

/** A person's or a server's tab: the rows whose target they are. */
export const useTargetAuditLog = (kind: 'user' | 'guild', id: string, enabled: boolean) =>
  usePages<AdminLogRow>(
    ['audit-log', kind, id],
    `${A}/${kind === 'user' ? 'users' : 'guilds'}/${id}/audit-log`,
    {},
    enabled,
  );

/** "N messages in M channels", before deleting them all (admins). */
export const useMessagesSummary = (userId: string, enabled: boolean) =>
  useQuery({
    queryKey: ['messages-summary', userId],
    enabled,
    staleTime: 0,
    queryFn: () => api.get<AdminMessagesSummary>(`${A}/users/${userId}/messages/summary`),
  });

/** The global banners: live, scheduled and the last ones (admins). */
export interface AdminBanner extends PlatformBanner {
  readonly createdBy: { readonly displayName: string } | null;
  readonly createdAt: string;
  readonly cancelledAt: string | null;
}

export const useBanners = () => usePages<AdminBanner>(['banners'], `${A}/banners`, {});
