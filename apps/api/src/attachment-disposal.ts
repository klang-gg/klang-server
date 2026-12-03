/**
 * The files of what's deleted (docs/09, deleted files; docs/02, attachments).
 *
 * Deleting a message (by its author, by a moderator or by the staff) used to leave a
 * tombstone and nothing else: its attachments kept their row, counted towards the
 * uploader's storage and stayed served at their public URL forever. Now:
 *
 *  1. Their rows go **in the same transaction** as the tombstone (`detachMessageAttachments`):
 *     the storage they took is freed at once and nothing can read them anymore.
 *  2. Their objects go **after**, out of the request (`disposeInBackground`): deleting a
 *     message doesn't wait for storage. Then the CDN's copy is purged, if
 *     there's a token for it (cdn.ts).
 *  3. What storage refuses to delete is kept in Valkey and retried by the hourly sweep of
 *     orphans (`retryAttachmentDisposals`). If Valkey loses it, the object is left in the
 *     bucket without a row: nobody reaches it through the API, and it's logged.
 *
 * Deleting a channel or a whole server (a ticket, for instance) does the same with every
 * message it had, in batches, in the background (`disposeChannelAttachments`), keeping what
 * an open report points at like a single deletion does.
 */
import { and, asc, eq, gt, inArray, schema } from '@klang/db';

import { purgeFromCdn } from './cdn.js';
import { db } from './db.js';
import { preserveReportedEvidence } from './evidence.js';
import { logger } from './logger.js';
import { deleteObject, publicUrlFor } from './storage.js';
import { valkey } from './valkey.js';

const RETRY_SET = 'attachments:dispose:retry';
const RETRY_BATCH = 500;
const MESSAGES_BATCH = 500;
const AT_ONCE = 16;

/**
 * What a disposal comes from: it goes to the logs and to the evidence hook. Several messages at
 * once (the staff removing a batch, a whole channel) say which keys are whose, so the reported
 * ones are kept whichever message of the batch they are (docs/09, the 0.0.22 review: before,
 * only the first message of a batch was looked at).
 */
export type DisposalContext =
  | { readonly messageId: bigint }
  | { readonly messages: ReadonlyMap<bigint, readonly string[]> }
  | { readonly retry: true };

type Deleter = Pick<typeof db, 'delete'>;

/**
 * Takes a message's attachments out of the database and returns their keys, to delete
 * them from storage once the transaction is committed. At most ten rows (a message carries
 * up to ten), by `attachments_message_id_idx`.
 */
export async function detachMessageAttachments(tx: Deleter, messageId: bigint): Promise<string[]> {
  const rows = await tx
    .delete(schema.attachments)
    .where(eq(schema.attachments.messageId, messageId))
    .returning({ r2Key: schema.attachments.r2Key });
  return rows.map((row) => row.r2Key);
}

/**
 * The hook for keeping evidence (docs/18, the staff panel; docs/09, deleted files): before
 * deleting a message's files, what an open report points at is copied into the private
 * evidence bucket (`R2_EVIDENCE_BUCKET`, evidence.ts), so the staff still sees the file of a
 * message deleted after it was reported. Without the bucket, nothing is copied and it's
 * logged: removing it from the public CDN weighs more than keeping it there (some of what's
 * reported is exactly what must not stay public). A retry carries no message: there the
 * report's snapshot keeps the attachment's name and type, not its file.
 */
async function preserveEvidence(keys: readonly string[], context: DisposalContext): Promise<void> {
  if ('retry' in context) return;
  const byMessage = 'messages' in context ? context.messages : new Map([[context.messageId, keys]]);
  await preserveReportedEvidence(byMessage).catch((error: unknown) => {
    logger.error({ err: error }, 'failed to look for an open report before deleting files');
  });
}

/** The keys of each message, for the context of a batch (see `DisposalContext`). */
export function keysByMessage(
  entries: readonly { readonly messageId: bigint; readonly keys: readonly string[] }[],
): { readonly keys: string[]; readonly context: DisposalContext } {
  const messages = new Map<bigint, readonly string[]>();
  for (const entry of entries) if (entry.keys.length > 0) messages.set(entry.messageId, entry.keys);
  return { keys: [...messages.values()].flat(), context: { messages } };
}

