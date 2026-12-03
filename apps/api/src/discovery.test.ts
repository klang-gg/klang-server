import { and, asc, desc, eq, inArray, isNotNull, schema } from '@klang/db';
import {
  ErrorCode,
  DISCOVERY_MAX_FEATURED,
  Permission,
  generate,
  type AdminServerDetail,
  type AdminServerRow,
  type DiscoverySettings,
  type DiscoveryPage,
} from '@klang/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * Discovery against the real API (the one in `.env`; docs/02, discovery; docs/09).
 *
 * What matters is who shows up and who doesn't (minimum members, hidden, adults only,
 * suspended, turned off), that the setting can only be changed by whoever manages the
 * server, that joining without an invite only works for what shows up, and the staff
 * side: hiding (anyone on the staff, with a reason) and featuring (admins only), with
 * their audit log.
 *
 * The servers in the list are inserted into the database by hand (with their own prefix
 * in the name so they don't mix with others), because creating servers through the API
 * has a limit of five a day per person; the ones that must be managed or joined are
 * created through the API, as in the app. Needs the infrastructure and the API running.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const PANEL = { origin: process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174' };
const PREFIX = `desc${Date.now().toString(36)}`;

/**
 * What the test puts in the database, to remove it at the end: the servers (with their
 * stuff in cascade), their reports and who was made staff. A featured server left behind
 * would take up room among the landing's featured ones in later tests.
 */
const createdServers: bigint[] = [];
const createdStaff: bigint[] = [];

/**
 * A featured date earlier than any other: the featured ones go from oldest to newest and
 * only the first `DISCOVERY_MAX_FEATURED` show up, so whatever is already featured in the
 * database (other tests, development data) doesn't push out the test's one.
 */
async function beforeTheFeatured(): Promise<Date> {
  const [first] = await db
    .select({ at: schema.guilds.discoveryFeaturedAt })
    .from(schema.guilds)
    .where(isNotNull(schema.guilds.discoveryFeaturedAt))
    .orderBy(asc(schema.guilds.discoveryFeaturedAt))
    .limit(1);
  return new Date((first?.at ?? new Date()).getTime() - 60_000);
}

interface User {
  readonly cookie: string;
  readonly id: string;
}

interface WithError {
  readonly code?: number;
}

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
  if (registered) {
    const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
      method: 'POST',
      headers: { ...WEB, 'content-type': 'application/json', cookie },
      body: JSON.stringify({
        username: `d${suffix}`,
        displayName: 'Persona',
        email: `d${suffix}@ejemplo.com`,
        password: 'una-contraseña-larga',
      }),
    });
    if (!registration.ok) {
      throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
    }
  }
  return { cookie, id: me.id };
}

function actingAs(user: User | null, origin: { origin: string } = WEB) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response shape, as in billing.test
  return async <T = WithError>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...origin,
        'content-type': 'application/json',
        ...(user ? { cookie: user.cookie } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      body: (text === '' ? null : JSON.parse(text)) as T,
    };
  };
}

async function makeStaff(role: 'moderator' | 'admin'): Promise<User> {
  const person = await createUser();
  await db.insert(schema.staffMembers).values({ userId: BigInt(person.id), role });
  createdStaff.push(BigInt(person.id));
  await db
    .update(schema.users)
    .set({ twoFactorEnabled: true })
    .where(eq(schema.users.id, BigInt(person.id)));
  // And the session, as signing in with the code leaves it: the panel asks for both (staff.ts).
  await db
    .update(schema.sessions)
    .set({ twoFactorVerifiedAt: new Date() })
    .where(eq(schema.sessions.userId, BigInt(person.id)));
  return person;
}

/** What goes into the database changes who shows up: the cached list is no longer valid. */
async function forget(): Promise<void> {
  await valkey.incr('discovery:generation');
}

