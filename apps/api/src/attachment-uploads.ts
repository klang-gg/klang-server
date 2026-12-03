/**
 * A bot's or a webhook's files (Klang 0.0.27, U7; docs/12, C.6; docs/07, the 0.0.27, point 3).
 *
 * The bot libraries only know Discord's way: one `multipart/form-data` request with the message
 * in `payload_json` and the files in `files[n]`. So, **apart from the rule that files go straight
 * to storage with a signed URL** (approved for 0.0.27), here the API receives
 * them and passes them on to storage as they arrive, never whole in memory:
 *
 * - **Streaming** (multipart.ts, storage.ts `ObjectUpload`): a chunk isn't read until the last
 *   one went on, and at most a part (5 MiB) waits per file.
 * - **The limits** (docs/06: the server's plan; in a DM, the free ones): per file and per message
 *   (the same number, like Discord's request size), and 10 files. A file over the limit is cut
 *   there: its upload is aborted and the files already stored are deleted, so nothing is left.
 * - **The type by its bytes** (`storedFileHeaders`): what isn't an image, a video, an audio or a
 *   PDF by its magic bytes is stored as a download, whatever its name says.
 * - **A cap of uploads at once**, per process and per uploader (docs/07, the risks): past it, a
 *   `429` with `Retry-After`, before reading the body.
 * - **No orphans**: the attachment rows are written with the message, in its transaction
 *   (`insertNewAttachments`); if the message doesn't go out, the objects are deleted. Each key is
 *   noted in Valkey while it's on its way (`attachments:uploading`), so a process that dies in
 *   between leaves nothing for long: the hourly sweep deletes what has no row.
 */
import type { IncomingMessage } from 'node:http';

import { inArray, schema } from '@klang/db';
import { ErrorCode, generate } from '@klang/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  attachmentKey,
  sanitizeFilename,
  storageFull,
  storedFileHeaders,
  tooLarge,
  usedBy,
  type NewAttachment,
  type NewAttachments,
} from './attachments.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import { logger } from './logger.js';
import { MultipartError, boundaryOf, readMultipart } from './multipart.js';
import { ObjectUpload, deleteObject, publicUrlFor } from './storage.js';
import { valkey } from './valkey.js';
import { webhookBodyFromForm } from './webhook-form.js';

/** Discord's: up to 10 files a message. */
export const MAX_FILES_PER_MESSAGE = 10;

/** Requests with files being read at once, in this process (docs/07, the risks). */
export const MAX_UPLOADS_PER_PROCESS = 8;
/** And per uploader (a bot, a webhook): one can't take every slot. */
export const MAX_UPLOADS_PER_UPLOADER = 2;

/** A body that stops arriving for this long is cut (a slow client doesn't keep a slot). */
const IDLE_MS = 30_000;

/** The keys on their way to storage, with when they started (the sweep's input). */
const UPLOADING_SET = 'attachments:uploading';
/** What has been on its way this long without a row was left by a process that died. */
const ABANDONED_AFTER_MS = 60 * 60 * 1000;

/**
 * A `multipart/form-data` body, not read yet: the routes that take files read it as it arrives
 * (`receiveBody`); any other route sees an object that isn't its JSON and answers `400`.
 */
export class MultipartBody {
  constructor(
    readonly stream: IncomingMessage,
    readonly contentType: string,
  ) {}
}

/**
 * The parser of a plugin whose routes take files: the body stays a stream. And what becomes of
 * the files a request stored, decided by its answer, so no route can forget it: with a `2xx` they
 * belong to the message it wrote; with anything else (the message didn't go out: AutoMod, a
 * permission, a limit, a bug) they're deleted before the answer goes.
 *
 * An answer that goes before the form was read whole (a file over the limit, too many, no
 * permission, too many uploads at once, an unknown interaction…) closes the connection after it.
 * Otherwise the rest of the body (up to the client's whole file) would have to be read and thrown
 * away before the next request on that connection, and a client that stops sending when it gets
 * the answer (undici does) would leave the connection waiting for bytes that never come.
 */
export function acceptMultipartBodies(instance: FastifyInstance): void {
  instance.addContentTypeParser('multipart/form-data', (request, payload, done) => {
    done(null, new MultipartBody(payload, request.headers['content-type'] ?? ''));
  });
  instance.addHook('onSend', async (request, reply, payload) => {
    const body = request.body;
    if (body instanceof MultipartBody && !body.stream.complete) reply.header('connection', 'close');
    const pending = pendingFiles.get(request);
    if (pending !== undefined) {
      pendingFiles.delete(request);
      if (reply.statusCode < 300) await forgetUploading(pending);
      else await deleteStored(pending);
    }
    return payload;
  });
}

