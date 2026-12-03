/**
 * Reading a server's audit log, with an explicit actor (docs/12, 12.2; docs/02, domain services):
 * `VIEW_AUDIT_LOG`, for a person in the app's settings and for a bot through `/api/v10`
 * (0.0.26, U19), with the same check and the same query.
 */
import type { schema } from '@klang/db';
import { Permission } from '@klang/shared';

import { requireGuildPermission } from '../permissions.js';
import { listAuditLogs, type AuditAction } from '../servers.js';

import type { Actor } from './actor.js';

/** A page of the audit log, newest first (servers.ts, `listAuditLogs`). */
export interface AuditLogPage {
  readonly before?: bigint | undefined;
  readonly after?: bigint | undefined;
  readonly limit?: number | undefined;
  /** Only what this person or bot did. */
  readonly actorId?: bigint | undefined;
  /** Only these actions (a bot reads only those with a pair in Discord). */
  readonly actions?: readonly AuditAction[] | undefined;
  /** Of the overwrites, only those set or only those removed (Discord's 14 and 15). */
  readonly overwrite?: 'set' | 'removed' | undefined;
}

export async function listAuditLogsAs(
  actor: Actor,
  guildId: bigint,
  page: AuditLogPage,
): Promise<(typeof schema.auditLogs.$inferSelect)[]> {
  await requireGuildPermission(guildId, actor.userId, Permission.VIEW_AUDIT_LOG);
  return listAuditLogs(guildId, page);
}
