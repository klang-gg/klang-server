/**
 * Appearance themes (docs/02, themes; docs/06, themes).
 *
 * What the server decides and not the client:
 *
 *  - **Who can do what.** Creating and editing is for Plus and Pro (`customThemes`), with
 *    its cap (`maxCustomThemes`); publishing, the same (`publishThemes`). Installing, free.
 *    Removing, unpublishing and deleting your own, always: nobody is ever left unable to
 *    undo.
 *  - **What's visible.** A published theme is visible to anyone with a session; a private
 *    one, only to its owner and whoever already had it installed (installed it while it was
 *    published).
 *  - **What it carries.** The closed schema (`themeDataSchema`) has already passed in
 *    the route; here it's also checked that the background image is ours and its owner's.
 *
 * When losing the plan nothing is deleted (docs/06, downgrade over the limits): the themes
 * stay there, can still be used and the published ones stay published for whoever has
 * them, but they can't be edited, others created nor more published.
 */
import { and, count, desc, eq, inArray, lt, planOf, schema, sql } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  MAX_INSTALLED_THEMES,
  themeDataSchema,
  generate,
  getEntitlements,
  type CreateThemeInput,
  type ThemeData,
  type UpdateThemeInput,
  type MyThemes,
  type Theme,
} from '@klang/shared';

import { themeBackgroundPrefix } from './avatars.js';
import { db } from './db.js';
import { ApiError } from './errors.js';
import { publishToUser } from './gateway.js';
import { logger } from './logger.js';
import { toUserSettings } from './serializers.js';
import { imageKeyOf, deleteObject } from './storage.js';

/** Own themes listed: the highest plan's cap (Pro). */
const MAX_OWN_IN_LIST = 50;

/** How many people at most are told that the theme they had applied no longer exists. */
const MAX_NOTICES_ON_DELETE = 500;

const columns = {
  theme: schema.themes,
  author: {
    id: schema.users.id,
    username: schema.users.username,
    displayName: schema.users.displayName,
    avatarUrl: schema.users.avatarUrl,
  },
};

interface Row {
  readonly theme: typeof schema.themes.$inferSelect;
  readonly author: {
    readonly id: bigint;
    readonly username: string;
    readonly displayName: string;
    readonly avatarUrl: string | null;
  };
}

/**
 * A theme as it comes out of the API. Its data goes through the schema again when read:
 * if the schema ever gets stricter, what was stored before that no longer complies isn't
 * handed out.
 */
function toTheme(row: Row): Theme | null {
  const data = themeDataSchema.safeParse(row.theme.data);
  if (!data.success) {
    logger.warn({ themeId: row.theme.id.toString() }, 'stored theme does not match the schema');
    return null;
  }
  return {
    id: row.theme.id.toString(),
    name: row.theme.name,
    author: {
      id: row.author.id.toString(),
      username: row.author.username,
      displayName: row.author.displayName,
      avatarUrl: row.author.avatarUrl,
    },
    data: data.data,
    published: row.theme.publishedAt !== null,
    installCount: row.theme.installCount,
    createdAt: row.theme.createdAt.toISOString(),
    updatedAt: row.theme.updatedAt.toISOString(),
  };
}

function toThemes(rows: readonly Row[]): Theme[] {
  return rows.flatMap((row) => toTheme(row) ?? []);
}

function notFound(): never {
  throw new ApiError(ErrorCode.UNKNOWN_THEME, 404);
}

/** One, with its author. By the primary key. */
async function rowOf(themeId: bigint): Promise<Row | null> {
  const [row] = await db
    .select(columns)
    .from(schema.themes)
    .innerJoin(schema.users, eq(schema.users.id, schema.themes.ownerId))
    .where(eq(schema.themes.id, themeId))
    .limit(1);
  return row ?? null;
}

async function isInstalled(userId: bigint, themeId: bigint): Promise<boolean> {
  const [row] = await db
    .select({ themeId: schema.themeInstalls.themeId })
    .from(schema.themeInstalls)
    .where(and(eq(schema.themeInstalls.userId, userId), eq(schema.themeInstalls.themeId, themeId)))
    .limit(1);
  return row !== undefined;
}

