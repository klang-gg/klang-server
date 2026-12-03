/**
 * The files of a modal's file upload (Klang 0.0.28, U7; docs/12, 12.4, "Los modales nuevos";
 * docs/09). The person uploads them the normal way, before sending the modal: `POST
 * /api/v1/channels/:id/attachments` (`ATTACH_FILES`, the plan's size and storage) and straight to
 * storage with the signed URL; the row is born orphaned, like any attachment not sent yet. Sending
 * the modal names them by id (`values`), and here they're checked against what's stored:
 *
 * - each one is a row of `attachments` **uploaded by that person** and not in any message (a
 *   forged id, someone else's file or one already sent is `unknown_file`), and the same one isn't
 *   named twice;
 * - its name fits the field's `fileTypes`, by its extension, as Discord filters it (`file_type`);
 * - its size fits that person's upload limit **where the modal is** (`entitlementsInGuild`, the
 *   best of the server's plan and theirs, as a message there; `file_too_large`): the URL was asked
 *   for in a channel the row doesn't remember;
 * - it was really uploaded, and **its bytes are the type it's served as** (the magic bytes, never
 *   the extension): one served inline (an image, a video, an audio, a PDF) whose first bytes say something
 *   else is `file_type`. What's served as a download goes as it is.
 *
 * Nothing changes in the rows: a modal's files stay orphaned, so they keep counting in the
 * person's storage and the hourly sweep deletes them a day after they were uploaded (docs/02,
 * `attachments`), sent or not, like Discord's ephemeral attachments. The bot keeps what it wants
 * by downloading it or sending it in a message of its own.
 *
 * Off the hot paths: one query by primary key (at most 50 rows) and, in parallel, the first bytes
 * of each file from storage, only when a modal has files.
 */
import { toApiAttachment } from '@klang/bot-api';
import { and, inArray, isNull, schema } from '@klang/db';
import {
  ErrorCode,
  getEntitlements,
  fileMatchesTypes,
  type Attachment,
  type FileUploadComponent,
  type ModalFieldProblem,
} from '@klang/shared';
import type { APIAttachment } from 'discord-api-types/v10';

import { PREVIEWABLE, sniffContentType } from './attachments.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import { entitlementsInGuild } from './limits.js';
import { publicUrlFor, readStoredPrefix } from './storage.js';

/** Enough of a file's start for `sniffContentType` (a WebM says so in its first 64 bytes). */
const HEAD_BYTES = 64;

function fieldProblem(code: ModalFieldProblem['code'], customId: string): ApiError {
  return new ApiError(ErrorCode.INVALID_MODAL_FIELDS, 400, { problem: { code, customId } });
}

/** The first bytes of a stored file, or `null` if it isn't there (never uploaded). */
async function headOf(key: string): Promise<Uint8Array | null> {
  try {
    const head = await readStoredPrefix(key, HEAD_BYTES);
    return head.length === 0 ? null : head;
  } catch {
    return null;
  }
}

/**
 * The modal's files, checked, in Discord's shape for `resolved.attachments` (`ephemeral`, as
 * Discord marks a modal's files). Throws `400 INVALID_MODAL_FIELDS` with the field and the problem
 * (the modal stays open, as with any field), or `403 MISSING_PERMISSIONS` without `ATTACH_FILES`
 * where the modal is.
 */
export async function checkModalFiles(input: {
  readonly files: ReadonlyMap<
    string,
    { readonly upload: FileUploadComponent; readonly ids: readonly string[] }
  >;
  readonly userId: bigint;
  readonly guildId: bigint;
  readonly canAttach: boolean;
}): Promise<APIAttachment[]> {
  if (input.files.size === 0) return [];
  if (!input.canAttach) throw new ApiError(ErrorCode.MISSING_PERMISSIONS, 403);

  // Each file once in the whole modal.
  const owner = new Map<string, string>();
  for (const [customId, { ids }] of input.files) {
    for (const id of ids) {
      if (owner.has(id)) throw fieldProblem('duplicate_value', customId);
      owner.set(id, customId);
    }
  }
  const ids = [...owner.keys()].map(BigInt);
  const rows = await db
    .select({
      id: schema.attachments.id,
      uploaderId: schema.attachments.uploaderId,
      filename: schema.attachments.filename,
      contentType: schema.attachments.contentType,
      sizeBytes: schema.attachments.sizeBytes,
      width: schema.attachments.width,
      height: schema.attachments.height,
      durationMs: schema.attachments.durationMs,
      r2Key: schema.attachments.r2Key,
      placeholder: schema.attachments.placeholder,
    })
    .from(schema.attachments)
    // By the primary key; only the ones not in a message.
    .where(and(inArray(schema.attachments.id, ids), isNull(schema.attachments.messageId)))
    .limit(ids.length);
  const byId = new Map(rows.map((row) => [row.id.toString(), row]));

  let largest = 0;
  for (const [customId, { upload, ids: fieldIds }] of input.files) {
    for (const id of fieldIds) {
      const row = byId.get(id);
      if (row?.uploaderId !== input.userId) {
        throw fieldProblem('unknown_file', customId);
      }
      if (!fileMatchesTypes(row.filename, upload.fileTypes))
        throw fieldProblem('file_type', customId);
      largest = Math.max(largest, row.sizeBytes);
    }
  }
  // What fits the free limit fits anywhere (in a self install, everyone's): the plans are only
  // asked for above it.
  if (largest > getEntitlements().maxUploadBytes) {
    const { maxUploadBytes } = await entitlementsInGuild(input.guildId, input.userId);
    for (const [customId, { ids: fieldIds }] of input.files) {
      if (fieldIds.some((id) => (byId.get(id)?.sizeBytes ?? 0) > maxUploadBytes)) {
        throw fieldProblem('file_too_large', customId);
      }
    }
  }

  const heads = await Promise.all(
    [...owner.keys()].map(async (id) => [id, await headOf(byId.get(id)?.r2Key ?? '')] as const),
  );
  for (const [id, head] of heads) {
    const customId = owner.get(id) ?? '';
    if (head === null) throw fieldProblem('unknown_file', customId);
    const row = byId.get(id);
    if (
      row !== undefined &&
      PREVIEWABLE.has(row.contentType) &&
      sniffContentType(head) !== row.contentType
    ) {
      throw fieldProblem('file_type', customId);
    }
  }

  return [...owner.keys()].flatMap((id) => {
    const row = byId.get(id);
    if (row === undefined) return [];
    const attachment: Attachment = {
      id,
      filename: row.filename,
      contentType: row.contentType,
      sizeBytes: row.sizeBytes,
      width: row.width,
      height: row.height,
      durationMs: row.durationMs,
      url: publicUrlFor(row.r2Key),
      placeholder: row.placeholder,
    };
    return [{ ...toApiAttachment(attachment), ephemeral: true }];
  });
}
