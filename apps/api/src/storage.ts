/**
 * Object storage: Cloudflare R2 in production, MinIO in development. Both speak the S3
 * API, so the code is the same and only the endpoint changes.
 *
 * The client uploads **directly** to storage with a presigned URL: files never go through
 * the API (docs/01-arquitectura.md).
 */
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

import { env } from './env.js';

const client = new S3Client({
  // R2 has no regions: its signature expects `auto`.
  region: 'auto',
  endpoint: env.R2_ENDPOINT,
  // MinIO serves at `host/bucket/key`, not at `bucket.host/key`. R2 accepts both.
  forcePathStyle: true,
  credentials: {
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  },
});

/**
 * The client that writes bytes itself (a bot's files, `ObjectUpload`), the only place the API
 * uploads instead of signing a URL. Checksums only when the operation requires one: the SDK's
 * default adds a CRC32 to every part, and the parts of a multipart upload then need the same
 * algorithm declared when it's created, which R2 and MinIO haven't always agreed on. The
 * signature already covers the bytes in transit (TLS) and storage computes its own ETag.
 */
const uploadClient = new S3Client({
  region: 'auto',
  endpoint: env.R2_ENDPOINT,
  forcePathStyle: true,
  credentials: {
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
  },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});

/** Enough margin to upload from a slow connection, short so they don't pile up. */
const UPLOAD_URL_TTL_SECONDS = 300;

/**
 * An attachment's URL, much shorter: unlike the avatar or an emoji, an attachment has no
 * confirm step that copies it out of `pending/` with its ETag (the message points at the key
 * the URL writes to), so while the URL lives the uploader can upload other bytes over a file
 * already sent and seen. The web uploads the moment it gets the URL, and storage checks the
 * expiry when the upload starts, not when it ends, so a minute is plenty even for a big file
 * on a slow line, and it adds nothing to sending (docs/09, the second 0.0.22 review).
 */
export const ATTACHMENT_UPLOAD_URL_TTL_SECONDS = 60;

export function publicUrlFor(key: string): string {
  return `${env.R2_PUBLIC_BASE_URL}/${key}`;
}

/**
 * The reverse of `publicUrlFor` for an identity image (avatar, banner, icon): its key, if
 * the URL is ours, is under that prefix and has the shape the server gives
 * (`<snowflake>.<ext>`). Otherwise, null: something whose owner isn't known is never
 * deleted.
 */
export function imageKeyOf(url: string, prefix: string): string | null {
  const base = `${env.R2_PUBLIC_BASE_URL}/`;
  if (!url.startsWith(base)) return null;
  const key = url.slice(base.length);
  if (!key.startsWith(prefix)) return null;
  // With the `a_` of an animated one (`withAnimatedMark`): without it, an animated avatar the
  // staff removed (or a per-server one replaced) stayed in storage (0.0.28).
  return /^(?:a_)?\d+\.(?:png|jpg|webp|gif)$/.test(key.slice(prefix.length)) ? key : null;
}

export interface UploadUrlOptions {
  /** It's signed with the rest: the uploader can't change it. */
  readonly contentDisposition?: string | undefined;
  /**
   * The exact size, signed: storage rejects an upload of another size. Without this, the
   * plan's limit would be checked against what the client says it's going to upload.
   */
  readonly contentLength?: number | undefined;
  /** How long the URL lives, if not the default five minutes. */
  readonly expiresInSeconds?: number | undefined;
}

export function createUploadUrl(
  key: string,
  contentType: string,
  options: UploadUrlOptions = {},
): Promise<string> {
  return getSignedUrl(
    client,
    new PutObjectCommand({
      Bucket: env.R2_BUCKET,
      Key: key,
      ContentType: contentType,
      ...(options.contentDisposition === undefined
        ? {}
        : { ContentDisposition: options.contentDisposition }),
      ...(options.contentLength === undefined ? {} : { ContentLength: options.contentLength }),
    }),
    {
      expiresIn: options.expiresInSeconds ?? UPLOAD_URL_TTL_SECONDS,
      // `signableHeaders` isn't optional: without it the presigner leaves `content-type`
      // out of the signature and the uploader can declare whatever they want. Since
      // attachments are served from their own domain, an object stored as text/html would
      // be stored XSS there. Signed, the header has to match exactly the one the server
      // decided.
      signableHeaders: new Set([
        'content-type',
        ...(options.contentDisposition === undefined ? [] : ['content-disposition']),
        ...(options.contentLength === undefined ? [] : ['content-length']),
      ]),
    },
  );
}