/** The keys a request stored, until its answer says whether a message took them. */
const pendingFiles = new WeakMap<FastifyRequest, string[]>();

/** The uploads at once are over the cap: `429` with `Retry-After`, as any limit. */
export class UploadsBusyError extends ApiError {
  readonly retryAfterSeconds = 1;
  constructor() {
    super(ErrorCode.RATE_LIMITED, 429, { retryAfterSeconds: 1 });
    this.name = 'UploadsBusyError';
  }
}

let uploadsNow = 0;
const uploadsBy = new Map<string, number>();

function takeSlot(uploader: string): () => void {
  const mine = uploadsBy.get(uploader) ?? 0;
  if (uploadsNow >= MAX_UPLOADS_PER_PROCESS || mine >= MAX_UPLOADS_PER_UPLOADER) {
    throw new UploadsBusyError();
  }
  uploadsNow++;
  uploadsBy.set(uploader, mine + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    uploadsNow--;
    const left = (uploadsBy.get(uploader) ?? 1) - 1;
    if (left <= 0) uploadsBy.delete(uploader);
    else uploadsBy.set(uploader, left);
  };
}

/** For the tests: how many uploads this process is reading. */
export function uploadsInProgress(): number {
  return uploadsNow;
}

/** What a route allows to upload, asked when the first file arrives (permission and plan). */
export interface UploadPolicy {
  /** Whose storage the files count in (docs/15): the bot, or the webhook's creator. */
  readonly uploaderId: bigint;
  readonly maxStorageBytes: number;
  /** The plan's per-file limit (docs/06). */
  readonly maxFileBytes: number;
  /** The most a message's files may add up to. */
  readonly maxTotalBytes: number;
}

/** A file of the request, stored, with what the route needs to refer to it. */
export interface UploadedFile extends NewAttachment {
  /** The `n` of `files[n]` (Discord's placeholder id in `attachments`), or null for another name. */
  readonly index: string | null;
  readonly url: string;
}

/**
 * A request's body: its JSON (or a form's `payload_json`) and its files, already stored. The
 * files are the message's if the route answers `2xx`, and deleted otherwise (`acceptMultipartBodies`).
 */
export interface ReceivedBody {
  readonly body: unknown;
  readonly files: readonly UploadedFile[];
  /** The files as a message takes them, or undefined without files. */
  readonly uploads: NewAttachments | undefined;
  /**
   * Deletes the files now, for a route that answers `2xx` without writing a message (a repeated
   * `nonce` that gives back the one already sent).
   */
  discard(): Promise<void>;
}

export interface ReceiveOptions {
  /** Who uploads, for the cap per uploader (`bot:<id>`, `webhook:<id>`). */
  readonly uploader: string;
  /** Checked when the first file arrives: throws if this route can't take files here. */
  readonly policy: () => Promise<UploadPolicy>;
  /** The route's reply (`Retry-After` when it's busy). */
  readonly reply: FastifyReply;
}

/** A `400` about one field of the form, in the shape both APIs read (`50035` for a bot). */
function invalidForm(path: string, message: string): ApiError {
  return new ApiError(ErrorCode.INVALID_BODY, 400, [{ path, message }]);
}

/** The `n` of a `files[n]` field. */
function indexOf(field: string): string | null {
  return /^files\[(\d{1,20})\]$/.exec(field)?.[1] ?? null;
}

/** A source that throws if nothing arrives for `IDLE_MS`. */
async function* withIdleTimeout(stream: IncomingMessage): AsyncGenerator<Buffer> {
  let timer: NodeJS.Timeout | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stream.destroy(new MultipartError('The form stopped arriving.'));
    }, IDLE_MS);
    timer.unref();
  };
  arm();
  try {
    for await (const chunk of stream) {
      arm();
      yield chunk as Buffer;
    }
  } finally {
    clearTimeout(timer);
  }
}

async function noteUploading(keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return;
  const now = Date.now();
  await valkey.zadd(UPLOADING_SET, ...keys.flatMap((key) => [now, key]));
}

async function forgetUploading(keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return;
  await valkey.zrem(UPLOADING_SET, ...keys).catch((error: unknown) => {
    logger.warn({ err: error, objects: keys.length }, 'uploads: could not forget the keys');
  });
}

