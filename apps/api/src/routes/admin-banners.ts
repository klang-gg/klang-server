/**
 * The scheduled global banner (docs/02, `platform_banners`; docs/09, the panel in 0.0.22): a
 * notice to everyone at the top of the app (maintenance, an incident), with a start and an
 * end. Admins only, one at a time (409 `BANNER_OVERLAP`), at most 14 days, English mandatory
 * and the other languages optional, only `https://` links. Never edited: cancelled and
 * created again.
 *
 * How it arrives, without polling (docs/03): the API writes in Postgres and publishes the
 * whole list of live and upcoming ones (`PLATFORM_BANNERS_UPDATE`) on `platform:broadcast`;
 * each gateway keeps it in memory for its READYs and hands it to every ready session.
 */
import { and, asc, desc, eq, gt, isNull, lt, schema, sql } from '@klang/db';
import { BANNERS_MAX, GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  LANGUAGES,
  createBannerSchema,
  generate,
  type AdminPage,
  type PlatformBanner,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { PAGE_SIZE } from '../admin-views.js';
import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { publishToEveryone } from '../gateway.js';
import { logger } from '../logger.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { anyIdSchema } from '../staff-ids.js';
import { adminUsers, recordStaffAction, requireStaff } from '../staff.js';
import { valkey } from '../valkey.js';

/** Every id of the panel takes the internal one or the compatible one (0.0.32, staff-ids.ts). */
const idParams = z.object({ id: anyIdSchema });
/** A start a little in the past is accepted: the time it takes to fill in the form. */
const START_SLACK_MS = 5 * 60_000;
/** Kept 90 days after they end (docs/02): they carry nobody's data. */
const KEEP_DAYS = 90;

type BannerRow = typeof schema.platformBanners.$inferSelect;

function toBanner(row: BannerRow): PlatformBanner {
  return {
    id: row.id.toString(),
    text: { en: row.text['en'] ?? '', ...row.text },
    linkUrl: row.linkUrl,
    startsAt: row.startsAt.toISOString(),
    endsAt: row.endsAt.toISOString(),
  };
}

/** The live and upcoming ones, without cancelled ones (`platform_banners_live_idx`). */
export async function liveBanners(now = new Date()): Promise<PlatformBanner[]> {
  const rows = await db
    .select()
    .from(schema.platformBanners)
    .where(and(isNull(schema.platformBanners.cancelledAt), gt(schema.platformBanners.endsAt, now)))
    .orderBy(asc(schema.platformBanners.startsAt))
    .limit(BANNERS_MAX);
  return rows.map(toBanner);
}

async function broadcast(): Promise<void> {
  await publishToEveryone(GatewayEvent.PLATFORM_BANNERS_UPDATE, { banners: await liveBanners() });
}

/** Deletes the ones that ended more than 90 days ago. */
export async function cleanOldBanners(now = Date.now()): Promise<number> {
  const rows = await db
    .delete(schema.platformBanners)
    .where(lt(schema.platformBanners.endsAt, new Date(now - KEEP_DAYS * 86_400_000)))
    .returning({ id: schema.platformBanners.id });
  return rows.length;
}

const EVERY_MS = 60 * 60 * 1000;
const LOCK = 'staff-housekeeping:lock';

/**
 * Every hour, in a single API instance: the expired internal notes and the old banners. The
 * notes' triggers only let the expired ones be deleted.
 */
export function scheduleStaffHousekeeping(cleanNotes: () => Promise<number>): () => void {
  const run = (): void => {
    void (async () => {
      const taken = await valkey.set(LOCK, generate().toString(), 'PX', EVERY_MS - 60_000, 'NX');
      if (taken !== 'OK') return;
      const notes = await cleanNotes();
      const banners = await cleanOldBanners();
      if (notes + banners > 0) logger.info({ notes, banners }, 'staff housekeeping done');
    })().catch((error: unknown) => {
      logger.error({ err: error }, 'failed the staff housekeeping');
    });
  };
  const timer = setInterval(run, EVERY_MS);
  timer.unref();
  run();
  return () => {
    clearInterval(timer);
  };
}

export function registerAdminBannerRoutes(app: FastifyInstance): void {
  app.get('/api/admin/v1/banners', async (request) => {
    await requireStaff(request, { admin: true });
    const { before } = z.object({ before: anyIdSchema.optional() }).parse(request.query);
    const rows = await db
      .select()
      .from(schema.platformBanners)
      .where(before === undefined ? undefined : lt(schema.platformBanners.id, before))
      .orderBy(desc(schema.platformBanners.id))
      .limit(PAGE_SIZE);
    const who = await adminUsers(rows.map((row) => row.createdBy));
    const items = rows.map((row) => ({
      ...toBanner(row),
      createdBy: who.get(row.createdBy.toString()) ?? null,
      createdAt: row.createdAt.toISOString(),
      cancelledAt: row.cancelledAt?.toISOString() ?? null,
    }));
    return {
      items,
      next: items.length === PAGE_SIZE ? (items.at(-1)?.id ?? null) : null,
    } satisfies AdminPage<unknown>;
  });

  app.post('/api/admin/v1/banners', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const body = createBannerSchema.parse(request.body);
    await enforce(BUCKETS.banners, me.userId.toString(), reply);
    const startsAt = new Date(body.startsAt);
    const endsAt = new Date(body.endsAt);
    if (startsAt.getTime() < Date.now() - START_SLACK_MS) {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, { startsAt: 'It can’t start in the past.' });
    }
    // Only the languages we have: an unknown key isn't stored.
    const text = Object.fromEntries(
      Object.entries(body.text).filter(([language]) =>
        (LANGUAGES as readonly string[]).includes(language),
      ),
    );
    const row = await db.transaction(async (tx) => {
      // Creations one at a time: `for update` only locks the rows that exist, so two creations
      // at once that overlapped each other (and nothing else) both got through (docs/09, the
      // 0.0.22 review). A transaction-level advisory lock serialises them and goes with the
      // commit; banners are created a few times a month. Raw SQL: Drizzle has no builder for it.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('platform_banners:create'))`);
      // None that isn't cancelled may share any moment with this one.
      const [overlap] = await tx
        .select({ id: schema.platformBanners.id })
        .from(schema.platformBanners)
        .where(
          and(
            isNull(schema.platformBanners.cancelledAt),
            gt(schema.platformBanners.endsAt, startsAt),
            lt(schema.platformBanners.startsAt, endsAt),
          ),
        )
        .limit(1)
        .for('update');
      if (overlap) {
        throw new ApiError(ErrorCode.BANNER_OVERLAP, 409, { banner: overlap.id.toString() });
      }
      const [created] = await tx
        .insert(schema.platformBanners)
        .values({
          id: generate(),
          text,
          linkUrl: body.linkUrl,
          startsAt,
          endsAt,
          createdBy: me.userId,
        })
        .returning();
      if (!created) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
      return created;
    });
    await recordStaffAction({
      staffId: me.userId,
      action: 'platform_banner_create',
      targetType: 'banner',
      targetId: row.id,
      details: {
        startsAt: row.startsAt.toISOString(),
        endsAt: row.endsAt.toISOString(),
        languages: Object.keys(text),
        linkUrl: row.linkUrl,
      },
    });
    await broadcast();
    return reply.status(201).send(toBanner(row));
  });

  app.post('/api/admin/v1/banners/:id/cancel', async (request, reply) => {
    const me = await requireStaff(request, { admin: true });
    const { id } = idParams.parse(request.params);
    const [row] = await db
      .update(schema.platformBanners)
      .set({ cancelledAt: new Date(), cancelledBy: me.userId })
      .where(and(eq(schema.platformBanners.id, id), isNull(schema.platformBanners.cancelledAt)))
      .returning();
    if (!row) throw new ApiError(ErrorCode.UNKNOWN_BANNER, 404);
    await recordStaffAction({
      staffId: me.userId,
      action: 'platform_banner_cancel',
      targetType: 'banner',
      targetId: row.id,
    });
    await broadcast();
    return reply.status(204).send();
  });
}