/** Deletes the objects, then purges them from the CDN; what fails is left for the retry. */
export async function disposeAttachmentObjects(
  keys: readonly string[],
  context: DisposalContext,
): Promise<void> {
  if (keys.length === 0) return;
  await preserveEvidence(keys, context);
  const failed: string[] = [];
  for (let i = 0; i < keys.length; i += AT_ONCE) {
    await Promise.all(
      keys.slice(i, i + AT_ONCE).map((key) =>
        deleteObject(key).catch(() => {
          failed.push(key);
        }),
      ),
    );
  }
  if (failed.length > 0) {
    logger.warn({ objects: failed.length }, 'attachment objects not deleted: retried later');
    await valkey.sadd(RETRY_SET, ...failed).catch((error: unknown) => {
      logger.error({ err: error, objects: failed.length }, 'attachment objects left in storage');
    });
  }
  const deleted = keys.filter((key) => !failed.includes(key));
  await purgeFromCdn(deleted.map((key) => publicUrlFor(key)));
}

/** The same, without making the caller wait: what's left to do after the response. */
export function disposeInBackground(keys: readonly string[], context: DisposalContext): void {
  if (keys.length === 0) return;
  disposeAttachmentObjects(keys, context).catch((error: unknown) => {
    logger.error({ err: error, objects: keys.length }, 'failed to dispose of attachment objects');
  });
}

/**
 * Every attachment of these channels' messages, in batches by the `(channel_id, id)`
 * index of `messages`: rows first, objects after. For a deleted channel or server, whose
 * messages are left without a channel (servers.ts, `deleteGuild`).
 */
export async function disposeChannelAttachments(channelIds: readonly bigint[]): Promise<number> {
  let disposed = 0;
  for (const channelId of channelIds) {
    let after = 0n;
    for (;;) {
      const messages = await db
        .select({ id: schema.messages.id })
        .from(schema.messages)
        .where(and(eq(schema.messages.channelId, channelId), gt(schema.messages.id, after)))
        .orderBy(asc(schema.messages.id))
        .limit(MESSAGES_BATCH);
      const last = messages.at(-1);
      if (last === undefined) break;
      after = last.id;
      const rows = await db
        .delete(schema.attachments)
        .where(
          inArray(
            schema.attachments.messageId,
            messages.map((message) => message.id),
          ),
        )
        .returning({ r2Key: schema.attachments.r2Key, messageId: schema.attachments.messageId });
      disposed += rows.length;
      // By message: the hook keeps what an open report points at (a channel deleted right
      // after someone reported a file in it).
      const byMessage = new Map<bigint, string[]>();
      for (const row of rows) {
        if (row.messageId === null) continue;
        byMessage.set(row.messageId, [...(byMessage.get(row.messageId) ?? []), row.r2Key]);
      }
      await disposeAttachmentObjects(
        rows.map((row) => row.r2Key),
        { messages: byMessage },
      );
      if (messages.length < MESSAGES_BATCH) break;
    }
  }
  return disposed;
}

/** `disposeChannelAttachments` out of the request, for a channel or server just deleted. */
export function disposeChannelAttachmentsInBackground(channelIds: readonly bigint[]): void {
  if (channelIds.length === 0) return;
  disposeChannelAttachments(channelIds).catch((error: unknown) => {
    logger.error(
      { err: error, channels: channelIds.length },
      'failed to dispose of the attachments of deleted channels',
    );
  });
}

/** What storage refused before, one more time (from the hourly sweep). Returns how many went. */
export async function retryAttachmentDisposals(): Promise<number> {
  const keys = await valkey.spop(RETRY_SET, RETRY_BATCH);
  if (keys.length === 0) return 0;
  await disposeAttachmentObjects(keys, { retry: true });
  return keys.length;
}
