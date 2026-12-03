import { and, eq, isNull, schema } from '@klang/db';
import {
  KLANG_COLORS,
  ErrorCode,
  generate,
  type ThemeData,
  type MyThemes,
  type ThemesPage,
  type Theme,
  type UserSettingsPayload,
} from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * Themes against the real API (the one in `.env`): who can create, edit and publish (Plus
 * and Pro, checked on the server), that a theme is data and nothing more, who sees which,
 * installing and removing, setting it in the settings, and what happens when losing the
 * plan or deleting it.
 *
 * Needs the infrastructure and the API running. Plans are granted the way staff grant them
 * (`plan_grants`), written directly into the database.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);
const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

interface User {
  readonly cookie: string;
  readonly id: string;
}

interface WithError {
  readonly code?: number;
  readonly details?: Record<string, unknown>;
}

const DATA: ThemeData = {
  version: 1,
  base: 'dark',
  colors: { ...KLANG_COLORS.dark, accent: '#e0457b' },
  gradient: { angle: 135, colors: ['#0b0b0e', '#1d1030'] },
  background: null,
};

/**
 * The same one with the Spanish names only, as 0.0.20 sent and stored it. 0.0.21 still accepted
 * and read it; since 0.0.22 it's an unknown shape (migration 0063 converted the stored ones).
 */
const OLD_DATA = {
  version: 1,
  base: 'dark',
  colores: DATA.colors,
  degradado: { angulo: 135, colores: ['#0b0b0e', '#1d1030'] },
  fondo: null, // spanish-ok: a theme in Spanish, as 0.0.20 stores it
};

async function createUser(registered = true): Promise<User> {
  const signUp = await fetch(`${API}/api/auth/sign-in/anonymous`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json' },
    body: '{}',
  });
  if (!signUp.ok) throw new Error(`Could not create the user (HTTP ${String(signUp.status)}).`);
  const cookie = signUp.headers
    .getSetCookie()
    .map((value) => value.split(';')[0])
    .join('; ');
  const me = (await (await fetch(`${API}/api/v1/users/@me`, { headers: { cookie } })).json()) as {
    id: string;
  };
  if (!registered) return { cookie, id: me.id };
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `t${suffix}`,
      displayName: 'Temas',
      email: `t${suffix}@ejemplo.com`,
      password: 'una-contraseña-larga',
    }),
  });
  if (!registration.ok) {
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  }
  return { cookie, id: me.id };
}

function as(user: User) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the shape of the response, as in banners.test
  return async <T = WithError>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...WEB,
        cookie: user.cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

async function grantPlan(user: User, plan: 'plus' | 'pro'): Promise<void> {
  await db.insert(schema.planGrants).values({
    id: generate(),
    userId: BigInt(user.id),
    plan,
    reason: 'temas.test',
    createdBy: BigInt(user.id),
  });
}

async function revokePlan(user: User): Promise<void> {
  await db
    .update(schema.planGrants)
    .set({ endedAt: new Date() })
    .where(and(eq(schema.planGrants.userId, BigInt(user.id)), isNull(schema.planGrants.endedAt)));
}

