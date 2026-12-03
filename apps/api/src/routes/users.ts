import { clearRecentGames, eq, overturePassOf, schema, sql } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  DEVICE_HEADER,
  ErrorCode,
  claimAccountSchema,
  confirmAvatarUploadSchema,
  createAvatarUploadSchema,
  createBannerUploadSchema,
  isDeviceId,
  isOvertureTheme,
  guildPositionsSchema,
  snowflakeSchema,
  updateMyUserSchema,
  updateSettingsSchema,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { auth } from '../auth.js';
import {
  assertProfileColorsAllowed,
  bannerAnimationPolicy,
  profileAnimationPolicy,
  confirmAvatarUpload,
  confirmProfileBannerUpload,
  createAvatarUpload,
  createProfileBannerUpload,
} from '../avatars.js';
import { customStatusColumns } from '../custom-status.js';
import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { invalidateAccess, issueGatewayTicket, publishToUser } from '../gateway.js';
import { mutualsBetween } from '../mutuals.js';
import { announceProfile } from '../profile.js';
import { saveRailOrder } from '../rail-order.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { visibleRecentGamesOf } from '../recent-games.js';
import { toUserSettings, toOwnUser } from '../serializers.js';
import { requireSession } from '../session.js';
import { backfillDevice } from '../signup-blocks.js';
import { canApplyTheme } from '../themes.js';
import { claimAnonymousAccount } from '../users.js';

const userParams = z.object({ userId: snowflakeSchema });

async function findUser(userId: bigint) {
  const [row] = await db.select().from(schema.users).where(eq(schema.users.id, userId)).limit(1);
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
  return row;
}

