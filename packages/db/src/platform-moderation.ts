/**
 * Platform moderation reads (phase 6) that don't belong to a single app.
 */
import { timestampOf, type MessageComponent, type RichEmbed } from '@klang/shared';
import { and, asc, desc, eq, gt, inArray, lte } from 'drizzle-orm';

import type { Database } from './client.js';

import { schema } from './index.js';

export interface SnapshotSourceMessage {
  readonly id: bigint;
  readonly authorId: bigint | null;
  readonly authorName: string | null;
  readonly content: string;
  readonly deletedAt: Date | null;
  readonly createdAt: Date;
  readonly attachments: { filename: string; r2Key: string; contentType: string }[];
  /** An incoming webhook's message (0.0.23): which one and the name it was published with. */
  readonly webhook: { readonly id: bigint; readonly name: string } | null;
  readonly richEmbeds: readonly RichEmbed[] | null;
  /** A bot's components (0.0.27): a v2 message's whole text is in them. */
  readonly components: readonly MessageComponent[] | null;
}

/**
 * A message and a few before and after it in its channel, in order: what's copied when it's
 * reported, so the staff sees it with its context even if it's deleted later.
 */
export async function listMessagesForSnapshot(
  db: Database,
  channelId: bigint,
  messageId: bigint,
  perSide: number,
): Promise<SnapshotSourceMessage[]> {
  // First the ids, then the rows. Asking for the whole rows with so small a limit, Postgres
  // walks the primary key backwards discarding other channels' messages: in a channel with
  // few messages that's the whole partition (hundreds of ms, seconds under load). The ids
  // alone come from the (channel_id, id) index.
  const [before, after] = await Promise.all([
    db
      .select({ id: schema.messages.id })
      .from(schema.messages)
      .where(and(eq(schema.messages.channelId, channelId), lte(schema.messages.id, messageId)))
      .orderBy(desc(schema.messages.id))
      .limit(perSide + 1),
    db
      .select({ id: schema.messages.id })
      .from(schema.messages)
      .where(and(eq(schema.messages.channelId, channelId), gt(schema.messages.id, messageId)))
      .orderBy(asc(schema.messages.id))
      .limit(perSide),
  ]);
  const ids = [...before, ...after].map((row) => row.id);
  if (ids.length === 0) return [];
  const rows = await db
    .select()
    .from(schema.messages)
    .where(inArray(schema.messages.id, ids))
    .orderBy(asc(schema.messages.id))
    .limit(ids.length);

  const authors = [...new Set(rows.flatMap((f) => (f.authorId === null ? [] : [f.authorId])))];
  const [users, attachments] = await Promise.all([
    authors.length === 0
      ? []
      : db
          .select({ id: schema.users.id, displayName: schema.users.displayName })
          .from(schema.users)
          .where(inArray(schema.users.id, authors))
          .limit(authors.length),
    db
      .select()
      .from(schema.attachments)
      .where(
        inArray(
          schema.attachments.messageId,
          rows.map((f) => f.id),
        ),
      )
      .orderBy(asc(schema.attachments.id))
      .limit(rows.length * 10),
  ]);
  const names = new Map(users.map((u) => [u.id, u.displayName]));

  return rows.map((f) => ({
    id: f.id,
    authorId: f.authorId,
    authorName: f.authorId === null ? null : (names.get(f.authorId) ?? null),
    content: f.content,
    deletedAt: f.deletedAt,
    // The id is a snowflake: it carries when it was created.
    createdAt: new Date(timestampOf(f.id)),
    attachments: attachments
      .filter((a) => a.messageId === f.id)
      .map((a) => ({ filename: a.filename, r2Key: a.r2Key, contentType: a.contentType })),
    webhook: f.webhookId === null ? null : { id: f.webhookId, name: f.webhookAuthor?.name ?? '' },
    richEmbeds: f.deletedAt === null ? f.richEmbeds : null,
    components: f.deletedAt === null ? f.components : null,
  }));
}
