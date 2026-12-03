/**
 * Orphaned attachments (docs/01, Cloudflare R2): the URL was requested, maybe the file
 * was uploaded, and the message was never sent. Its row (null `message_id`) counts towards
 * the plan's storage and its object takes up the bucket; after a day, both are deleted.
 *
 * Attachments can't go through `pending/` like avatars: their final URL is known when
 * requesting the upload and the message is rendered with it instantly, and moving them on
 * send would cost a copy on the send-a-message path. Since each one has its row from the
 * start, the sweep goes through the database.
 *
 * Row first and object second: the `DELETE … WHERE message_id IS NULL` is atomic with the
 * `UPDATE` that hooks it on send, so either it's sent or it's deleted, never a message
 * with an attachment without a file. If deleting the object fails, it stays in the bucket
 * (and it's logged).
 */
import { and, inArray, isNull, lt, schema } from '@klang/db';
import { fromTimestamp, generate } from '@klang/shared';

import { retryAttachmentDisposals } from './attachment-disposal.js';
import { sweepAbandonedUploads } from './attachment-uploads.js';
import { db } from './db.js';
import { logger } from './logger.js';
import { deleteObjects } from './storage.js';
import { valkey } from './valkey.js';

/** What has gone a day without being sent isn't going to be sent. */
export const ORPHAN_LIFETIME_MS = 24 * 60 * 60 * 1000;
const BATCH = 500;
/** At most, this many batches per pass: whatever's left, in the next one. */
const BATCHES_PER_PASS = 20;
const EVERY_MS = 60 * 60 * 1000;
const LOCK = 'attachments:orphans:lock';

/** Deletes the orphans created before `before`. Returns how many. */
export async function cleanOrphanAttachments(before: Date): Promise<number> {
  const cutoff = fromTimestamp(before.getTime());
  let deleted = 0;
  for (let batch = 0; batch < BATCHES_PER_PASS; batch++) {
    const candidates = db
      .select({ id: schema.attachments.id })
      .from(schema.attachments)
      // Uses `attachments_message_id_idx` (nulls are in the index too).
      .where(and(isNull(schema.attachments.messageId), lt(schema.attachments.id, cutoff)))
      .limit(BATCH);
    const rows = await db
      .delete(schema.attachments)
      .where(and(inArray(schema.attachments.id, candidates), isNull(schema.attachments.messageId)))
      .returning({ r2Key: schema.attachments.r2Key });
    if (rows.length === 0) break;
    deleted += rows.length;
    try {
      await deleteObjects(rows.map((row) => row.r2Key));
    } catch (error) {
      logger.warn({ err: error, objects: rows.length }, 'orphan attachments: objects not deleted');
    }
    if (rows.length < BATCH) break;
  }
  return deleted;
}

/** Every hour, in a single API instance (the one that takes the lock). */
export function scheduleAttachmentCleanup(): () => void {
  const pass = async (): Promise<void> => {
    const taken = await valkey.set(LOCK, generate().toString(), 'PX', EVERY_MS - 60_000, 'NX');
    if (taken !== 'OK') return;
    const deleted = await cleanOrphanAttachments(new Date(Date.now() - ORPHAN_LIFETIME_MS));
    if (deleted > 0) logger.info({ deleted }, 'orphan attachments deleted');
    // And the files of deleted messages that storage refused the first time.
    const retried = await retryAttachmentDisposals();
    if (retried > 0) logger.info({ retried }, 'attachment objects retried');
    // And what a bot's or a webhook's upload left in storage when its process stopped before
    // writing the message (attachment-uploads.ts, 0.0.27).
    const abandoned = await sweepAbandonedUploads();
    if (abandoned > 0) logger.info({ abandoned }, 'abandoned uploads deleted');
  };
  const run = (): void => {
    pass().catch((error: unknown) => {
      logger.error({ err: error }, 'failed to delete the orphan attachments');
    });
  };
  const timer = setInterval(run, EVERY_MS);
  timer.unref();
  run();
  return () => {
    clearInterval(timer);
  };
}