/** Deletes stored objects that ended up in no message; what fails is left to the sweep. */
async function deleteStored(keys: readonly string[]): Promise<void> {
  const failed: string[] = [];
  await Promise.all(
    keys.map((key) =>
      deleteObject(key).catch(() => {
        failed.push(key);
      }),
    ),
  );
  // The ones that went are forgotten; the sweep retries the rest (they keep their entry).
  await forgetUploading(keys.filter((key) => !failed.includes(key)));
  if (failed.length > 0)
    logger.warn({ objects: failed.length }, 'uploads: objects left for the sweep');
}

/**
 * Reads a request's body: JSON as it came, or a form whose files go to storage as they arrive,
 * with the limits of `options.policy`. What becomes of the files is the answer's: kept with a
 * `2xx`, deleted otherwise (`acceptMultipartBodies`, which the route's plugin must have).
 */
export async function receiveBody(
  request: FastifyRequest,
  options: ReceiveOptions,
): Promise<ReceivedBody> {
  const raw = request.body;
  if (!(raw instanceof MultipartBody)) {
    return { body: raw, files: [], uploads: undefined, discard: () => Promise.resolve() };
  }

  const boundary = boundaryOf(raw.contentType);
  if (boundary === null) {
    throw invalidForm('form', 'A multipart body needs its boundary.');
  }
  let release: () => void;
  try {
    release = takeSlot(options.uploader);
  } catch (error) {
    if (error instanceof UploadsBusyError) options.reply.header('retry-after', '1');
    throw error;
  }

  const fields = new Map<string, string>();
  const files: UploadedFile[] = [];
  const keys: string[] = [];
  let current: ObjectUpload | null = null;
  let policy: UploadPolicy | null = null;
  /** What's left of the uploader's storage (docs/15), read once with the policy. */
  let storageLeft = 0;
  let total = 0;
  let count = 0;

  try {
    await readMultipart(withIdleTimeout(raw.stream), boundary, {
      field: (name, value) => {
        fields.set(name, value);
      },
      file: async (info) => {
        count++;
        if (count > MAX_FILES_PER_MESSAGE) {
          throw invalidForm(
            'attachments',
            `Up to ${String(MAX_FILES_PER_MESSAGE)} files per message.`,
          );
        }
        if (policy === null) {
          policy = await options.policy();
          // The storage, before a byte goes: a full one is cut here, not after the upload. The
          // message's transaction checks it again, with the uploader's row locked.
          storageLeft = policy.maxStorageBytes - (await usedBy(policy.uploaderId));
          if (storageLeft <= 0) storageFull(policy.maxStorageBytes);
        }
        const limits = policy;
        const id = generate();
        const key = attachmentKey(limits.uploaderId, id);
        const filename = sanitizeFilename(info.filename);
        let stored: ReturnType<typeof storedFileHeaders> | null = null;
        const upload = new ObjectUpload(key, (head) => {
          stored = storedFileHeaders(head, filename);
          return stored;
        });
        // Noted before the first byte goes: a process that dies now leaves a trace.
        await noteUploading([key]);
        keys.push(key);
        current = upload;
        return {
          write: async (chunk) => {
            total += chunk.length;
            // Cut right there: nothing past the limit is read or stored.
            if (upload.size + chunk.length > limits.maxFileBytes) tooLarge(limits.maxFileBytes);
            if (total > limits.maxTotalBytes) tooLarge(limits.maxTotalBytes);
            if (total > storageLeft) storageFull(limits.maxStorageBytes);
            await upload.write(chunk);
          },
          end: async () => {
            await upload.end();
            current = null;
            const headers = stored ?? storedFileHeaders(new Uint8Array(), filename);
            files.push({
              id,
              index: indexOf(info.name),
              filename,
              contentType: headers.contentType,
              sizeBytes: upload.size,
              width: headers.width,
              height: headers.height,
              r2Key: key,
              url: publicUrlFor(key),
            });
          },
        };
      },
    });
  } catch (error) {
    const unfinished = current as ObjectUpload | null;
    await unfinished?.abort().catch((abortError: unknown) => {
      logger.warn({ err: abortError }, 'uploads: could not abort an upload');
    });
    // The ones that may be in storage (finished, or cut while finishing); an aborted multipart
    // upload or a small file that never went needs nothing, and is just forgotten.
    await deleteStored(keys);
    release();
    if (error instanceof MultipartError) throw invalidForm('form', error.message);
    throw error;
  }
  release();

  const body = webhookBodyFromForm({ fields, files: files.length });
  if (body === null) {
    await deleteStored(keys);
    throw invalidForm('payload_json', 'Not valid JSON.');
  }
  const settled = policy as UploadPolicy | null;
  if (keys.length > 0) pendingFiles.set(request, keys);
  return {
    body,
    files,
    uploads:
      files.length === 0 || settled === null
        ? undefined
        : { uploaderId: settled.uploaderId, maxStorageBytes: settled.maxStorageBytes, files },
    discard: async () => {
      pendingFiles.delete(request);
      await deleteStored(keys);
    },
  };
}