/** A server for the list, inserted by hand: it shows up unless told otherwise. */
async function serverInTheDatabase(
  name: string,
  extra: Partial<typeof schema.guilds.$inferInsert> = {},
): Promise<string> {
  const id = generate();
  await db.insert(schema.guilds).values({
    id,
    type: 'server',
    name: `${PREFIX} ${name}`,
    memberCount: 12,
    discoverable: true,
    discoveryDescription: `La descripción de ${name}.`,
    discoveryCategory: 'music',
    discoveryTags: [],
    ...extra,
  });
  createdServers.push(id);
  return id.toString();
}

const list = (query: Record<string, string>) =>
  actingAs(null)<DiscoveryPage>(
    'GET',
    `/api/v1/discovery/guilds?${new URLSearchParams(query).toString()}`,
  );

const ids = (page: DiscoveryPage) => page.guilds.map((g) => g.id);

const SETTING = {
  enabled: true,
  description: 'Un sitio para hablar de sintetizadores.',
  category: 'music',
  tags: ['synth'],
} as const;

describe('Discovery', () => {
  let owner: User;
  let asOwner: ReturnType<typeof actingAs>;
  let server: string;

  beforeAll(async () => {
    owner = await createUser();
    asOwner = actingAs(owner);
    const created = await asOwner<{ id: string }>('POST', '/api/v1/guilds', {
      name: `${PREFIX} de verdad`,
    });
    server = created.body.id;
    createdServers.push(BigInt(server));
  }, 30_000);

  afterAll(async () => {
    // Only what this test inserted (reports don't cascade with the server).
    if (createdServers.length > 0) {
      await db.delete(schema.reports).where(inArray(schema.reports.guildId, createdServers));
      await db.delete(schema.guilds).where(inArray(schema.guilds.id, createdServers));
    }
    if (createdStaff.length > 0) {
      await db.delete(schema.staffMembers).where(inArray(schema.staffMembers.userId, createdStaff));
    }
    await forget();
    await sql.end();
    valkey.disconnect();
  });

  describe('the setting: only whoever manages the server', () => {
    it("without being inside, the server doesn't exist", async () => {
      const outsider = actingAs(await createUser(false));
      const view = await outsider('GET', `/api/v1/guilds/${server}/discovery`);
      expect(view.status).toBe(404);
      const change = await outsider('PATCH', `/api/v1/guilds/${server}/discovery`, SETTING);
      expect(change.status).toBe(404);
    });

    it('inside and without MANAGE_GUILD, no', async () => {
      const ana = await createUser();
      await db
        .insert(schema.guildMembers)
        .values({ guildId: BigInt(server), userId: BigInt(ana.id) });
      const asAna = actingAs(ana);
      expect((await asAna('GET', `/api/v1/guilds/${server}/discovery`)).status).toBe(403);
      const change = await asAna('PATCH', `/api/v1/guilds/${server}/discovery`, SETTING);
      expect(change.status).toBe(403);
      expect(change.body.code).toBe(ErrorCode.MISSING_PERMISSIONS);

      // With a role that grants it, yes.
      const role = await asOwner<{ id: string }>('POST', `/api/v1/guilds/${server}/roles`, {
        name: 'Gestión',
        permissions: Permission.MANAGE_GUILD.toString(),
      });
      expect(role.status).toBe(201);
      const given = await asOwner(
        'PUT',
        `/api/v1/guilds/${server}/members/${ana.id}/roles/${role.body.id}`,
      );
      expect(given.status).toBe(204);
      expect((await asAna('GET', `/api/v1/guilds/${server}/discovery`)).status).toBe(200);
    });

    it('turning it on requires a description and a category, and validates the tags', async () => {
      const withNothing = await asOwner('PATCH', `/api/v1/guilds/${server}/discovery`, {
        ...SETTING,
        description: null,
      });
      expect(withNothing.status).toBe(400);
      const badTags = await asOwner('PATCH', `/api/v1/guilds/${server}/discovery`, {
        ...SETTING,
        tags: ['<b>'],
      });
      expect(badTags.status).toBe(400);
    });

    it("with fewer than 10 members it's saved and says why it doesn't show up", async () => {
      const saved = await asOwner<DiscoverySettings>(
        'PATCH',
        `/api/v1/guilds/${server}/discovery`,
        SETTING,
      );
      expect(saved.status).toBe(200);
      expect(saved.body).toMatchObject({
        enabled: true,
        category: 'music',
        tags: ['synth'],
        visible: false,
        reason: 'tooFewMembers',
        minMembers: 10,
      });
      expect(ids((await list({ q: PREFIX })).body)).not.toContain(server);

      // It stays in its audit log.
      const [row] = await db
        .select()
        .from(schema.auditLogs)
        .where(eq(schema.auditLogs.guildId, BigInt(server)))
        .orderBy(desc(schema.auditLogs.id))
        .limit(1);
      expect(row?.action).toBe('guild_update');
    });

    it('on reaching 10 it shows up on its own, and on dropping it stops showing up without losing anything', async () => {
      await db
        .update(schema.guilds)
        .set({ memberCount: 10 })
        .where(eq(schema.guilds.id, BigInt(server)));
      await forget();
      expect(ids((await list({ q: PREFIX })).body)).toContain(server);

      await db
        .update(schema.guilds)
        .set({ memberCount: 9 })
        .where(eq(schema.guilds.id, BigInt(server)));
      await forget();
      expect(ids((await list({ q: PREFIX })).body)).not.toContain(server);
      const setting = await asOwner<DiscoverySettings>('GET', `/api/v1/guilds/${server}/discovery`);
      expect(setting.body).toMatchObject({ enabled: true, description: SETTING.description });
      await db
        .update(schema.guilds)
        .set({ memberCount: 12 })
        .where(eq(schema.guilds.id, BigInt(server)));
      await forget();
    });

    it("guests don't count towards the 10, and whoever creates an account does", async () => {
      // 12 in total, but 3 are guests: 9 with an account, and it doesn't show up.
      const guests = await Promise.all([1, 2, 3].map(() => createUser(false)));
      await db
        .insert(schema.guildMembers)
        .values(guests.map((i) => ({ guildId: BigInt(server), userId: BigInt(i.id) })));
      try {
        await db
          .update(schema.guilds)
          .set({ memberCount: 12 })
          .where(eq(schema.guilds.id, BigInt(server)));
        await forget();
        expect(ids((await list({ q: PREFIX })).body)).not.toContain(server);
        const setting = await asOwner<DiscoverySettings>(
          'GET',
          `/api/v1/guilds/${server}/discovery`,
        );
        expect(setting.body).toMatchObject({
          memberCount: 12,
          registeredMemberCount: 9,
          visible: false,
          reason: 'tooFewMembers',
        });
        // Nor can anyone join without an invite: it's the same condition.
        const bea = actingAs(await createUser(false));
        expect((await bea('PUT', `/api/v1/guilds/${server}/members/@me`)).status).toBe(404);

        // One of them creates an account: 10 with an account, and it shows up.
        const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
        const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
          method: 'POST',
          headers: {
            ...WEB,
            'content-type': 'application/json',
            cookie: guests[0]?.cookie ?? '',
          },
          body: JSON.stringify({
            username: `d${suffix}`,
            displayName: 'Persona',
            email: `d${suffix}@ejemplo.com`,
            password: 'una-contraseña-larga',
          }),
        });
        expect(registration.ok).toBe(true);
        await forget();
        expect(ids((await list({ q: PREFIX })).body)).toContain(server);
      } finally {
        await db.delete(schema.guildMembers).where(
          and(
            eq(schema.guildMembers.guildId, BigInt(server)),
            inArray(
              schema.guildMembers.userId,
              guests.map((i) => BigInt(i.id)),
            ),
          ),
        );
        await db
          .update(schema.guilds)
          .set({ memberCount: 12 })
          .where(eq(schema.guilds.id, BigInt(server)));
        await forget();
      }
    }, 30_000);

    it("bots don't count towards the 10 either (docs/09, the 0.0.25 review)", async () => {
      // 10 in total, but 2 are bots (an application's user, 0.0.25): 8 people, it doesn't show up.
      const bots = [generate(), generate()];
      await db.insert(schema.users).values(
        bots.map((id) => ({
          id,
          username: `discobot_${id.toString(36)}`,
          displayName: 'Disco bot',
          email: `${id.toString()}@bots.invalid`,
          bot: true,
        })),
      );
      await db
        .insert(schema.guildMembers)
        .values(bots.map((userId) => ({ guildId: BigInt(server), userId })));
      try {
        await db
          .update(schema.guilds)
          .set({ memberCount: 10 })
          .where(eq(schema.guilds.id, BigInt(server)));
        await forget();
        expect(ids((await list({ q: PREFIX })).body)).not.toContain(server);
        const setting = await asOwner<DiscoverySettings>(
          'GET',
          `/api/v1/guilds/${server}/discovery`,
        );
        expect(setting.body).toMatchObject({
          memberCount: 10,
          registeredMemberCount: 8,
          visible: false,
          reason: 'tooFewMembers',
        });
      } finally {
        await db
          .delete(schema.guildMembers)
          .where(
            and(
              eq(schema.guildMembers.guildId, BigInt(server)),
              inArray(schema.guildMembers.userId, bots),
            ),
          );
        await db.delete(schema.users).where(inArray(schema.users.id, bots));
        await db
          .update(schema.guilds)
          .set({ memberCount: 12 })
          .where(eq(schema.guilds.id, BigInt(server)));
        await forget();
      }
    });

    it("a group can't sign up", async () => {
      const group = generate();
      await db
        .insert(schema.guilds)
        .values({ id: group, type: 'group', ownerId: BigInt(owner.id) });
      createdServers.push(group);
      await db.insert(schema.guildMembers).values({ guildId: group, userId: BigInt(owner.id) });
      const attempt = await asOwner(
        'PATCH',
        `/api/v1/guilds/${group.toString()}/discovery`,
        SETTING,
      );
      expect(attempt.status).toBe(404);
    });
  });

  describe('the list', () => {
    it('is visible without an account, with its per-IP limit', async () => {
      const noAccount = await list({});
      expect(noAccount.status).toBe(200);
      expect(noAccount.headers.get('x-ratelimit-limit')).toBe('60');
      expect(noAccount.body).toHaveProperty('featured');
    });

    it('left out: turned off, hidden, adults only, suspended and without a description', async () => {
      const shown = await serverInTheDatabase('sale');
      const off = await serverInTheDatabase('apagado', { discoverable: false });
      const hidden = await serverInTheDatabase('oculto', { discoveryHiddenAt: new Date() });
      const noDescription = await serverInTheDatabase('sin descripción', {
        discoveryDescription: null,
      });
      const adults = await serverInTheDatabase('adultos');
      await db.insert(schema.channels).values({
        id: generate(),
        guildId: BigInt(adults),
        type: 'text',
        name: 'solo-adultos',
        nsfw: true,
      });
      const suspended = await serverInTheDatabase('suspendido');
      const staff = await makeStaff('admin');
      await db.insert(schema.platformSanctions).values({
        id: generate(),
        guildId: BigInt(suspended),
        type: 'guild_suspension',
        reason: 'Prueba',
        createdBy: BigInt(staff.id),
      });
      await forget();

      const seen = ids((await list({ q: PREFIX })).body);
      expect(seen).toContain(shown);
      for (const leftOut of [off, hidden, noDescription, adults, suspended]) {
        expect(seen).not.toContain(leftOut);
      }
    });

    it('searches by name and by whole tag, and filters by category', async () => {
      const games = await serverInTheDatabase('Speedrun', {
        discoveryCategory: 'gaming',
        discoveryTags: ['retro'],
      });
      await forget();
      expect(ids((await list({ q: `${PREFIX} speed` })).body)).toEqual([games]);
      expect(ids((await list({ q: 'retro' })).body)).toContain(games);
      const ofGames = (await list({ q: PREFIX, category: 'gaming' })).body;
      expect(ids(ofGames)).toEqual([games]);
      expect(ofGames.guilds[0]).toMatchObject({
        name: `${PREFIX} Speedrun`,
        category: 'gaming',
        tags: ['retro'],
        memberCount: 12,
        onlineCount: 0,
        featured: false,
        bannerUrl: null,
      });
      // LIKE wildcards aren't wildcards.
      expect(ids((await list({ q: `${PREFIX}%` })).body)).toEqual([]);
    });

    it('paginates by cursor, by members and by activity', async () => {
      // Another prefix: with the usual one, these 26 would fill the other searches.
      const other = `pag${PREFIX.slice(4)}`;
      const created: string[] = [];
      for (let i = 0; i < 26; i++) {
        const id = generate();
        await db.insert(schema.guilds).values({
          id,
          type: 'server',
          name: `${other} ${String(i)}`,
          memberCount: 10 + i,
          discoverable: true,
          discoveryDescription: 'Para probar las páginas.',
          discoveryCategory: 'community',
        });
        created.push(id.toString());
        createdServers.push(id);
      }
      // Activity, the opposite of members: the one with fewest people is the most active.
      for (const [i, id] of created.entries()) {
        await db.insert(schema.channels).values({
          id: generate(),
          guildId: BigInt(id),
          type: 'text',
          name: 'general',
          lastMessageId: BigInt(1000 - i),
        });
      }
      await forget();

      const first = (await list({ q: other })).body;
      expect(first.guilds).toHaveLength(24);
      expect(first.guilds[0]?.memberCount).toBe(35);
      expect(first.nextCursor).not.toBeNull();
      const second = (await list({ q: other, cursor: first.nextCursor ?? '' })).body;
      expect(second.guilds.map((g) => g.memberCount)).toEqual([11, 10]);
      expect(second.nextCursor).toBeNull();

      const byActivity = (await list({ q: other, sort: 'activity' })).body;
      expect(byActivity.guilds[0]?.id).toBe(created[0]);
      const rest = (await list({ q: other, sort: 'activity', cursor: byActivity.nextCursor ?? '' }))
        .body;
      expect(rest.guilds.map((g) => g.id)).toEqual([created[24], created[25]]);
    });

    it('without filters, the featured ones go on top apart, even with fewer than 10', async () => {
      // Featured before any other in the database: the first one on top, whatever else
      // is already featured (the eight oldest show up).
      const featured = await serverInTheDatabase('destacado', {
        memberCount: 3,
        discoveryFeaturedAt: await beforeTheFeatured(),
      });
      await forget();
      const front = (await list({})).body;
      expect(front.featured[0]?.id).toBe(featured);
      expect(front.featured.find((g) => g.id === featured)?.featured).toBe(true);
      expect(ids(front)).not.toContain(featured);
      // When searching, it goes with the rest.
      expect(ids((await list({ q: `${PREFIX} destacado` })).body)).toEqual([featured]);
      expect((await list({ q: PREFIX })).body.featured).toEqual([]);
    });

    it('a featured one that no longer fits on top shows up in the list, not nowhere', async () => {
      // One more than fit, all before any other in the database: the first eight fill the
      // top and the ninth has to show up in the list. With so many members, the first of
      // the list by members.
      const before = await beforeTheFeatured();
      const featured: string[] = [];
      for (let i = 0; i <= DISCOVERY_MAX_FEATURED; i++) {
        featured.push(
          await serverInTheDatabase(`destacado ${String(i)}`, {
            memberCount: 1_000_000 - i,
            discoveryFeaturedAt: new Date(before.getTime() - (DISCOVERY_MAX_FEATURED - i) * 60_000),
          }),
        );
      }
      await forget();
      const top = featured.slice(0, DISCOVERY_MAX_FEATURED);
      const ninth = featured[DISCOVERY_MAX_FEATURED];

      const front = (await list({ sort: 'members' })).body;
      expect(front.featured.map((g) => g.id)).toEqual(top);
      expect(ids(front)[0]).toBe(ninth);
      for (const id of top) expect(ids(front)).not.toContain(id);

      // And in the following pages (if any), the top ones aren't repeated either.
      if (front.nextCursor !== null) {
        const second = (await list({ sort: 'members', cursor: front.nextCursor })).body;
        expect(second.featured).toEqual([]);
        for (const id of top) expect(ids(second)).not.toContain(id);
      }
    });
  });

  describe('joining without an invite', () => {
    it('only what shows up, once, and never with a ban', async () => {
      const bea = await createUser(false);
      const asBea = actingAs(bea);
      const notShown = await serverInTheDatabase('no sale', { discoverable: false });
      expect((await asBea('PUT', `/api/v1/guilds/${notShown}/members/@me`)).status).toBe(404);

      // Without a session, nothing.
      expect((await actingAs(null)('PUT', `/api/v1/guilds/${server}/members/@me`)).status).toBe(
        401,
      );

      const inside = await asBea<{ id: string }>('PUT', `/api/v1/guilds/${server}/members/@me`);
      expect(inside.status).toBe(200);
      expect(inside.body.id).toBe(server);
      const again = await asBea('PUT', `/api/v1/guilds/${server}/members/@me`);
      expect(again.status).toBe(200);
      const [member] = await db
        .select()
        .from(schema.guildMembers)
        .where(
          and(
            eq(schema.guildMembers.guildId, BigInt(server)),
            eq(schema.guildMembers.userId, BigInt(bea.id)),
          ),
        )
        .limit(1);
      expect(member).toBeDefined();

      const ban = await asOwner('PUT', `/api/v1/guilds/${server}/bans/${bea.id}`, {});
      expect(ban.status).toBe(204);
      const back = await asBea('PUT', `/api/v1/guilds/${server}/members/@me`);
      expect(back.status).toBe(403);
      expect(back.body.code).toBe(ErrorCode.MISSING_ACCESS);
    });

    it("what shows up can be reported without being inside, and what doesn't, can't", async () => {
      const carla = actingAs(await createUser(false));
      const shown = await carla('POST', '/api/v1/reports', {
        targetType: 'guild',
        guildId: server,
        reason: 'spam',
      });
      expect(shown.status).toBe(201);
      const [report] = await db
        .select()
        .from(schema.reports)
        .where(eq(schema.reports.guildId, BigInt(server)))
        .orderBy(desc(schema.reports.id))
        .limit(1);
      expect(report?.snapshot).toMatchObject({
        server: { discovery: { description: SETTING.description, tags: ['synth'] } },
      });

      const notShown = await serverInTheDatabase('privado', { discoverable: false });
      const rejected = await carla('POST', '/api/v1/reports', {
        targetType: 'guild',
        guildId: notShown,
        reason: 'spam',
      });
      expect(rejected.status).toBe(404);
    });
  });

  describe('the staff', () => {
    it('hiding: anyone on the staff, a decision with a reason and a log entry; nobody else', async () => {
      // From 0.0.22 it's a light decision with a notice to the owner (docs/18, point 2).
      const decision = { reasonCode: 'spam', internalNote: 'Spam in the description' };
      const outsider = await actingAs(owner, PANEL)(
        'POST',
        `/api/admin/v1/guilds/${server}/discovery/hide`,
        decision,
      );
      expect(outsider.status).toBe(403);

      const moderator = actingAs(await makeStaff('moderator'), PANEL);
      const noReason = await moderator('POST', `/api/admin/v1/guilds/${server}/discovery/hide`, {});
      expect(noReason.status).toBe(400);
      // The old body (free text) isn't a decision any more.
      const oldBody = await moderator('POST', `/api/admin/v1/guilds/${server}/discovery/hide`, {
        reason: 'Spam en la descripción',
      });
      expect(oldBody.status).toBe(400);
      const hidden = await moderator<{ decision: string }>(
        'POST',
        `/api/admin/v1/guilds/${server}/discovery/hide`,
        decision,
      );
      expect(hidden.status).toBe(201);
      const [made] = await db
        .select()
        .from(schema.platformSanctions)
        .where(eq(schema.platformSanctions.id, BigInt(hidden.body.decision)))
        .limit(1);
      expect(made).toMatchObject({ type: 'content_removal', reasonCode: 'spam' });
      expect(made?.facts).toMatchObject({ kind: 'discovery_listing' });
      // Already hidden: nothing is decided again.
      const again = await moderator(
        'POST',
        `/api/admin/v1/guilds/${server}/discovery/hide`,
        decision,
      );
      expect(again.status).toBe(204);
      expect(ids((await list({ q: PREFIX })).body)).not.toContain(server);
      const setting = await asOwner<DiscoverySettings>('GET', `/api/v1/guilds/${server}/discovery`);
      expect(setting.body).toMatchObject({ enabled: true, reason: 'hiddenByStaff' });

      const [entry] = await db
        .select()
        .from(schema.staffAuditLogs)
        .where(
          and(
            eq(schema.staffAuditLogs.action, 'discovery_hide'),
            eq(schema.staffAuditLogs.targetId, BigInt(server)),
          ),
        )
        .limit(1);
      expect(entry?.reason).toBe('Spam in the description');
      expect(entry?.details).toMatchObject({ decision: hidden.body.decision, reasonCode: 'spam' });

      // Withdrawn, nobody joins without an invite either.
      const dani = actingAs(await createUser(false));
      expect((await dani('PUT', `/api/v1/guilds/${server}/members/@me`)).status).toBe(404);

      const hiddenList = await moderator<{ items: AdminServerRow[] }>(
        'GET',
        '/api/admin/v1/guilds?discovery=hidden',
      );
      expect(hiddenList.body.items.map((s) => s.id)).toContain(server);

      const back = await moderator('POST', `/api/admin/v1/guilds/${server}/discovery/unhide`, {
        reason: 'Ya lo han cambiado',
      });
      expect(back.status).toBe(204);
      expect(ids((await list({ q: PREFIX })).body)).toContain(server);
      // Letting it back lifts its decision.
      const [lifted] = await db
        .select({ revokedAt: schema.platformSanctions.revokedAt })
        .from(schema.platformSanctions)
        .where(eq(schema.platformSanctions.id, BigInt(hidden.body.decision)))
        .limit(1);
      expect(lifted?.revokedAt).not.toBeNull();
    });

    it('featuring: admins only, and it shows up on top', async () => {
      const moderator = actingAs(await makeStaff('moderator'), PANEL);
      const cannot = await moderator(
        'POST',
        `/api/admin/v1/guilds/${server}/discovery/feature`,
        {},
      );
      expect(cannot.status).toBe(403);

      const admin = actingAs(await makeStaff('admin'), PANEL);
      const featured = await admin('POST', `/api/admin/v1/guilds/${server}/discovery/feature`, {});
      expect(featured.status).toBe(204);
      // Without waiting for the cache: the list already brings it featured.
      const viaSearch = () =>
        list({ q: PREFIX }).then((r) => r.body.guilds.find((g) => g.id === server));
      expect((await viaSearch())?.featured).toBe(true);

      const detail = await admin<AdminServerDetail>('GET', `/api/admin/v1/guilds/${server}`);
      expect(detail.body.discovery).toMatchObject({ enabled: true, visible: true, reason: null });
      expect(detail.body.discovery.featuredAt).not.toBeNull();

      // On top, on the front page. The API's feature dates it now, and only the eight oldest
      // featured ones show up: its date is moved earlier so that whatever is already
      // featured in the database doesn't push it out (the server belongs to the test).
      await db
        .update(schema.guilds)
        .set({ discoveryFeaturedAt: await beforeTheFeatured() })
        .where(eq(schema.guilds.id, BigInt(server)));
      await forget();
      expect((await list({})).body.featured[0]?.id).toBe(server);

      const removed = await admin('POST', `/api/admin/v1/guilds/${server}/discovery/unfeature`, {});
      expect(removed.status).toBe(204);
      expect((await viaSearch())?.featured).toBe(false);
      expect((await list({})).body.featured.map((g) => g.id)).not.toContain(server);
      const [entry] = await db
        .select()
        .from(schema.staffAuditLogs)
        .where(
          and(
            eq(schema.staffAuditLogs.action, 'discovery_unfeature'),
            eq(schema.staffAuditLogs.targetId, BigInt(server)),
          ),
        )
        .limit(1);
      expect(entry).toBeDefined();
    });
  });
});
