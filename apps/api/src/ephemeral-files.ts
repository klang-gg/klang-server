/**
 * Files in a bot's ephemeral answers (Klang 0.0.28, U8; docs/12, 12.4 and "Los ficheros").
 *
 * An ephemeral message isn't stored in `messages`: it lives in Valkey for what's left of its
 * interaction's 15 minutes and only its person gets it. Its files can't have `attachments` rows
 * either (a row is a message's file, counts in the uploader's storage and is exported and
 * deleted with it). So, without a new table:
 *
 * - **Stored like any bot file**, as they arrive (attachment-uploads.ts), with the same limits:
 *   the server's plan per file and per message, 10 files, the type by its bytes. The key carries
 *   16 random bytes (`attachmentKey`), and only the person and the bot get the URL, in the
 *   ephemeral message (on the attachments' own domain, as every file).
 * - **No row**: they don't count in the bot's storage (they're gone within the hour).
 * - **With a date to go**: each key, in the sorted set `attachments:ephemeral` with the moment it
 *   must be deleted as its score: the end of the interaction's 15 minutes plus a grace
 *   (`GRACE_MS`), because the person's tab keeps showing an ephemeral message until it reloads.
 *   A sweep every minute deletes what's due (`sweepExpiredEphemeralFiles`), in one API instance.
 * - **Gone at once** when the bot deletes the message or an edit drops the file.
 *
 * A key enters the set before the request answers `2xx` (while it's still in
 * `attachments:uploading`), so a process that stops in between leaves it to one sweep or the
 * other, never to none.
 */
import type { Attachment } from '@klang/shared';
import { generate } from '@klang/shared';

import type { NewAttachment } from './attachments.js';
import { logger } from './logger.js';
import { deleteObject, publicUrlFor } from './storage.js';
import { valkey } from './valkey.js';

/** The keys of the ephemeral messages' files, scored by when each one must be deleted. */
export const EPHEMERAL_FILES_SET = 'attachments:ephemeral';

/**
 * How long a file outlives its interaction's 15 minutes: the person's tab shows the message
 * until it reloads, and a picture or a download there should still open for a while. At most an
 * hour from the command, then.
 */
export const GRACE_MS = 45 * 60 * 1000;

const SWEEP_EVERY_MS = 60_000;
const SWEEP_BATCH = 500;
const LOCK = 'attachments:ephemeral:lock';

/** A file of an ephemeral message, as the message carries it (no row: its id is the upload's). */
export function ephemeralAttachment(file: NewAttachment): Attachment {
  return {
    id: file.id.toString(),
    filename: file.filename,
    contentType: file.contentType,
    sizeBytes: file.sizeBytes,
    width: file.width,
    height: file.height,
    durationMs: null,
    url: publicUrlFor(file.r2Key),
    placeholder: null,
  };
}

/** Notes the keys of an ephemeral message's files, to be deleted at `untilMs`. */
export async function keepEphemeralFiles(keys: readonly string[], untilMs: number): Promise<void> {
  if (keys.length === 0) return;
  await valkey.zadd(EPHEMERAL_FILES_SET, ...keys.flatMap((key) => [untilMs, key]));
}

/**
 * Deletes an ephemeral message's files now (the bot deleted it, or an edit dropped them). What
 * storage refuses stays in the set, and the sweep tries again when it's due.
 */
export async function dropEphemeralFiles(keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return;
  const gone: string[] = [];
  await Promise.all(
    keys.map((key) =>
      deleteObject(key).then(
        () => {
          gone.push(key);
        },
        (error: unknown) => {
          logger.warn({ err: error }, 'ephemeral files: an object was not deleted');
        },
      ),
    ),
  );
  if (gone.length > 0) await valkey.zrem(EPHEMERAL_FILES_SET, ...gone);
}

/** Deletes the files whose time has come. Returns how many. */
export async function sweepExpiredEphemeralFiles(now = Date.now()): Promise<number> {
  let deleted = 0;
  for (;;) {
    const keys = await valkey.zrangebyscore(EPHEMERAL_FILES_SET, 0, now, 'LIMIT', 0, SWEEP_BATCH);
    if (keys.length === 0) return deleted;
    const before = await valkey.zcard(EPHEMERAL_FILES_SET);
    await dropEphemeralFiles(keys);
    deleted += keys.length;
    // Storage refused them all: they stay for the next pass instead of looping here.
    if ((await valkey.zcard(EPHEMERAL_FILES_SET)) === before) return deleted;
    if (keys.length < SWEEP_BATCH) return deleted;
  }
}

/** Every minute, in a single API instance (the one that takes the lock). */
export function scheduleEphemeralFileSweep(): () => void {
  const pass = async (): Promise<void> => {
    const taken = await valkey.set(LOCK, generate().toString(), 'PX', SWEEP_EVERY_MS - 5_000, 'NX');
    if (taken !== 'OK') return;
    const deleted = await sweepExpiredEphemeralFiles();
    if (deleted > 0) logger.info({ deleted }, 'ephemeral files deleted');
  };
  const timer = setInterval(() => {
    pass().catch((error: unknown) => {
      logger.error({ err: error }, 'failed to delete the ephemeral files');
    });
  }, SWEEP_EVERY_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
  };
}
