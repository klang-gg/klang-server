/**
 * A bot's files in `/api/v10` (Klang 0.0.27, U7; docs/12, C.6): what the message routes, the
 * interaction callback and the application's webhook routes share on top of
 * attachment-uploads.ts. Who may upload where and how much (`botUploadPolicy`), Discord's
 * `attachments` array (`[{ id, filename?, description? }]`: a new file's name, and on an edit the
 * existing ones that stay), and a component that echoes one of Klang's own attachment URLs.
 */
import { invalidFormBody, type FieldIssue } from '@klang/bot-api';
import {
  ATTACHMENT_REFERENCE_PREFIX,
  getEntitlements,
  Permission,
  attachmentDescriptionSchema,
  fromAnyId,
  type Attachment,
} from '@klang/shared';
import { z } from 'zod';

import type { UploadPolicy, UploadedFile } from '../attachment-uploads.js';
import { sanitizeFilename, type NewAttachments } from '../attachments.js';
import { env } from '../env.js';
import { entitlementsInGuild } from '../limits.js';
import type { AttachmentChanges } from '../messages.js';
import { assertPermission, requireConversationAccess } from '../permissions.js';
import { accessAs, type BotActor } from '../services/actor.js';
import { assertCanWrite } from '../threads.js';

import { BotApiResponseError } from './plugin.js';

/**
 * What a bot may upload in a channel, for its own message: the **server's** plan (docs/06,
 * decided for 0.0.27: a bot has no plan of its own; in a DM or a group, the free limits), per file
 * and per message (the same number, like Discord's request size), counted in the bot's storage
 * with the free plan's total (docs/15). Asked when the first file arrives: writing there and
 * `ATTACH_FILES` (docs/04), before a byte is stored.
 */
export function botUploadPolicy(actor: BotActor, channelId: bigint): () => Promise<UploadPolicy> {
  return async () => {
    const access = accessAs(actor, await requireConversationAccess(channelId, actor.userId));
    assertPermission(assertCanWrite(access), Permission.ATTACH_FILES);
    const { maxUploadBytes } = await entitlementsInGuild(access.guildId, null);
    return {
      uploaderId: actor.userId,
      maxStorageBytes: getEntitlements().maxStorageBytes,
      maxFileBytes: maxUploadBytes,
      maxTotalBytes: maxUploadBytes,
    };
  };
}

/**
 * What a bot may upload in an answer to an interaction (the callback's message, a follow-up,
 * `@original`): the plan limits of the server where it was used (in a DM, the free ones). Seeing
 * the channel is the answer's own check (`answeringAccessAs`); as in Discord, an answer needs
 * neither `SEND_MESSAGES` nor `ATTACH_FILES`.
 */
export function answerUploadPolicy(record: {
  readonly applicationId: string;
  readonly guildId: string;
}): () => Promise<UploadPolicy> {
  return async () => {
    const { maxUploadBytes } = await entitlementsInGuild(BigInt(record.guildId), null);
    return {
      uploaderId: BigInt(record.applicationId),
      maxStorageBytes: getEntitlements().maxStorageBytes,
      maxFileBytes: maxUploadBytes,
      maxTotalBytes: maxUploadBytes,
    };
  };
}

/** One entry of Discord's `attachments`: a new file's placeholder (`n`) or an attachment's id. */
const attachmentRequestSchema = z.object({
  id: z.union([z.string().regex(/^\d{1,20}$/), z.int().min(0)]),
  filename: z.string().max(1024).nullish(),
  description: attachmentDescriptionSchema.nullish(),
});
const attachmentRequestsSchema = z.array(attachmentRequestSchema).max(10).nullish();

type AttachmentRequest = z.infer<typeof attachmentRequestSchema>;

/** The `attachments` of a body (before its schema drops them), or null if not sent. */
export function attachmentRequestsOf(body: unknown): AttachmentRequest[] | null {
  if (typeof body !== 'object' || body === null) return null;
  const parsed = attachmentRequestsSchema.safeParse(
    (body as Record<string, unknown>)['attachments'],
  );
  if (!parsed.success) {
    throw new BotApiResponseError(
      invalidFormBody(
        parsed.error.issues.map((issue) => ({ ...issue, path: ['attachments', ...issue.path] })),
      ),
    );
  }
  return parsed.data ?? null;
}

/**
 * The files with the names and the alt texts `attachments` gives them (`{ id: n, filename,
 * description }` for `files[n]`), as a message takes them. A blank description is none. An
 * existing attachment's description doesn't change on an edit (as with its name).
 */