export function registerUserRoutes(app: FastifyInstance): void {
  /**
   * Ticket to open the gateway connection. Single-use and with 30 seconds of life: just
   * enough to get from here to the WebSocket.
   */
  app.post('/api/v1/gateway/ticket', async (request) => {
    const session = await requireSession(request);
    // Sessions opened before the device mark (docs/02, sessions) pick it up here, once:
    // with the mark already set, nothing is written. At the same time as the ticket, so as
    // not to slow down the connection.
    const device = request.headers[DEVICE_HEADER];
    const [ticket] = await Promise.all([
      issueGatewayTicket(session.userId, session.sessionId),
      isDeviceId(device) ? backfillDevice(session.sessionId, device) : null,
    ]);
    return ticket;
  });

  /**
   * Mutual servers and friends with another user (the profile in a DM's right column).
   * Only if you already have something to do with each other: otherwise, 404 (see
   * `enComun`).
   */
  app.get('/api/v1/users/:userId/mutuals', async (request, reply) => {
    const session = await requireSession(request);
    const { userId } = userParams.parse(request.params);
    await enforce(BUCKETS.mutuals, session.userId.toString(), reply);
    return mutualsBetween(session.userId, BigInt(userId));
  });

  /**
   * What someone has played (docs/02, `user_recent_games`): the "Activity" tab of their
   * profile. Whoever can see their profile sees it (see `juegosRecientes`), and oneself.
   */
  app.get('/api/v1/users/:userId/recent-games', async (request, reply) => {
    const session = await requireSession(request);
    const { userId } = userParams.parse(request.params);
    await enforce(BUCKETS.recentGames, session.userId.toString(), reply);
    return visibleRecentGamesOf(session.userId, BigInt(userId));
  });

  /** "Clear my game history" (Settings › Privacy). */
  app.delete('/api/v1/users/@me/recent-games', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.myGames, session.userId.toString(), reply);
    await clearRecentGames(db, session.userId);
    // Your other sessions empty your profile's "Activity" tab right away (docs/03).
    await publishToUser(session.userId, GatewayEvent.USER_RECENT_GAMES_DELETE, {});
    return reply.status(204).send();
  });

  app.get('/api/v1/users/@me', async (request) => {
    const session = await requireSession(request);
    const user = toOwnUser(await findUser(session.userId));
    await publishToUser(session.userId, GatewayEvent.USER_UPDATE, user);
    return user;
  });

  /**
   * Your profile and, from Klang 0.0.28, your custom status (docs/03, "More profile"). The profile
   * goes to whoever sees you (`announceProfile`); the custom status is presence: only your
   * `USER_UPDATE`, and the gateway announces it with your presence (docs/03).
   */
  app.patch('/api/v1/users/@me', async (request, reply) => {
    const session = await requireSession(request);
    const { customStatus, ...patch } = updateMyUserSchema.parse(request.body);

    // With nothing to change there's nothing to tell anyone: just return what's there.
    if (Object.keys(patch).length === 0 && customStatus === undefined) {
      return toOwnUser(await findUser(session.userId));
    }
    if (customStatus !== undefined) {
      await enforce(BUCKETS.customStatus, session.userId.toString(), reply);
    }

    // P4: setting or changing the two colours needs Plus or Pro (docs/15). Removing them, or
    // sending the pair already there (a form saved whole after the plan ended), doesn't.
    if (patch.profileColors) {
      const current = await findUser(session.userId);
      const [primary, secondary] = patch.profileColors;
      const unchanged =
        current.profileColors?.length === 2 &&
        current.profileColors[0] === primary &&
        current.profileColors[1] === secondary;
      if (!unchanged) await assertProfileColorsAllowed(session.userId);
    }

    const status =
      customStatus === undefined
        ? {}
        : await customStatusColumns(session.userId, customStatus, new Date());

    await db
      .update(schema.users)
      .set({ ...patch, ...status, updatedAt: new Date() })
      .where(eq(schema.users.id, session.userId));

    const row = await findUser(session.userId);
    // Only the custom status: it isn't profile, nobody else is told here.
    if (Object.keys(patch).length === 0) {
      const me = toOwnUser(row);
      await publishToUser(session.userId, GatewayEvent.USER_UPDATE, me);
      return me;
    }
    return announceProfile(row);
  });

  app.get('/api/v1/users/@me/settings', async (request) => {
    const session = await requireSession(request);
    const [row] = await db
      .select()
      .from(schema.userSettings)
      .where(eq(schema.userSettings.userId, session.userId))
      .limit(1);

    if (!row) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
    return toUserSettings(row);
  });

  app.patch('/api/v1/users/@me/settings', async (request) => {
    const session = await requireSession(request);
    const { themeId, notificationPreferences, ...rest } = updateSettingsSchema.parse(request.body);
    const patch = {
      ...rest,
      ...(themeId === undefined ? {} : { themeId: themeId === null ? null : BigInt(themeId) }),
      // Notifications (docs/02, `notification_preferences`): the incoming keys are merged
      // with the existing ones, in the same statement (jsonb `||`), so two changes at once
      // from two windows don't step on each other. Hand-written SQL because Drizzle has no
      // way to say "merge this jsonb"; what's merged has already been validated by Zod.
      ...(notificationPreferences === undefined || Object.keys(notificationPreferences).length === 0
        ? {}
        : {
            notificationPreferences: sql`${schema.userSettings.notificationPreferences} || ${JSON.stringify(notificationPreferences)}::jsonb`,
          }),
    };

    // One theme at a time (docs/02, themes): setting one removes the other. A community
    // one, only if it's yours or you have it installed; having it at hand isn't enough.
    if (patch.themeId != null && patch.themePreset != null) {
      throw new ApiError(ErrorCode.INVALID_BODY, 400, { theme: 'Choose one theme.' });
    }
    if (patch.themeId != null) {
      if (!(await canApplyTheme(session.userId, patch.themeId))) {
        throw new ApiError(ErrorCode.UNKNOWN_THEME, 404);
      }
      patch.themePreset = null;
    } else if (patch.themePreset != null) {
      // Overture ones, only with a live pass (docs/06). Like someone else's you don't
      // have: nothing more is said.
      if (
        isOvertureTheme(patch.themePreset) &&
        (await overturePassOf(db, session.userId)) === null
      ) {
        throw new ApiError(ErrorCode.UNKNOWN_THEME, 404);
      }
      patch.themeId = null;
    }

    if (Object.keys(patch).length > 0) {
      await db
        .update(schema.userSettings)
        .set(patch)
        .where(eq(schema.userSettings.userId, session.userId));
    }

    const [row] = await db
      .select()
      .from(schema.userSettings)
      .where(eq(schema.userSettings.userId, session.userId))
      .limit(1);

    if (!row) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
    const settings = toUserSettings(row);
    // To all your sessions (docs/03, USER_SETTINGS_UPDATE): the language or the theme
    // change right away in the other tabs and on the desktop, and the gateway follows
    // "Show what you’re playing" from now on (it decides, not the client).
    if (Object.keys(patch).length > 0) {
      await publishToUser(session.userId, GatewayEvent.USER_SETTINGS_UPDATE, settings);
    }
    return settings;
  });

  /**
   * Your rail's order (docs/02, `rail_position`): your servers from top to bottom, the
   * whole list. To all your sessions, this one too (which has already painted it): that
   * way the other tabs and the desktop reorder right away (docs/03).
   */
  app.put('/api/v1/users/@me/guild-positions', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.railOrder, session.userId.toString(), reply);
    const { guildIds } = guildPositionsSchema.parse(request.body);

    const order = await saveRailOrder(session.userId, guildIds);
    await publishToUser(session.userId, GatewayEvent.USER_GUILD_POSITIONS_UPDATE, {
      guildIds: order,
    });
    return { guildIds: order };
  });

  /**
   * Asks permission to upload an avatar. Returns the presigned URL the browser uploads
   * the file to directly, without going through here.
   */
  app.post('/api/v1/users/@me/avatar', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.upload, session.userId.toString(), reply);

    const { format, size } = createAvatarUploadSchema.parse(request.body);
    return createAvatarUpload(
      session.userId,
      format,
      size,
      await profileAnimationPolicy(session.userId),
    );
  });

  /** Validates what was really uploaded and, only then, puts it on the profile. */
  app.put('/api/v1/users/@me/avatar', async (request) => {
    const session = await requireSession(request);
    const { key } = confirmAvatarUploadSchema.parse(request.body);

    const avatarUrl = await confirmAvatarUpload(
      session.userId,
      key,
      await profileAnimationPolicy(session.userId),
    );
    await db
      .update(schema.users)
      .set({ avatarUrl, updatedAt: new Date() })
      .where(eq(schema.users.id, session.userId));

    return announceProfile(await findUser(session.userId));
  });

  /**
   * Asks permission to upload a profile banner. The same path as the avatar, with the
   * size signed. The static one is for any registered account; the animated one, for Plus
   * and Pro (docs/06). An anonymous one, no: it lives in a browser and its file would be
   * orphaned as soon as that browser forgets it.
   */
  app.post('/api/v1/users/@me/banner', async (request, reply) => {
    const session = await requireSession(request);
    if (session.isAnonymous) {
      throw new ApiError(ErrorCode.ACCOUNT_NOT_CLAIMED, 403, {
        account: 'Sign up to set a banner.',
      });
    }
    await enforce(BUCKETS.upload, session.userId.toString(), reply);

    const { format, size } = createBannerUploadSchema.parse(request.body);
    return createProfileBannerUpload(
      session.userId,
      format,
      size,
      await bannerAnimationPolicy(session.userId),
    );
  });

  /** Checks what was uploaded and, only then, sets it as the banner. */
  app.put('/api/v1/users/@me/banner', async (request) => {
    const session = await requireSession(request);
    if (session.isAnonymous) throw new ApiError(ErrorCode.ACCOUNT_NOT_CLAIMED, 403);
    const { key } = confirmAvatarUploadSchema.parse(request.body);

    const bannerUrl = await confirmProfileBannerUpload(
      session.userId,
      key,
      await bannerAnimationPolicy(session.userId),
    );
    await db
      .update(schema.users)
      .set({ bannerUrl, updatedAt: new Date() })
      .where(eq(schema.users.id, session.userId));

    return announceProfile(await findUser(session.userId));
  });

  /** Removing the banner: the strip of their color comes back. */
  app.delete('/api/v1/users/@me/banner', async (request) => {
    const session = await requireSession(request);
    await db
      .update(schema.users)
      .set({ bannerUrl: null, updatedAt: new Date() })
      .where(eq(schema.users.id, session.userId));

    return announceProfile(await findUser(session.userId));
  });

  /**
   * Promotion from anonymous to registered. The session survives because the row is the
   * same: the user doesn't have to sign in again and loses nothing from their profile.
   */
  app.post('/api/v1/users/@me/claim', async (request) => {
    const session = await requireSession(request);
    if (!session.isAnonymous) throw new ApiError(ErrorCode.ACCOUNT_ALREADY_CLAIMED, 409);

    const input = claimAccountSchema.parse(request.body);
    await claimAnonymousAccount({ userId: session.userId, ...input });
    // No longer a guest: what their servers' verification level lets them write changes
    // (docs/04), and their stored access is dropped.
    await invalidateAccess({ userId: session.userId.toString() });

    await auth.api.sendVerificationEmail({ body: { email: input.email } });

    return announceProfile(await findUser(session.userId));
  });
}