/** Yours (newest to oldest) and the installed ones (from the last installed). */
export async function myThemes(userId: bigint): Promise<MyThemes> {
  const [own, installed] = await Promise.all([
    // Index `(owner_id, id DESC)`.
    db
      .select(columns)
      .from(schema.themes)
      .innerJoin(schema.users, eq(schema.users.id, schema.themes.ownerId))
      .where(eq(schema.themes.ownerId, userId))
      .orderBy(desc(schema.themes.id))
      .limit(MAX_OWN_IN_LIST),
    // The installs' PK `(user_id, theme_id)`, and that of `themes`.
    db
      .select(columns)
      .from(schema.themeInstalls)
      .innerJoin(schema.themes, eq(schema.themes.id, schema.themeInstalls.themeId))
      .innerJoin(schema.users, eq(schema.users.id, schema.themes.ownerId))
      .where(eq(schema.themeInstalls.userId, userId))
      .orderBy(desc(schema.themeInstalls.installedAt))
      .limit(MAX_INSTALLED_THEMES),
  ]);
  return { own: toThemes(own), installed: toThemes(installed) };
}

/** One by its link: published, yours or installed. Otherwise, as if it didn't exist. */
export async function visibleTheme(userId: bigint, themeId: bigint): Promise<Theme> {
  const row = await rowOf(themeId);
  if (!row) notFound();
  const visible =
    row.theme.publishedAt !== null ||
    row.theme.ownerId === userId ||
    (await isInstalled(userId, themeId));
  if (!visible) notFound();
  return toTheme(row) ?? notFound();
}

/** The gallery: the published ones, newest to oldest, by id cursor. */
export async function themeGallery(before: bigint | null, limit: number): Promise<Theme[]> {
  const published = sql`${schema.themes.publishedAt} IS NOT NULL`;
  const rows = await db
    .select(columns)
    .from(schema.themes)
    .innerJoin(schema.users, eq(schema.users.id, schema.themes.ownerId))
    // Partial index `themes_published_id_idx`: `(id DESC) WHERE published_at IS NOT NULL`.
    .where(before === null ? published : and(published, lt(schema.themes.id, before)))
    .orderBy(desc(schema.themes.id))
    .limit(limit);
  return toThemes(rows);
}

async function requireEntitlement(
  userId: bigint,
  what: 'customThemes' | 'publishThemes',
): Promise<ReturnType<typeof getEntitlements>> {
  const entitlements = getEntitlements(null, await planOf(db, userId));
  if (!entitlements[what]) {
    throw new ApiError(ErrorCode.PLAN_LIMIT_REACHED, 403, {
      themes:
        what === 'customThemes'
          ? 'Creating and editing themes is for Plus and Pro.'
          : 'Publishing themes is for Plus and Pro.',
    });
  }
  return entitlements;
}

/**
 * The background image has to be an upload confirmed by its owner: ours, under
 * `temas/<owner>/` and with the name the server sets. That way a theme can't make the app
 * of whoever installs it load anything from outside (no tracking pixel nor anything else).
 */
function checkBackground(ownerId: bigint, data: ThemeData): void {
  if (!data.background) return;
  if (imageKeyOf(data.background.url, themeBackgroundPrefix(ownerId)) === null) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      background: 'Upload the background image again.',
    });
  }
}

/** One of yours; if it isn't (or doesn't exist), 404: its existence isn't revealed. */
async function own(userId: bigint, themeId: bigint): Promise<Row> {
  const row = await rowOf(themeId);
  if (row?.theme.ownerId !== userId) notFound();
  return row;
}

/** To all your sessions: your theme library changes right away in all of them. */
async function announce(userId: bigint, theme: Theme): Promise<Theme> {
  await publishToUser(userId, GatewayEvent.USER_THEME_UPDATE, { theme });
  return theme;
}

/** The background image that stops being used, unless another theme of theirs uses it (a duplicate). */
async function releaseBackground(ownerId: bigint, url: string | undefined): Promise<void> {
  if (url === undefined) return;
  const key = imageKeyOf(url, themeBackgroundPrefix(ownerId));
  if (key === null) return;
  const [inUse] = await db
    .select({ id: schema.themes.id })
    .from(schema.themes)
    // By `(owner_id, id)`; the jsonb filter, over their few themes.
    .where(
      and(
        eq(schema.themes.ownerId, ownerId),
        sql`${schema.themes.data}->'background'->>'url' = ${url}`,
      ),
    )
    .limit(1);
  if (inUse) return;
  // If it fails, it stays in its folder: it goes with the account (delete-account.ts).
  await deleteObject(key).catch(() => undefined);
}

