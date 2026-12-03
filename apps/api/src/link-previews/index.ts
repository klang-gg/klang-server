/**
 * Link previews of a message (docs/02, `messages.embeds`; docs/09).
 *
 * They're computed **after** creating or editing the message and without making it wait:
 * the route publishes its `MESSAGE_CREATE` (or `MESSAGE_UPDATE`) and then calls
 * `scheduleLinkPreviews`, which returns nothing. When they're ready, they're stored in the
 * message and distributed with another `MESSAGE_UPDATE` (docs/03): Postgres first, then the
 * event.
 *
 * What it costs, bounded:
 * - **Cache per URL** in Valkey: 24 h for what works and what fails for good (a 404, a
 *   closed address), 10 min for what fails and might work next time. A link shared in a
 *   hundred places is fetched once.
 * - **Per user**: each link not in the cache spends from the `vistas-previas` bucket (20 per
 *   minute). Over that, the message goes out without a preview.
 * - **Per message**: five at most (`MAX_EMBEDS`).
 * - **Per process**: six requests at once at most; the rest wait their turn, and if the
 *   queue goes over two hundred, they go without a preview.
 * - Two messages with the same link at once share the same request.
 */
import { createHash } from 'node:crypto';

import { and, eq, isNull, schema, sql } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import { MessageFlag, embedSchema, urlsForEmbeds, type Embed } from '@klang/shared';
import { z } from 'zod';

import { db } from '../db.js';
import { env } from '../env.js';
import { publishToGuild } from '../gateway.js';
import { logger } from '../logger.js';
import { messageForEvent } from '../messages.js';
import { BUCKETS, isAllowed } from '../rate-limit.js';
import { valkey } from '../valkey.js';

import { computePreview } from './compute.js';
import { FetchFailure } from './network.js';

const CACHE_OK_S = 24 * 60 * 60;
const CACHE_PERMANENT_FAILURE_S = 24 * 60 * 60;
const CACHE_TRANSIENT_FAILURE_S = 10 * 60;

const MAX_CONCURRENT = 6;
const MAX_QUEUED = 200;

/** What's stored in Valkey per URL (`{ v }`): the preview, or `null` if it has none. */
const storedSchema = z.object({ v: embedSchema.nullable() });

function cacheKey(url: string): string {
  return `vp:v1:${createHash('sha256').update(url).digest('hex')}`;
}

// --- Turns: six requests at once per process ---

let active = 0;
const waiting: (() => void)[] = [];

async function inTurn<T>(task: () => Promise<T>): Promise<T | undefined> {
  if (active >= MAX_CONCURRENT) {
    if (waiting.length >= MAX_QUEUED) return undefined;
    await new Promise<void>((resolve) => {
      waiting.push(resolve);
    });
  }
  active++;
  try {
    return await task();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

/** The ones on their way, by URL: the second that arrives waits for the first. */
const inFlight = new Map<string, Promise<Embed | null>>();

async function computeAndStore(url: string): Promise<Embed | null> {
  let preview: Embed | null = null;
  let seconds = CACHE_OK_S;
  try {
    const computed = await inTurn(() =>
      computePreview(url, { allowLocal: env.LINK_PREVIEWS_ALLOW_LOCAL }),
    );
    // No turn (the process is overflowing): no preview and nothing remembered.
    if (computed === undefined) return null;
    // What comes from another site is checked against the schema again before storing it.
    preview = computed === null ? null : embedSchema.parse(computed);
  } catch (error) {
    seconds =
      error instanceof FetchFailure && !error.permanent
        ? CACHE_TRANSIENT_FAILURE_S
        : CACHE_PERMANENT_FAILURE_S;
    logger.debug(
      { err: error instanceof FetchFailure ? error.message : error },
      'link preview not computed',
    );
  }
  await valkey.set(cacheKey(url), JSON.stringify({ v: preview }), 'EX', seconds);
  return preview;
}

/**
 * A URL's preview: from the cache or, if it isn't there and the asker has quota left,
 * computing it.
 */
export async function previewOf(url: string, authorId: bigint): Promise<Embed | null> {
  const stored = await valkey.get(cacheKey(url));
  if (stored !== null) {
    const parsed = storedSchema.safeParse(JSON.parse(stored));
    if (parsed.success) return parsed.data.v;
  }

  const running = inFlight.get(url);
  if (running) return running;

  if (!(await isAllowed(BUCKETS.linkPreviews, authorId.toString()))) return null;

  const promise = computeAndStore(url).finally(() => {
    inFlight.delete(url);
  });
  inFlight.set(url, promise);
  return promise;
}

export interface MessageWithLinks {
  readonly id: bigint;
  readonly guildId: bigint;
  readonly authorId: bigint;
  /** The text they were computed with: if it changes meanwhile, they aren't stored. */
  readonly content: string;
  /** The ones it had before: if the same come out, nobody is notified. */
  readonly previous: readonly Embed[] | null;
}

/**
 * A preview as stored: without the image proxy's address, which the API adds when it hands the
 * message out (`image-proxy.ts`) and which `previous` may bring from a handed-out message.
 */
function stored(embed: Embed): Embed {
  if (embed.image?.proxyUrl === undefined) return embed;
  const { proxyUrl: _, ...image } = embed.image;
  return { ...embed, image };
}

function equal(a: readonly Embed[], b: readonly Embed[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

async function update(message: MessageWithLinks): Promise<void> {
  const urls = urlsForEmbeds(message.content, [env.WEB_ORIGIN]);
  if (urls.length === 0) return;

  // The ones it already had (when editing, those of the links that remain) stay as they are
  // and in their order; only the new links' are fetched. Otherwise, a link that didn't
  // answer this time took away a preview that was already there.
  const previous = message.previous?.map(stored) ?? null;
  const existing = previous ?? [];
  const withPreview = new Set(existing.map((preview) => preview.url));
  const added = await Promise.all(
    urls.filter((url) => !withPreview.has(url)).map((url) => previewOf(url, message.authorId)),
  );
  const embeds = [...existing, ...added.filter((preview): preview is Embed => preview !== null)];

  // Only if the message is still as it was: not deleted, with the same text (an edit in
  // between computes its own) and without the previews removed. Index: the primary key
  // (`id`), which is also the partition key.
  const [row] = await db
    .update(schema.messages)
    .set({ embeds })
    .where(
      and(
        eq(schema.messages.id, message.id),
        eq(schema.messages.content, message.content),
        isNull(schema.messages.deletedAt),
        sql`(${schema.messages.flags} & ${MessageFlag.SUPPRESS_EMBEDS}) = 0`,
      ),
    )
    .returning();
  if (!row) return;

  // With `null` before, the client was waiting (reserving the space): it's notified even if
  // none came out, so it stops waiting.
  if (previous !== null && equal(previous, embeds)) return;
  await publishToGuild(
    message.guildId,
    GatewayEvent.MESSAGE_UPDATE,
    await messageForEvent(row, message.authorId),
  );
}

/**
 * Computes, stores and distributes a message's previews, in the background. It doesn't wait
 * or throw: a failure here leaves the message without a preview, and nothing else.
 */
export function scheduleLinkPreviews(message: MessageWithLinks): void {
  void update(message).catch((error: unknown) => {
    logger.warn({ err: error, messageId: message.id.toString() }, 'link previews not stored');
  });
}