export function namedUploads(
  uploads: NewAttachments | undefined,
  files: readonly UploadedFile[],
  requests: readonly AttachmentRequest[] | null,
): NewAttachments | undefined {
  if (uploads === undefined || requests === null) return uploads;
  const renamed = files.map((file) => {
    const request = requests.find((entry) => String(entry.id) === file.index);
    const filename = request?.filename;
    const description = request?.description?.trim() ?? '';
    return {
      ...file,
      ...(filename === undefined || filename === null || filename.trim() === ''
        ? {}
        : { filename: sanitizeFilename(filename) }),
      ...(description === '' ? {} : { description }),
    };
  });
  return { ...uploads, files: renamed };
}

/**
 * An edit's files (Discord's rule): without `attachments`, the message keeps all its own and
 * gets the new ones; with it, only the ones it lists stay (by id, either kind), plus the new.
 */
export function editChanges(
  requests: readonly AttachmentRequest[] | null,
  files: readonly UploadedFile[],
  add: NewAttachments | undefined,
): AttachmentChanges {
  if (requests === null) return { keep: null, add };
  const placeholders = new Set(files.map((file) => file.index));
  const keep = requests.flatMap((entry) => {
    const raw = String(entry.id);
    if (placeholders.has(raw)) return [];
    const id = fromAnyId(BigInt(raw));
    return id === null ? [] : [id];
  });
  return { keep, add };
}

// --- Klang's own attachment URLs in a component -----------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type AttachmentRef = Pick<Attachment, 'id' | 'filename' | 'url'>;

/** A media object (`media`, `file`) that points at Klang's attachments CDN. */
function isOwnMedia(item: unknown): item is Record<string, unknown> & { url: string } {
  const url = isPlainObject(item) ? item['url'] : undefined;
  return typeof url === 'string' && url.startsWith(`${env.R2_PUBLIC_BASE_URL}/`);
}

/** Calls `visit` on every media object of a raw component tree, with its path. */
function walkMedia(
  value: unknown,
  path: (string | number)[],
  visit: (key: string, item: Record<string, unknown>, path: (string | number)[]) => unknown,
): unknown {
  if (Array.isArray(value))
    return value.map((item, index) => walkMedia(item, [...path, index], visit));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] =
      (key === 'media' || key === 'file') && isPlainObject(item)
        ? visit(key, item, [...path, key])
        : walkMedia(item, [...path, key], visit);
  }
  return out;
}

/** Whether a raw component tree has any media on Klang's attachments CDN. */
function hasOwnMedia(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasOwnMedia);
  if (!isPlainObject(value)) return false;
  return Object.entries(value).some(([key, item]) =>
    (key === 'media' || key === 'file') && isOwnMedia(item) ? true : hasOwnMedia(item),
  );
}

/** The compatible or internal id of a media's `attachment_id`, as Klang hands it out. */
function attachmentIdOf(item: Record<string, unknown>): bigint | null {
  const raw = item['attachment_id'];
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const text = String(raw);
  return /^\d{1,20}$/.test(text) ? fromAnyId(BigInt(text)) : null;
}

/**
 * A bot that edits a message often sends back the components it read, where a file or an image of
 * the message is Klang's attachment URL (`https://cdn.klangcdn.com/adjuntos/…`), not an
 * `attachment://` name (before 0.0.27's U7 it was refused as an image Klang doesn't show). The
 * rule: such a URL is taken only for one of the files **the message keeps on this edit** (by URL
 * or by `attachment_id`), and becomes `attachment://<its name>`, which the component storage
 * resolves to that attachment. Anywhere else (a new message, another message's file) it's
 * Discord's `50035` saying to upload the file. Other URLs are left to the components' own rules.
 * `staying` is only asked for when there's such a URL.
 */
export async function withOwnAttachmentMedia(
  body: unknown,
  staying: () => Promise<readonly AttachmentRef[]> | readonly AttachmentRef[],
): Promise<unknown> {
  if (!isPlainObject(body) || !Array.isArray(body['components'])) return body;
  if (!hasOwnMedia(body['components'])) return body;
  const files = await staying();
  const issues: FieldIssue[] = [];
  const components = walkMedia(body['components'], ['components'], (_key, item, path) => {
    if (!isOwnMedia(item)) return item;
    const id = attachmentIdOf(item);
    const match = files.find(
      (file) => file.url === item.url || (id !== null && BigInt(file.id) === id),
    );
    if (match !== undefined) return { url: `${ATTACHMENT_REFERENCE_PREFIX}${match.filename}` };
    issues.push({
      path: [...path, 'url'],
      code: 'custom',
      message:
        'A Klang attachment URL only works for a file this message keeps; upload the file and use attachment://filename.',
    });
    return item;
  });
  if (issues.length > 0) throw new BotApiResponseError(invalidFormBody(issues));
  return { ...body, components };
}

/** Whether a message gets any file. */
export function hasFiles(uploads: NewAttachments | undefined): boolean {
  return (uploads?.files.length ?? 0) > 0;
}
