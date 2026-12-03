/**
 * A server's audit log, live for bots (Klang 0.0.28, U6; docs/03, the bot gateway): Discord's
 * `GUILD_AUDIT_LOG_ENTRY_CREATE`. Each row written (servers.ts, `audit`) goes, as
 * `AUDIT_LOG_ENTRY_CREATE`, to the `user:{botId}` channel of each bot installed in the server that
 * can read the log (`VIEW_AUDIT_LOG`); the bot gateway turns it into Discord's entry and sends it
 * with `GUILD_MODERATION`, as Discord.
 *
 * Only the actions Discord has a number for (`AUDIT_ACTION_EVENTS`): the others (tickets, role
 * panels, a blocked message…) ask nothing. In the background, after the row is written: whoever
 * did the action doesn't wait for it, and a failure is logged and lost (the bot reads the log
 * with `GET /guilds/{id}/audit-logs`).
 */
import { AUDIT_ACTION_EVENTS } from '@klang/bot-api';
import { GatewayEvent, type AuditLogEntryPayload } from '@klang/protocol';
import { Permission } from '@klang/shared';

import { botsWithGuildPermission } from './bot-audience.js';
import { publishToUser } from './gateway.js';
import { logger } from './logger.js';

/** Whether bots hear about this action at all. */
export function isAnnouncedToBots(action: string): boolean {
  return Object.hasOwn(AUDIT_ACTION_EVENTS, action);
}

/** Sends a row just written to the bots that read the server's log. */
export async function announceAuditEntry(entry: AuditLogEntryPayload): Promise<void> {
  if (!isAnnouncedToBots(entry.action)) return;
  const bots = await botsWithGuildPermission(BigInt(entry.guildId), Permission.VIEW_AUDIT_LOG);
  for (const botId of bots) {
    await publishToUser(botId, GatewayEvent.AUDIT_LOG_ENTRY_CREATE, entry);
  }
}

/** The same, in the background: the action's answer doesn't wait. */
export function announceAuditEntryInBackground(entry: AuditLogEntryPayload): void {
  if (!isAnnouncedToBots(entry.action)) return;
  void announceAuditEntry(entry).catch((error: unknown) => {
    logger.warn({ err: error, guildId: entry.guildId }, 'audit log entry not announced to bots');
  });
}