export async function createTheme(userId: bigint, input: CreateThemeInput): Promise<Theme> {
  const { maxCustomThemes } = await requireEntitlement(userId, 'customThemes');
  checkBackground(userId, input.data);

  // Two at once could sneak one over the cap: it's a plan cap, not a security one, and
  // locking the user's row to avoid it isn't worth it.
  const [howMany] = await db
    .select({ n: count() })
    .from(schema.themes)
    .where(eq(schema.themes.ownerId, userId));
  if ((howMany?.n ?? 0) >= maxCustomThemes) {
    throw new ApiError(ErrorCode.THEME_LIMIT_REACHED, 403, { max: maxCustomThemes });
  }

  const id = generate();
  await db
    .insert(schema.themes)
    .values({ id, ownerId: userId, name: input.name, data: input.data });
  const row = await rowOf(id);
  return announce(userId, (row && toTheme(row)) ?? notFound());
}

export async function editTheme(
  userId: bigint,
  themeId: bigint,
  patch: UpdateThemeInput,
): Promise<Theme> {
  const before = await own(userId, themeId);
  await requireEntitlement(userId, 'customThemes');
  if (patch.data) checkBackground(userId, patch.data);

  if (patch.name !== undefined || patch.data !== undefined) {
    await db
      .update(schema.themes)
      .set({
        ...(patch.name === undefined ? {} : { name: patch.name }),
        ...(patch.data === undefined ? {} : { data: patch.data }),
        updatedAt: new Date(),
      })
      .where(eq(schema.themes.id, themeId));
  }

  const old = themeDataSchema.safeParse(before.theme.data).data?.background?.url;
  if (patch.data && old !== patch.data.background?.url) await releaseBackground(userId, old);

  const row = await rowOf(themeId);
  return announce(userId, (row && toTheme(row)) ?? notFound());
}

/**
 * Deleting it is for everyone: whoever had it installed loses it and, whoever had it
 * applied, goes back to Klang's (the foreign key sets `theme_id` to null). Those are told
 * with their new settings, so the change shows now and not on reload.
 */
export async function deleteTheme(userId: bigint, themeId: bigint): Promise<void> {
  const row = await own(userId, themeId);

  const applied = await db
    .select({ userId: schema.userSettings.userId })
    .from(schema.userSettings)
    // Partial index `user_settings_theme_id_idx`.
    .where(eq(schema.userSettings.themeId, themeId))
    .limit(MAX_NOTICES_ON_DELETE);

  await db.delete(schema.themes).where(eq(schema.themes.id, themeId));
  await releaseBackground(userId, themeDataSchema.safeParse(row.theme.data).data?.background?.url);

  const notified = new Set([userId, ...applied.map((p) => p.userId)]);
  await Promise.all(
    [...notified].map((id) =>
      publishToUser(id, GatewayEvent.USER_THEME_DELETE, { themeId: themeId.toString() }),
    ),
  );
  if (applied.length === 0) return;
  const settings = await db
    .select()
    .from(schema.userSettings)
    .where(
      inArray(
        schema.userSettings.userId,
        applied.map((p) => p.userId),
      ),
    )
    .limit(MAX_NOTICES_ON_DELETE);
  await Promise.all(
    settings.map((s) =>
      publishToUser(s.userId, GatewayEvent.USER_SETTINGS_UPDATE, toUserSettings(s)),
    ),
  );
}

/** Publishing requires the plan; unpublishing, not. Whoever already had it installed keeps it. */
export async function publishTheme(
  userId: bigint,
  themeId: bigint,
  published: boolean,
): Promise<Theme> {
  const row = await own(userId, themeId);
  if (published) await requireEntitlement(userId, 'publishThemes');

  if ((row.theme.publishedAt !== null) !== published) {
    await db
      .update(schema.themes)
      .set({ publishedAt: published ? new Date() : null })
      .where(eq(schema.themes.id, themeId));
  }
  const updated = await rowOf(themeId);
  return announce(userId, (updated && toTheme(updated)) ?? notFound());
}

