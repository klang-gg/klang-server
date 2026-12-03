/**
 * How the panel's routes serialize what they share (`/api/admin/v1`): decisions, reports and
 * pages. The fields are the `Admin*` types of @klang/shared.
 */
import { and, asc, eq, isNotNull, or, schema } from '@klang/db';
import {
  decisionFactsSchema,
  decisionNoticeContentSchema,
  MAX_SERVERS_PER_USER,
  preventsAccess,
  type AdminGuildProfile,
  type AdminPage,
  type AdminPerson,
  type AdminReportRow,
  type AdminSanction,
  type DecisionFacts,
  type DecisionNoticeContent,
  type ReasonCode,
} from '@klang/shared';

import { db } from './db.js';
import { appealedOf } from './decisions.js';
import { adminUsers } from './staff.js';

export const PAGE_SIZE = 50;

/**
 * Someone's profile in each server where they have something of their own (Klang 0.0.28, P3):
 * what the staff can remove. By `guild_members_user_id_idx`, as many as servers they can be in.
 */
export async function adminGuildProfilesOf(userId: bigint): Promise<AdminGuildProfile[]> {
  const rows = await db
    .select({
      guildId: schema.guilds.id,
      guildName: schema.guilds.name,
      avatarUrl: schema.guildMembers.avatarUrl,
      bannerUrl: schema.guildMembers.bannerUrl,
      bio: schema.guildMembers.bio,
    })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(
      and(
        eq(schema.guildMembers.userId, userId),
        eq(schema.guilds.type, 'server'),
        or(
          isNotNull(schema.guildMembers.avatarUrl),
          isNotNull(schema.guildMembers.bannerUrl),
          isNotNull(schema.guildMembers.bio),
        ),
      ),
    )
    .orderBy(asc(schema.guilds.id))
    .limit(MAX_SERVERS_PER_USER);
  return rows.map((row) => ({
    guildId: row.guildId.toString(),
    guildName: row.guildName ?? '',
    avatarUrl: row.avatarUrl,
    bannerUrl: row.bannerUrl,
    bio: row.bio,
  }));
}

type SanctionRow = typeof schema.platformSanctions.$inferSelect;
type ReportRow = typeof schema.reports.$inferSelect;

/** Whether a decision still holds now: what bars or limits, a server's suspension, a warning. */
export function decisionInForce(row: SanctionRow, now = new Date()): boolean {
  if (row.revokedAt !== null) return false;
  if (preventsAccess(row, now)) return true;
  if (row.type === 'guild_suspension' || row.type === 'warning') return true;
  // An application's suspension (0.0.25) holds until it's lifted.
  if (row.type === 'application_suspension') return true;
  return row.type === 'feature_limit' && row.expiresAt !== null && row.expiresAt > now;
}

export function toAdminSanction(
  row: SanctionRow,
  who: Map<string, AdminPerson>,
  appealed: ReadonlySet<bigint> = new Set(),
): AdminSanction {
  const facts = row.facts === null ? null : decisionFactsSchema.safeParse(row.facts);
  const notice = row.notice === null ? null : decisionNoticeContentSchema.safeParse(row.notice);
  return {
    id: row.id.toString(),
    type: row.type,
    reason: row.reason,
    userId: row.userId?.toString() ?? null,
    guildId: row.guildId?.toString() ?? null,
    createdBy: who.get(row.createdBy.toString()) ?? null,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    acknowledgedAt: row.acknowledgedAt?.toISOString() ?? null,
    inForce: decisionInForce(row),
    reasonCode: (row.reasonCode as ReasonCode | null) ?? null,
    treatment: row.treatment,
    source: row.source,
    automatedDetection: row.automatedDetection,
    limits: row.limits,
    // The stored shapes, read back (the cast: `exactOptionalPropertyTypes`).
    facts: facts?.success === true ? (facts.data as DecisionFacts) : null,
    notice: notice?.success === true ? (notice.data as DecisionNoticeContent) : null,
    appealed: appealed.has(row.id),
    noticeRecipientId: row.noticeRecipientId?.toString() ?? null,
    noticeSentAt: row.noticeSentAt?.toISOString() ?? null,
    evidencePreserved: row.evidencePreserved,
    authorityNotice: row.authorityNotice,
    authorityReference: row.authorityReference,
    reportId: row.reportId?.toString() ?? null,
    revokedBy: row.revokedBy === null ? null : (who.get(row.revokedBy.toString()) ?? null),
  };
}

export async function adminSanctions(rows: readonly SanctionRow[]): Promise<AdminSanction[]> {
  const [who, appealed] = await Promise.all([
    adminUsers(rows.flatMap((f) => [f.createdBy, f.revokedBy])),
    appealedOf(rows.map((f) => f.id)),
  ]);
  return rows.map((f) => toAdminSanction(f, who, appealed));
}

export async function adminReports(rows: readonly ReportRow[]): Promise<AdminReportRow[]> {
  const who = await adminUsers(rows.flatMap((f) => [f.reporterId, f.targetUserId, f.assignedTo]));
  return rows.map((f) => ({
    id: f.id.toString(),
    targetType: f.targetType,
    reason: f.reason,
    status: f.status,
    priority: f.priority,
    comment: f.comment,
    createdAt: f.createdAt.toISOString(),
    reporter: who.get(f.reporterId.toString()) ?? null,
    target: f.targetUserId === null ? null : (who.get(f.targetUserId.toString()) ?? null),
    guildId: f.guildId?.toString() ?? null,
    channelId: f.channelId?.toString() ?? null,
    messageId: f.messageId?.toString() ?? null,
    assignedTo: f.assignedTo === null ? null : (who.get(f.assignedTo.toString()) ?? null),
  }));
}

export function page<T extends { id: string }>(items: T[]): AdminPage<T> {
  return { items, next: items.length === PAGE_SIZE ? (items.at(-1)?.id ?? null) : null };
}