/** A small form read whole: its text fields and its one file, in memory (a sticker's, 0.0.28). */
export interface SmallForm {
  readonly fields: ReadonlyMap<string, string>;
  readonly file: {
    readonly field: string;
    readonly filename: string;
    readonly bytes: Buffer;
  } | null;
}

/**
 * Reads a `multipart/form-data` body that carries at most one small file, whole and in memory: a
 * sticker's form (0.0.28, U6), whose image is 512 KB at most. Past `maxFileBytes` it's cut right
 * there (`413`), and a second file is a `400`. Under the same cap of reads at once as the
 * messages' files. Not a form: a `400` saying so.
 */
export async function receiveSmallForm(
  request: FastifyRequest,
  options: {
    readonly uploader: string;
    readonly reply: FastifyReply;
    readonly maxFileBytes: number;
    readonly tooLarge: () => never;
  },
): Promise<SmallForm> {
  const raw = request.body;
  if (!(raw instanceof MultipartBody)) {
    throw invalidForm('file', 'This route takes a multipart/form-data form with the file.');
  }
  const boundary = boundaryOf(raw.contentType);
  if (boundary === null) throw invalidForm('form', 'A multipart body needs its boundary.');
  let release: () => void;
  try {
    release = takeSlot(options.uploader);
  } catch (error) {
    if (error instanceof UploadsBusyError) options.reply.header('retry-after', '1');
    throw error;
  }
  const fields = new Map<string, string>();
  let file: { field: string; filename: string; bytes: Buffer } | null = null;
  try {
    await readMultipart(withIdleTimeout(raw.stream), boundary, {
      field: (name, value) => {
        fields.set(name, value);
      },
      file: (info) => {
        if (file !== null) return Promise.reject(invalidForm('file', 'Only one file.'));
        const chunks: Buffer[] = [];
        let size = 0;
        return Promise.resolve({
          write: (chunk) => {
            size += chunk.length;
            if (size > options.maxFileBytes) options.tooLarge();
            chunks.push(chunk);
            return Promise.resolve();
          },
          end: () => {
            file = { field: info.name, filename: info.filename, bytes: Buffer.concat(chunks) };
            return Promise.resolve();
          },
        });
      },
    });
  } catch (error) {
    if (error instanceof MultipartError) throw invalidForm('form', error.message);
    throw error;
  } finally {
    release();
  }
  return { fields, file };
}

/**
 * The hourly sweep's part (orphan-attachments.ts): the keys noted on their way more than an hour
 * ago whose row doesn't exist were left by a process that stopped between storing a file and
 * writing its message. Their objects are deleted. Returns how many.
 */
export async function sweepAbandonedUploads(now = Date.now()): Promise<number> {
  const keys = await valkey.zrangebyscore(
    UPLOADING_SET,
    0,
    now - ABANDONED_AFTER_MS,
    'LIMIT',
    0,
    500,
  );
  if (keys.length === 0) return 0;
  // The id is in the key (`adjuntos/<uploader>/<id>-<secret>`): one lookup by primary key.
  const ids = keys.flatMap((key) => {
    const match = /\/(\d{1,20})-[\w-]+$/.exec(key);
    return match?.[1] === undefined ? [] : [BigInt(match[1])];
  });
  const rows =
    ids.length === 0
      ? []
      : await db
          .select({ r2Key: schema.attachments.r2Key })
          .from(schema.attachments)
          .where(inArray(schema.attachments.id, ids))
          .limit(ids.length);
  const kept = new Set(rows.map((row) => row.r2Key));
  const abandoned = keys.filter((key) => !kept.has(key));
  await Promise.all(abandoned.map((key) => deleteObject(key).catch(() => undefined)));
  await valkey.zrem(UPLOADING_SET, ...keys);
  return abandoned.length;
}