export interface StoredObjectHead {
  readonly size: number;
  /** The version's ETag, quotes included, as storage gives it: what `ifMatch` expects. */
  readonly etag: string;
}

export async function headObject(key: string): Promise<StoredObjectHead | null> {
  try {
    const head = await client.send(new HeadObjectCommand({ Bucket: env.R2_BUCKET, Key: key }));
    return { size: head.ContentLength ?? 0, etag: head.ETag ?? '' };
  } catch {
    return null;
  }
}

/** Two ETags of the same version, whatever quotes or weak mark each one carries. */
export function sameEtag(a: string, b: string): boolean {
  const bare = (etag: string) => etag.replace(/^W\//, '').replace(/^"|"$/g, '');
  return bare(a) !== '' && bare(a) === bare(b);
}

/**
 * Thrown when the object isn't the version it was asked for anymore (`ifMatch`): someone
 * uploaded it again in between (docs/09, uploads).
 */
export class ObjectChangedError extends Error {
  constructor(key: string) {
    super(`The object ${key} changed`);
    this.name = 'ObjectChangedError';
  }
}

function isPreconditionFailed(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { name, $metadata } = error as { name?: unknown; $metadata?: { httpStatusCode?: unknown } };
  return name === 'PreconditionFailed' || $metadata?.httpStatusCode === 412;
}

/** An object read whole, as it streams from storage. */
export interface StoredObjectStream {
  readonly body: ReadableStream<Uint8Array>;
  readonly size: number;
  readonly etag: string | null;
}

/**
 * An object as it streams from storage, or null if there's no such key: what a self-hosted
 * install's bot CDN serves (0.0.30, docs/14; self-media.ts), as the Worker reads its R2 binding.
 */
export async function readObject(key: string): Promise<StoredObjectStream | null> {
  try {
    const object = await client.send(new GetObjectCommand({ Bucket: env.R2_BUCKET, Key: key }));
    if (!object.Body) return null;
    return {
      body: object.Body.transformToWebStream() as ReadableStream<Uint8Array>,
      size: object.ContentLength ?? Number.NaN,
      etag: object.ETag ?? null,
    };
  } catch (error) {
    const { name, $metadata } = (error ?? {}) as {
      name?: unknown;
      $metadata?: { httpStatusCode?: unknown };
    };
    if (name === 'NoSuchKey' || $metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}

/**
 * An object's first `n` bytes, without downloading it whole. With `ifMatch`, only of
 * that version: if it was uploaded again since, `ObjectChangedError`.
 */
export async function readStoredPrefix(
  key: string,
  n: number,
  ifMatch?: string,
): Promise<Uint8Array> {
  try {
    const object = await client.send(
      new GetObjectCommand({
        Bucket: env.R2_BUCKET,
        Key: key,
        Range: `bytes=0-${String(n - 1)}`,
        ...(ifMatch === undefined ? {} : { IfMatch: ifMatch }),
      }),
    );
    return (await object.Body?.transformToByteArray()) ?? new Uint8Array();
  } catch (error) {
    if (ifMatch !== undefined && isPreconditionFailed(error)) throw new ObjectChangedError(key);
    throw error;
  }
}

/**
 * What's uploaded and not yet confirmed (avatars, icons and banners) lives under this
 * prefix, and the bucket has a lifecycle rule that deletes what's been here for more than
 * a day (docs/10, step 5; in development, `minio-init` sets it). On confirming it's copied
 * to its place and deleted from here: what's never confirmed disappears by itself.
 */
export const PENDING_PREFIX = 'pending/';

/** What follows `pending/<folder>` in a key, or null if the key isn't in that pending folder. */
export function pendingRest(key: string, folder: string): string | null {
  const start = PENDING_PREFIX + folder;
  return key.startsWith(start) ? key.slice(start.length) : null;
}

/**
 * Copies within the bucket, without passing the bytes through the API. Keeps the
 * `content-type`. With `ifMatch` (`CopySourceIfMatch`, which R2 and MinIO honor), only
 * that version of the source: if it was uploaded again since it was checked,
 * `ObjectChangedError` and nothing is copied.
 */
export async function copyObject(source: string, target: string, ifMatch?: string): Promise<void> {
  try {
    await client.send(
      new CopyObjectCommand({
        Bucket: env.R2_BUCKET,
        // The keys are ours (digits, letters and `/`): no need to escape them.
        CopySource: `${env.R2_BUCKET}/${source}`,
        Key: target,
        ...(ifMatch === undefined ? {} : { CopySourceIfMatch: ifMatch }),
      }),
    );
  } catch (error) {
    if (ifMatch !== undefined && isPreconditionFailed(error)) throw new ObjectChangedError(source);
    throw error;
  }
}

/**
 * Writes a small object from the API itself: the image a bot sends inside its JSON (an emoji
 * as a data URI, as Discord takes it; 0.0.27, U12), which has no presigned URL to go up by. A
 * few hundred KB at most, already in memory: never a stream. It goes to `pending/` and is then
 * checked and promoted like any upload (pending-image.ts).
 */
export async function putObject(key: string, body: Uint8Array, contentType: string): Promise<void> {
  await client.send(
    new PutObjectCommand({
      Bucket: env.R2_BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType,
      ContentLength: body.length,
    }),
  );
}

export async function deleteObject(key: string): Promise<void> {
  await client.send(new DeleteObjectCommand({ Bucket: env.R2_BUCKET, Key: key }));
}

/** The keys under a prefix, up to `cap` (when deleting an account: its avatars). */
export async function listKeys(prefix: string, cap = 1000): Promise<string[]> {
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const page = await client.send(
      new ListObjectsV2Command({
        Bucket: env.R2_BUCKET,
        Prefix: prefix,
        MaxKeys: Math.min(1000, cap - keys.length),
        ...(token === undefined ? {} : { ContinuationToken: token }),
      }),
    );
    for (const object of page.Contents ?? []) if (object.Key) keys.push(object.Key);
    token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
  } while (token !== undefined && keys.length < cap);
  return keys;
}

/**
 * Deletes many keys, a few at a time. One per request and not with `DeleteObjects`, which
 * requires a checksum R2 and the SDK haven't always agreed on; for what's deleted in bulk
 * (a whole account) not going one by one is enough.
 */
export async function deleteObjects(keys: readonly string[]): Promise<void> {
  const AT_ONCE = 16;
  for (let i = 0; i < keys.length; i += AT_ONCE) {
    await Promise.all(keys.slice(i, i + AT_ONCE).map((key) => deleteObject(key)));
  }
}

// --- Writing from the API: a bot's files (Klang 0.0.27, U7) ---

/**
 * The size of each part of a multipart upload: S3's minimum for every part but the last, and R2
 * asks every part but the last to be the same size. It's also the most an upload holds in memory:
 * the request isn't read any further while a part goes to storage (backpressure).
 */
export const UPLOAD_PART_BYTES = 5 * 1024 * 1024;

/** The headers an object is stored with, decided by the server from its first bytes. */
export interface ObjectHeaders {
  readonly contentType: string;
  readonly contentDisposition?: string | undefined;
}

/**
 * An object written as it arrives, never whole in memory (docs/07, the 0.0.27, point 3; docs/09,
 * a bot's files): at most a part (`UPLOAD_PART_BYTES`). One smaller than a part goes in a single
 * `PutObject` when it ends; a larger one, as a multipart upload, a part each time one fills up.
 * `headersFor` decides the headers with the first bytes (up to a part), right before the first
 * request to storage. `abort` leaves nothing behind: a multipart upload is aborted (storage drops
 * its parts), and a small one never reached storage.
 */
export class ObjectUpload {
  #chunks: Buffer[] = [];
  #buffered = 0;
  #size = 0;
  #uploadId: string | null = null;
  readonly #parts: { ETag: string; PartNumber: number }[] = [];
  #headers: ObjectHeaders | null = null;
  #settled = false;

  constructor(
    readonly key: string,
    private readonly headersFor: (head: Buffer) => ObjectHeaders,
  ) {}

  /** The bytes written so far. */
  get size(): number {
    return this.#size;
  }

  /** Whether anything may be in storage under this key (to delete it if the message fails). */
  get stored(): boolean {
    return this.#settled;
  }

  async write(chunk: Buffer): Promise<void> {
    if (chunk.length === 0) return;
    this.#chunks.push(chunk);
    this.#buffered += chunk.length;
    this.#size += chunk.length;
    while (this.#buffered >= UPLOAD_PART_BYTES) await this.#sendPart(UPLOAD_PART_BYTES);
  }

  /** The first `n` buffered bytes, out of the buffer (the rest copied, so the part can go). */
  #take(n: number): Buffer {
    const all =
      this.#chunks.length === 1
        ? (this.#chunks[0] ?? Buffer.alloc(0))
        : Buffer.concat(this.#chunks);
    const taken = all.subarray(0, n);
    const rest = all.subarray(n);
    this.#chunks = rest.length === 0 ? [] : [Buffer.from(rest)];
    this.#buffered = rest.length;
    return taken;
  }

  #decide(head: Buffer): ObjectHeaders {
    this.#headers ??= this.headersFor(head);
    return this.#headers;
  }

  async #sendPart(n: number): Promise<void> {
    const part = this.#take(n);
    const headers = this.#decide(part);
    if (this.#uploadId === null) {
      const created = await uploadClient.send(
        new CreateMultipartUploadCommand({
          Bucket: env.R2_BUCKET,
          Key: this.key,
          ContentType: headers.contentType,
          ...(headers.contentDisposition === undefined
            ? {}
            : { ContentDisposition: headers.contentDisposition }),
        }),
      );
      if (created.UploadId === undefined) throw new Error('Storage gave no upload id.');
      this.#uploadId = created.UploadId;
    }
    const PartNumber = this.#parts.length + 1;
    const sent = await uploadClient.send(
      new UploadPartCommand({
        Bucket: env.R2_BUCKET,
        Key: this.key,
        UploadId: this.#uploadId,
        PartNumber,
        Body: part,
        ContentLength: part.length,
      }),
    );
    this.#parts.push({ ETag: sent.ETag ?? '', PartNumber });
  }

  /** The last bytes, and the object is there. */
  async end(): Promise<void> {
    if (this.#uploadId === null) {
      const body = this.#take(this.#buffered);
      const headers = this.#decide(body);
      this.#settled = true;
      await uploadClient.send(
        new PutObjectCommand({
          Bucket: env.R2_BUCKET,
          Key: this.key,
          Body: body,
          ContentLength: body.length,
          ContentType: headers.contentType,
          ...(headers.contentDisposition === undefined
            ? {}
            : { ContentDisposition: headers.contentDisposition }),
        }),
      );
      return;
    }
    if (this.#buffered > 0) await this.#sendPart(this.#buffered);
    this.#settled = true;
    await uploadClient.send(
      new CompleteMultipartUploadCommand({
        Bucket: env.R2_BUCKET,
        Key: this.key,
        UploadId: this.#uploadId,
        MultipartUpload: { Parts: this.#parts },
      }),
    );
  }

  /**
   * Gives up: what's buffered is dropped and a multipart upload is aborted. After `end` started,
   * the object may be there: the caller deletes it (`stored`).
   */
  async abort(): Promise<void> {
    this.#chunks = [];
    this.#buffered = 0;
    if (this.#uploadId === null || this.#settled) return;
    const uploadId = this.#uploadId;
    this.#uploadId = null;
    await uploadClient.send(
      new AbortMultipartUploadCommand({ Bucket: env.R2_BUCKET, Key: this.key, UploadId: uploadId }),
    );
  }
}
