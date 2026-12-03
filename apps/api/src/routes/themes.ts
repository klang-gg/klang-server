/**
 * Appearance themes (docs/02, themes; docs/09, `/themes` rows).
 *
 * Everything with a session (guest ones too: installing is free and the guest is a
 * first-class citizen). What's paid is decided by `temas.ts` with `getEntitlements`, not the
 * route.
 */
import { planOf } from '@klang/db';
import {
  ErrorCode,
  createBackgroundUploadSchema,
  createThemeSchema,
  confirmAvatarUploadSchema,
  updateThemeSchema,
  getEntitlements,
  listThemesSchema,
  snowflakeSchema,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { confirmThemeBackgroundUpload, createThemeBackgroundUpload } from '../avatars.js';
import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { BUCKETS, enforce } from '../rate-limit.js';
import { requireSession } from '../session.js';
import {
  deleteTheme,
  createTheme,
  editTheme,
  themeGallery,
  installTheme,
  myThemes,
  publishTheme,
  uninstallTheme,
  visibleTheme,
} from '../themes.js';

const params = z.object({ themeId: snowflakeSchema });

/** Uploading a background is for whoever can create themes: without that there's nowhere to put it. */
async function requireCustomThemes(userId: bigint): Promise<void> {
  if (!getEntitlements(null, await planOf(db, userId)).customThemes) {
    throw new ApiError(ErrorCode.PLAN_LIMIT_REACHED, 403, {
      themes: 'Creating and editing themes is for Plus and Pro.',
    });
  }
}

export function registerThemeRoutes(app: FastifyInstance): void {
  /** Your library: yours and the installed ones, whole (at most 50 and 100). */
  app.get('/api/v1/users/@me/themes', async (request) => {
    const session = await requireSession(request);
    return myThemes(session.userId);
  });

  /** Installing a published one. */
  app.put('/api/v1/users/@me/themes/:themeId', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.installThemes, session.userId.toString(), reply);
    const { themeId } = params.parse(request.params);
    return installTheme(session.userId, BigInt(themeId));
  });

  /** Removing it from your library. */
  app.delete('/api/v1/users/@me/themes/:themeId', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.installThemes, session.userId.toString(), reply);
    const { themeId } = params.parse(request.params);
    await uninstallTheme(session.userId, BigInt(themeId));
    return reply.status(204).send();
  });

  /** The gallery of published ones, from newest to oldest (`?before=` is the cursor). */
  app.get('/api/v1/themes', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.viewThemes, session.userId.toString(), reply);
    const { before, limit } = listThemesSchema.parse(request.query);
    return { themes: await themeGallery(before === undefined ? null : BigInt(before), limit) };
  });

  /** One by its link (`/themes/:id` on the web). */
  app.get('/api/v1/themes/:themeId', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.viewThemes, session.userId.toString(), reply);
    const { themeId } = params.parse(request.params);
    return visibleTheme(session.userId, BigInt(themeId));
  });

  app.post('/api/v1/themes', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.themes, session.userId.toString(), reply);
    const input = createThemeSchema.parse(request.body);
    return reply.status(201).send(await createTheme(session.userId, input));
  });

  app.patch('/api/v1/themes/:themeId', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.themes, session.userId.toString(), reply);
    const { themeId } = params.parse(request.params);
    const patch = updateThemeSchema.parse(request.body);
    return editTheme(session.userId, BigInt(themeId), patch);
  });

  app.delete('/api/v1/themes/:themeId', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.themes, session.userId.toString(), reply);
    const { themeId } = params.parse(request.params);
    await deleteTheme(session.userId, BigInt(themeId));
    return reply.status(204).send();
  });

  /** Publishing it: it's visible by its link and in the gallery. */
  app.put('/api/v1/themes/:themeId/publication', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.themes, session.userId.toString(), reply);
    const { themeId } = params.parse(request.params);
    return publishTheme(session.userId, BigInt(themeId), true);
  });

  /** Unpublishing it: whoever already had it keeps it. Always possible, with a plan or without. */
  app.delete('/api/v1/themes/:themeId/publication', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.themes, session.userId.toString(), reply);
    const { themeId } = params.parse(request.params);
    return publishTheme(session.userId, BigInt(themeId), false);
  });

  /**
   * Requesting a background image upload: the signed URL, with the type and the size bound.
   * The browser uploads straight to storage.
   */
  app.post('/api/v1/themes/backgrounds', async (request, reply) => {
    const session = await requireSession(request);
    await enforce(BUCKETS.upload, session.userId.toString(), reply);
    await requireCustomThemes(session.userId);
    const { format, size } = createBackgroundUploadSchema.parse(request.body);
    return createThemeBackgroundUpload(session.userId, format, size);
  });

  /**
   * Confirming it: the real bytes are checked (and that it doesn't move) and its public URL
   * is given, the one that goes in `data.fondo.url` when saving the theme.
   */
  app.put('/api/v1/themes/backgrounds', async (request) => {
    const session = await requireSession(request);
    await requireCustomThemes(session.userId);
    const { key } = confirmAvatarUploadSchema.parse(request.body);
    return { url: await confirmThemeBackgroundUpload(session.userId, key) };
  });
}