describe('themes', () => {
  let ana: User;
  let beto: User;
  let byAna: ReturnType<typeof as>;
  let byBeto: ReturnType<typeof as>;

  beforeAll(async () => {
    [ana, beto] = await Promise.all([createUser(), createUser()]);
    byAna = as(ana);
    byBeto = as(beto);
  }, 30_000);

  afterAll(async () => {
    await sql.end();
    valkey.disconnect();
  });

  it('without a plan none is created: the server says so, not the button', async () => {
    const created = await byBeto('POST', '/api/v1/themes', { name: 'Noche', data: DATA });
    expect(created.status).toBe(403);
    expect(created.body.code).toBe(ErrorCode.PLAN_LIMIT_REACHED);

    const anonymous = as(await createUser(false));
    expect((await anonymous('POST', '/api/v1/themes', { name: 'Noche', data: DATA })).status).toBe(
      403,
    );
    // Nor can a background image be uploaded.
    const background = await byBeto('POST', '/api/v1/themes/backgrounds', {
      format: 'png',
      size: PNG.length,
    });
    expect(background.status).toBe(403);
  });

  describe('with Plus', () => {
    let theme: Theme;

    beforeAll(async () => {
      await grantPlan(ana, 'plus');
    });

    it('is created, shows in her library and nobody else sees it while it is private', async () => {
      const created = await byAna<Theme>('POST', '/api/v1/themes', { name: ' Noche ', data: DATA });
      expect(created.status).toBe(201);
      theme = created.body;
      expect(theme).toMatchObject({ name: 'Noche', published: false, installCount: 0 });
      expect(theme.author.id).toBe(ana.id);
      expect(theme.data.colors.accent).toBe('#e0457b');

      const mine = await byAna<MyThemes>('GET', '/api/v1/users/@me/themes');
      expect(mine.body.own.map((t) => t.id)).toContain(theme.id);

      const foreign = await byBeto('GET', `/api/v1/themes/${theme.id}`);
      expect(foreign.status).toBe(404);
      expect(foreign.body.code).toBe(ErrorCode.UNKNOWN_THEME);
      expect((await byBeto('PUT', `/api/v1/users/@me/themes/${theme.id}`)).status).toBe(404);
    });

    it('travels and is stored with the English names only', async () => {
      const sent = await byAna<Theme>('POST', '/api/v1/themes', { name: 'Nueva', data: DATA });
      expect(sent.status).toBe(201);
      try {
        expect(sent.body.data).toEqual(DATA);
        const one = await byAna<Theme>('GET', `/api/v1/themes/${sent.body.id}`);
        expect(one.body.data).toEqual(DATA);
        const mine = await byAna<MyThemes>('GET', '/api/v1/users/@me/themes');
        expect(mine.body.own.find((t) => t.id === sent.body.id)?.data).toEqual(DATA);
        const [row] = await db
          .select({ data: schema.themes.data })
          .from(schema.themes)
          .where(eq(schema.themes.id, BigInt(sent.body.id)))
          .limit(1);
        expect(row?.data).toEqual(DATA);
      } finally {
        await byAna('DELETE', `/api/v1/themes/${sent.body.id}`);
      }
    });

    it('with the Spanish names only (as 0.0.20 sent it) it is no longer accepted', async () => {
      const sent = await byAna<Theme>('POST', '/api/v1/themes', { name: 'Vieja', data: OLD_DATA });
      expect(sent.status).toBe(400);
    });

    it('a row left in Spanish is not handed out (the schema, as for any stored row that fails it)', async () => {
      const id = generate();
      await db
        .insert(schema.themes)
        .values({ id, ownerId: BigInt(ana.id), name: 'De la 0.0.20', data: OLD_DATA });
      try {
        const one = await byAna<Theme>('GET', `/api/v1/themes/${id.toString()}`);
        expect(one.status).toBe(404);
      } finally {
        await db.delete(schema.themes).where(eq(schema.themes.id, id));
      }
    });

    it('a theme is data: no CSS, no extra keys, no weird colors, no unreadable text', async () => {
      for (const data of [
        { ...DATA, css: 'body { display: none }' },
        { ...DATA, colors: { ...DATA.colors, accent: 'red; background: url(x)' } },
        { ...DATA, colors: { ...DATA.colors, textPrimary: '#101010' } },
        { ...DATA, gradient: { angle: 90, colors: ['#000000'] } },
        {
          ...DATA,
          background: { url: 'https://example.com/x.png") , url(y', visibility: 30, blur: 0 },
        },
      ]) {
        const created = await byAna('POST', '/api/v1/themes', { name: 'Malo', data });
        expect(created.status).toBe(400);
      }
    });

    it('the background image has to be an upload of her own, confirmed and still', async () => {
      // An outside URL, even with a good shape, no.
      const outside = await byAna('POST', '/api/v1/themes', {
        name: 'Fuera',
        data: {
          ...DATA,
          background: { url: 'https://example.com/temas/1/2.png', visibility: 30, blur: 0 },
        },
      });
      expect(outside.status).toBe(400);

      // A GIF disguised as a PNG is rejected on confirm: the file is inspected.
      const gif = await byAna<{ uploadUrl: string; key: string }>(
        'POST',
        '/api/v1/themes/backgrounds',
        { format: 'png', size: GIF.length },
      );
      expect(gif.status).toBe(200);
      await fetch(gif.body.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'image/png' },
        body: new Uint8Array(GIF),
      });
      expect((await byAna('PUT', '/api/v1/themes/backgrounds', { key: gif.body.key })).status).toBe(
        403,
      );

      const requested = await byAna<{ uploadUrl: string; key: string }>(
        'POST',
        '/api/v1/themes/backgrounds',
        { format: 'png', size: PNG.length },
      );
      expect(requested.body.key.startsWith(`pending/temas/${ana.id}/`)).toBe(true);
      await fetch(requested.body.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': 'image/png' },
        body: new Uint8Array(PNG),
      });
      const upload = await byAna<{ url: string }>('PUT', '/api/v1/themes/backgrounds', {
        key: requested.body.key,
      });
      expect(upload.status).toBe(200);
      expect(upload.body.url).toMatch(new RegExp(`/temas/${ana.id}/\\d+\\.png$`));

      const withBackground = await byAna<Theme>('PATCH', `/api/v1/themes/${theme.id}`, {
        data: { ...DATA, background: { url: upload.body.url, visibility: 40, blur: 8 } },
      });
      expect(withBackground.status).toBe(200);
      expect(withBackground.body.data.background?.url).toBe(upload.body.url);

      // Someone else's is not valid either: Beto can't use Ana's background in one of his.
      await grantPlan(beto, 'plus');
      const borrowed = await byBeto('POST', '/api/v1/themes', {
        name: 'Prestado',
        data: { ...DATA, background: { url: upload.body.url, visibility: 40, blur: 0 } },
      });
      expect(borrowed.status).toBe(400);
      await revokePlan(beto);
    });

    it('only its owner edits, publishes or deletes it', async () => {
      expect((await byBeto('PATCH', `/api/v1/themes/${theme.id}`, { name: 'Mío' })).status).toBe(
        404,
      );
      expect((await byBeto('PUT', `/api/v1/themes/${theme.id}/publication`)).status).toBe(404);
      expect((await byBeto('DELETE', `/api/v1/themes/${theme.id}`)).status).toBe(404);
    });

    it('published: seen through its link, shown in the gallery and installed with your account', async () => {
      const published = await byAna<Theme>('PUT', `/api/v1/themes/${theme.id}/publication`);
      expect(published.status).toBe(200);
      expect(published.body.published).toBe(true);

      const seen = await byBeto<Theme>('GET', `/api/v1/themes/${theme.id}`);
      expect(seen.status).toBe(200);
      expect(seen.body.author.id).toBe(ana.id);

      const gallery = await byBeto<ThemesPage>('GET', '/api/v1/themes?limit=50');
      expect(gallery.body.themes.map((t) => t.id)).toContain(theme.id);
      // By cursor: those before this one don't include it.
      const before = await byBeto<ThemesPage>('GET', `/api/v1/themes?before=${theme.id}`);
      expect(before.body.themes.map((t) => t.id)).not.toContain(theme.id);

      const installed = await byBeto<Theme>('PUT', `/api/v1/users/@me/themes/${theme.id}`);
      expect(installed.status).toBe(200);
      expect(installed.body.installCount).toBe(1);
      // Again doesn't count twice.
      const again = await byBeto<Theme>('PUT', `/api/v1/users/@me/themes/${theme.id}`);
      expect(again.body.installCount).toBe(1);
      const his = await byBeto<MyThemes>('GET', '/api/v1/users/@me/themes');
      expect(his.body.installed.map((t) => t.id)).toEqual([theme.id]);
    });

    it('in the settings: one at a time, and only one of yours or installed', async () => {
      const set = await byBeto<UserSettingsPayload>('PATCH', '/api/v1/users/@me/settings', {
        themeId: theme.id,
      });
      expect(set.status).toBe(200);
      expect(set.body).toMatchObject({ themeId: theme.id, themePreset: null });

      const ours = await byBeto<UserSettingsPayload>('PATCH', '/api/v1/users/@me/settings', {
        themePreset: 'midnight',
      });
      expect(ours.body).toMatchObject({ themeId: null, themePreset: 'midnight' });

      expect(
        (
          await byBeto('PATCH', '/api/v1/users/@me/settings', {
            themeId: theme.id,
            themePreset: 'oled',
          })
        ).status,
      ).toBe(400);
      expect(
        (await byBeto('PATCH', '/api/v1/users/@me/settings', { themePreset: 'inventado' })).status,
      ).toBe(400);

      // One you don't have, no, even if you know its id.
      const other = await byAna<Theme>('POST', '/api/v1/themes', { name: 'Privado', data: DATA });
      const foreign = await byBeto('PATCH', '/api/v1/users/@me/settings', {
        themeId: other.body.id,
      });
      expect(foreign.status).toBe(404);

      // The free stuff: accent, font and corners, with their limits.
      const settings = await byBeto<UserSettingsPayload>('PATCH', '/api/v1/users/@me/settings', {
        uiAccent: 0x3ba5ff,
        fontScale: 115,
        cornerRadius: 50,
      });
      expect(settings.body).toMatchObject({ uiAccent: 0x3ba5ff, fontScale: 115, cornerRadius: 50 });
      for (const bad of [{ fontScale: 300 }, { fontScale: 112 }, { cornerRadius: -25 }]) {
        expect((await byBeto('PATCH', '/api/v1/users/@me/settings', bad)).status).toBe(400);
      }
    });

    it("removing it from the library puts Klang's back for whoever had it set", async () => {
      await byBeto('PATCH', '/api/v1/users/@me/settings', { themeId: theme.id });
      expect((await byBeto('DELETE', `/api/v1/users/@me/themes/${theme.id}`)).status).toBe(204);
      const settings = await byBeto<UserSettingsPayload>('GET', '/api/v1/users/@me/settings');
      expect(settings.body.themeId).toBeNull();
      const seen = await byAna<Theme>('GET', `/api/v1/themes/${theme.id}`);
      expect(seen.body.installCount).toBe(0);
    });

    it('when losing the plan: it can be used, unpublished and deleted, but not edited or published', async () => {
      await byBeto('PUT', `/api/v1/users/@me/themes/${theme.id}`);
      await revokePlan(ana);

      expect(
        (await byAna('PATCH', `/api/v1/themes/${theme.id}`, { name: 'Otro nombre' })).body.code,
      ).toBe(ErrorCode.PLAN_LIMIT_REACHED);
      expect((await byAna('POST', '/api/v1/themes', { name: 'Nuevo', data: DATA })).status).toBe(
        403,
      );
      // It stays set for its owner and for whoever installed it.
      expect(
        (await byAna('PATCH', '/api/v1/users/@me/settings', { themeId: theme.id })).status,
      ).toBe(200);
      expect(
        (await byBeto('PATCH', '/api/v1/users/@me/settings', { themeId: theme.id })).status,
      ).toBe(200);

      const unpublished = await byAna<Theme>('DELETE', `/api/v1/themes/${theme.id}/publication`);
      expect(unpublished.body.published).toBe(false);
      expect((await byAna('PUT', `/api/v1/themes/${theme.id}/publication`)).status).toBe(403);
      // Unpublished, Beto keeps it because he already had it.
      expect((await byBeto('GET', `/api/v1/themes/${theme.id}`)).status).toBe(200);
    });

    it("deleting it is for everyone: whoever had it set gets Klang's back", async () => {
      expect((await byAna('DELETE', `/api/v1/themes/${theme.id}`)).status).toBe(204);
      expect((await byBeto('GET', `/api/v1/themes/${theme.id}`)).status).toBe(404);
      const settings = await byBeto<UserSettingsPayload>('GET', '/api/v1/users/@me/settings');
      expect(settings.body.themeId).toBeNull();
      const his = await byBeto<MyThemes>('GET', '/api/v1/users/@me/themes');
      expect(his.body.installed).toEqual([]);
    });
  });

  it('Plus has a cap of ten own themes', async () => {
    const carla = await createUser();
    const byCarla = as(carla);
    await grantPlan(carla, 'plus');
    for (let i = 0; i < 10; i++) {
      expect(
        (await byCarla('POST', '/api/v1/themes', { name: `T${String(i)}`, data: DATA })).status,
      ).toBe(201);
    }
    const eleventh = await byCarla('POST', '/api/v1/themes', { name: 'T10', data: DATA });
    expect(eleventh.status).toBe(403);
    expect(eleventh.body.code).toBe(ErrorCode.THEME_LIMIT_REACHED);
  }, 30_000);
});