/** Installing someone else's published one. Installing it again does nothing. */
export async function installTheme(userId: bigint, themeId: bigint): Promise<Theme> {
  const row = await rowOf(themeId);
  if (!row || (row.theme.publishedAt === null && row.theme.ownerId !== userId)) notFound();
  // Yours is already in your library: it isn't installed, and doesn't count as an install.
  if (row.theme.ownerId === userId) return toTheme(row) ?? notFound();

  await db.transaction(async (tx) => {
    const [howMany] = await tx
      .select({ n: count() })
      .from(schema.themeInstalls)
      .where(eq(schema.themeInstalls.userId, userId));
    const already = await tx
      .select({ themeId: schema.themeInstalls.themeId })
      .from(schema.themeInstalls)
      .where(
        and(eq(schema.themeInstalls.userId, userId), eq(schema.themeInstalls.themeId, themeId)),
      )
      .limit(1);
    if (already.length > 0) return;
    if ((howMany?.n ?? 0) >= MAX_INSTALLED_THEMES) {
      throw new ApiError(ErrorCode.THEMES_INSTALLED_FULL, 403, { max: MAX_INSTALLED_THEMES });
    }
    const inserted = await tx
      .insert(schema.themeInstalls)
      .values({ userId, themeId })
      .onConflictDoNothing()
      .returning({ themeId: schema.themeInstalls.themeId });
    if (inserted.length === 0) return;
    await tx
      .update(schema.themes)
      .set({ installCount: sql`${schema.themes.installCount} + 1` })
      .where(eq(schema.themes.id, themeId));
  });

  const updated = await rowOf(themeId);
  const theme = (updated && toTheme(updated)) ?? notFound();
  // To its owner too: they see the counter go up in their library without reloading.
  await announce(row.theme.ownerId, theme);
  return announce(userId, theme);
}

/** Removing it from your library. If you had it applied, you go back to Klang's. */
export async function uninstallTheme(userId: bigint, themeId: bigint): Promise<void> {
  const removed = await db.transaction(async (tx) => {
    const rows = await tx
      .delete(schema.themeInstalls)
      .where(
        and(eq(schema.themeInstalls.userId, userId), eq(schema.themeInstalls.themeId, themeId)),
      )
      .returning({ themeId: schema.themeInstalls.themeId });
    if (rows.length > 0) {
      await tx
        .update(schema.themes)
        .set({ installCount: sql`greatest(${schema.themes.installCount} - 1, 0)` })
        .where(eq(schema.themes.id, themeId));
    }
    return rows.length;
  });
  if (removed === 0) return;

  await publishToUser(userId, GatewayEvent.USER_THEME_DELETE, { themeId: themeId.toString() });
  // And to its owner, with the counter already decreased.
  const row = await rowOf(themeId);
  const theme = row && toTheme(row);
  if (row && theme) await announce(row.theme.ownerId, theme);
  const [settings] = await db
    .update(schema.userSettings)
    .set({ themeId: null })
    .where(and(eq(schema.userSettings.userId, userId), eq(schema.userSettings.themeId, themeId)))
    .returning();
  if (settings)
    await publishToUser(userId, GatewayEvent.USER_SETTINGS_UPDATE, toUserSettings(settings));
}

/** Whether someone can apply this theme: it's theirs or they have it installed. */
export async function canApplyTheme(userId: bigint, themeId: bigint): Promise<boolean> {
  const [row] = await db
    .select({ ownerId: schema.themes.ownerId })
    .from(schema.themes)
    .where(eq(schema.themes.id, themeId))
    .limit(1);
  if (!row) return false;
  return row.ownerId === userId || isInstalled(userId, themeId);
}

/**
 * When purging an account (delete-account.ts): their installs (subtracting them from each
 * theme) and their themes, which go for everyone. The purge deletes the images with the
 * whole folder.
 */
export async function deleteThemesOf(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  userId: bigint,
): Promise<void> {
  const theirs = await tx
    .delete(schema.themeInstalls)
    .where(eq(schema.themeInstalls.userId, userId))
    .returning({ themeId: schema.themeInstalls.themeId });
  if (theirs.length > 0) {
    await tx
      .update(schema.themes)
      .set({ installCount: sql`greatest(${schema.themes.installCount} - 1, 0)` })
      .where(
        inArray(
          schema.themes.id,
          theirs.map((s) => s.themeId),
        ),
      );
  }
  await tx.delete(schema.themes).where(eq(schema.themes.ownerId, userId));
}
