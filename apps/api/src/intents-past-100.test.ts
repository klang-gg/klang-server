import { and, desc, eq, inArray, schema } from '@klang/db';
import {
  ApplicationFlag,
  DEVELOPER_TERMS_VERSION,
  ErrorCode,
  VERIFIED_BOT_GUILD_LIMIT,
  generate,
  type AdminApplication,
  type AdminVerificationRequestPage,
  type Application,
  type ApplicationVerification,
  type CreatedApplication,
} from '@klang/shared';
import { botTokenCacheKey } from '@klang/shared/server-only';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { valkey } from './valkey.js';

/**
 * Verified bots past 100 servers (Klang 0.0.30; docs/12, 12.5), against
 * the real API of the `.env`: the install that takes a bot past 100 turns off its privileged
 * intents the staff hasn't reviewed (and tells the owner), the reviewed ones stay, the portal
 * can't turn one on again without the review (4114), and a verified bot asks for the review of
 * its intents alone, which the staff approves or rejects without touching the verification.
 * Unverified bots are as before (6133 at the 101st).
 *
 * The 99 servers are bare rows straight in the database, deleted at the end.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const ADMIN = { origin: process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174' };
const PASSWORD = 'a-long-enough-password';

const MEMBERS_LIMITED = ApplicationFlag.GATEWAY_GUILD_MEMBERS_LIMITED;
const CONTENT_LIMITED = ApplicationFlag.GATEWAY_MESSAGE_CONTENT_LIMITED;
const MEMBERS = ApplicationFlag.GATEWAY_GUILD_MEMBERS;
const CONTENT = ApplicationFlag.GATEWAY_MESSAGE_CONTENT;

interface User {
  readonly cookie: string;
  readonly id: string;
}
interface WithError {
  readonly code?: number;
  readonly details?: Record<string, unknown>;
}

async function createUser(): Promise<User> {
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
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `i${suffix}`,
      displayName: 'Intents',
      email: `i${suffix}@example.com`,
      password: PASSWORD,
    }),
  });
  if (!registration.ok)
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  return { cookie, id: me.id };
}

function as(user: { cookie: string }, origin: { origin: string } = WEB) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response's shape, as in app-verification.test
  return async <T = WithError>(method: string, path: string, body?: unknown) => {
    const response = await fetch(`${API}${path}`, {
      method,
      headers: {
        ...origin,
        cookie: user.cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: (text === '' ? null : JSON.parse(text)) as T };
  };
}

async function staffAdmin(): Promise<User> {
  const person = await createUser();
  const id = BigInt(person.id);
  await db.insert(schema.staffMembers).values({ userId: id, role: 'admin' });
  await db.update(schema.users).set({ twoFactorEnabled: true }).where(eq(schema.users.id, id));
  await db
    .update(schema.sessions)
    .set({ twoFactorVerifiedAt: new Date() })
    .where(eq(schema.sessions.userId, id));
  return person;
}

const PAGES = {
  privacyPolicyUrl: 'https://halo.example/privacy',
  termsOfServiceUrl: 'https://halo.example/terms',
};
const CONTENT_REASON = 'It reads commands written with a prefix, like !roll 2d6.';
const MEMBERS_REASON = 'It greets each newcomer by name in the welcome channel.';

async function bellOf(userId: string) {
  return db
    .select()
    .from(schema.notifications)
    .where(
      and(
        eq(schema.notifications.userId, BigInt(userId)),
        eq(schema.notifications.type, 'bot_beta_request'),
      ),
    )
    .orderBy(desc(schema.notifications.id))
    .limit(5);
}

async function flagsOf(applicationId: string): Promise<number> {
  const [row] = await db
    .select({ flags: schema.applications.flags })
    .from(schema.applications)
    .where(eq(schema.applications.id, BigInt(applicationId)))
    .limit(1);
  return row?.flags ?? -1;
}

describe('verified bots past 100 servers (0.0.30)', () => {
  let ana: User;
  let admin: User;
  let asAna: ReturnType<typeof as>;
  let asAdmin: ReturnType<typeof as>;
  /** Verified with MESSAGE_CONTENT reviewed; GUILD_MEMBERS only free (limited). */
  let halo: Application;
  /** Unverified, with both intents free. */
  let plain: Application;
  let first: string;
  let second: string;
  let third: string;
  const fillers: bigint[] = [];

  async function clearLimits(): Promise<void> {
    await valkey.del(
      ...[ana, admin].flatMap((u) => [
        `rl:global:${u.id}`,
        `rl:application-manage:${u.id}`,
        `rl:verification-request:${u.id}`,
        `rl:bot-install:${u.id}`,
      ]),
    );
  }

  const install = (application: Application, guildId: string) =>
    asAna('POST', '/api/v1/oauth2/authorize', {
      clientId: application.compatId,
      guildId,
      permissions: '0',
    });

  /** 99 bare servers with the bot in them: the next install is its 100th. */
  async function fill(application: Application): Promise<void> {
    const ids = Array.from({ length: 99 }, () => generate());
    fillers.push(...ids);
    await db
      .insert(schema.guilds)
      .values(ids.map((id) => ({ id, type: 'server' as const, name: 'Filler' })));
    await db
      .insert(schema.applicationInstallations)
      .values(ids.map((guildId) => ({ applicationId: BigInt(application.id), guildId })));
  }

  async function createApplication(name: string): Promise<Application> {
    const created = await asAna<CreatedApplication>('POST', '/api/v1/applications', { name });
    expect(created.status).toBe(201);
    const id = created.body.application.id;
    const patched = await asAna<Application>('PATCH', `/api/v1/applications/${id}`, {
      description: 'Rolls dice and greets people.',
      intents: { guildMembers: true, messageContent: true },
    });
    expect(patched.status).toBe(200);
    return patched.body;
  }

  beforeAll(async () => {
    [ana, admin] = await Promise.all([createUser(), staffAdmin()]);
    asAna = as(ana);
    asAdmin = as(admin, ADMIN);
    await db.insert(schema.botDevelopers).values({
      userId: BigInt(ana.id),
      termsVersion: DEVELOPER_TERMS_VERSION,
      termsAcceptedAt: new Date(),
    });
    await db
      .update(schema.users)
      .set({ emailVerified: true, twoFactorEnabled: true })
      .where(eq(schema.users.id, BigInt(ana.id)));
    await clearLimits();
    const guild = async (name: string) =>
      (await asAna<{ id: string }>('POST', '/api/v1/guilds', { name })).body.id;
    first = await guild('First');
    second = await guild('Second');
    third = await guild('Third');
    halo = await createApplication('Halo');
    plain = await createApplication('Plain');
  }, 60_000);

  beforeEach(clearLimits);

  afterAll(async () => {
    if (fillers.length > 0)
      await db.delete(schema.guilds).where(inArray(schema.guilds.id, fillers));
    await sql.end();
    valkey.disconnect();
  });

  it('up to 100 servers the free intents stay; verifying reviews only the explained one', async () => {
    await fill(halo);
    expect((await install(halo, first)).status).toBe(201);
    expect(await flagsOf(halo.id)).toBe(MEMBERS_LIMITED | CONTENT_LIMITED);

    const asked = await asAna('POST', `/api/v1/applications/${halo.id}/verification`, {
      ...PAGES,
      intents: { messageContent: CONTENT_REASON },
    });
    expect(asked.status).toBe(201);
    const approved = await asAdmin<AdminApplication>(
      'POST',
      `/api/admin/v1/applications/${halo.id}/verification/approve`,
    );
    expect(approved.status).toBe(200);
    expect(approved.body.flags).toBe(MEMBERS_LIMITED | CONTENT);
    expect(approved.body.guildLimit).toBe(VERIFIED_BOT_GUILD_LIMIT);
  });

  it('the 101st install turns off the unreviewed intent, keeps the reviewed one and tells the owner', async () => {
    // What /api/v10 keeps with the token: it has to go.
    const [token] = await db
      .select({ hash: schema.applicationTokens.tokenHash })
      .from(schema.applicationTokens)
      .where(eq(schema.applicationTokens.applicationId, BigInt(halo.id)))
      .limit(1);
    if (!token) throw new Error('No token.');
    const cacheKey = botTokenCacheKey(token.hash);
    await valkey.set(cacheKey, '{"stale":true}', 'EX', 60);

    expect((await install(halo, second)).status).toBe(201);
    expect(await flagsOf(halo.id)).toBe(CONTENT);
    expect(await valkey.exists(cacheKey)).toBe(0);

    const portal = await asAna<Application>('GET', `/api/v1/applications/${halo.id}`);
    expect(portal.body).toMatchObject({
      guildCount: 101,
      verified: true,
      intents: { guildMembers: false, messageContent: true },
    });
    const [bell] = await bellOf(ana.id);
    expect(bell?.data).toEqual({
      intentsOff: { applicationId: halo.id, application: 'Halo', intents: ['guildMembers'] },
    });

    // A later install with nothing left to lose doesn't tell anything again.
    expect((await install(halo, third)).status).toBe(201);
    expect(await flagsOf(halo.id)).toBe(CONTENT);
    const [still] = await bellOf(ana.id);
    expect(still?.id).toBe(bell?.id);
  });

  it('the portal can’t turn it on again without the review (4114); the reviewed one, yes', async () => {
    const refused = await asAna('PATCH', `/api/v1/applications/${halo.id}`, {
      intents: { guildMembers: true },
    });
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe(ErrorCode.APPLICATION_INTENT_REVIEW_REQUIRED);
    expect(refused.body.details).toEqual({ intents: ['guildMembers'], max: 100 });
    expect(await flagsOf(halo.id)).toBe(CONTENT);

    // Re-saving the reviewed one changes nothing and adds no limited bit.
    const same = await asAna<Application>('PATCH', `/api/v1/applications/${halo.id}`, {
      intents: { messageContent: true },
    });
    expect(same.status).toBe(200);
    expect(same.body.flags).toBe(CONTENT);
  });

  it('a verified bot asks for the review of its intents alone; nothing new is 4112', async () => {
    const nothingNew = await asAna('POST', `/api/v1/applications/${halo.id}/verification`, {
      intents: { messageContent: CONTENT_REASON },
    });
    expect(nothingNew.status).toBe(409);
    expect(nothingNew.body.code).toBe(ErrorCode.APPLICATION_ALREADY_VERIFIED);

    const asked = await asAna<ApplicationVerification>(
      'POST',
      `/api/v1/applications/${halo.id}/verification`,
      { intents: { guildMembers: MEMBERS_REASON } },
    );
    expect(asked.status).toBe(201);
    expect(asked.body).toMatchObject({
      status: 'pending',
      request: {
        ...PAGES,
        intents: { messageContent: CONTENT_REASON, guildMembers: MEMBERS_REASON },
      },
    });
    expect(asked.body.verifiedAt).not.toBeNull();
    // Still verified meanwhile: the mark and the cap.
    const portal = await asAna<Application>('GET', `/api/v1/applications/${halo.id}`);
    expect(portal.body).toMatchObject({ verified: true, verificationStatus: 'pending' });

    const queue = await asAdmin<AdminVerificationRequestPage>(
      'GET',
      '/api/admin/v1/application-verifications',
    );
    const item = queue.body.items.find((i) => i.application.id === halo.id);
    expect(item).toMatchObject({ verified: true, flags: CONTENT, guildCount: 102 });
  });

  it('rejecting it keeps the bot verified; asking again and approving reviews the intent', async () => {
    const [before] = await db
      .select({ verifiedAt: schema.applications.verifiedAt })
      .from(schema.applications)
      .where(eq(schema.applications.id, BigInt(halo.id)))
      .limit(1);

    const rejected = await asAdmin<AdminApplication>(
      'POST',
      `/api/admin/v1/applications/${halo.id}/verification/reject`,
      { reason: 'intents_not_justified' },
    );
    expect(rejected.status).toBe(200);
    expect(rejected.body).toMatchObject({
      verified: true,
      guildLimit: VERIFIED_BOT_GUILD_LIMIT,
      flags: CONTENT,
      verification: { status: 'rejected', rejection: { reason: 'intents_not_justified' } },
    });
    const [rejectedBell] = await bellOf(ana.id);
    expect(rejectedBell?.data).toMatchObject({
      verification: { outcome: 'rejected', intentsOnly: true },
    });

    const again = await asAna('POST', `/api/v1/applications/${halo.id}/verification`, {
      intents: { guildMembers: `${MEMBERS_REASON} Nothing else.` },
    });
    expect(again.status).toBe(201);
    const approved = await asAdmin<AdminApplication>(
      'POST',
      `/api/admin/v1/applications/${halo.id}/verification/approve`,
    );
    expect(approved.status).toBe(200);
    expect(approved.body.flags).toBe(CONTENT | MEMBERS);
    expect(approved.body.intents).toEqual({ guildMembers: true, messageContent: true });
    const [after] = await db
      .select({ verifiedAt: schema.applications.verifiedAt })
      .from(schema.applications)
      .where(eq(schema.applications.id, BigInt(halo.id)))
      .limit(1);
    expect(after?.verifiedAt?.getTime()).toBe(before?.verifiedAt?.getTime());
    const [approvedBell] = await bellOf(ana.id);
    expect(approvedBell?.data).toMatchObject({
      verification: { outcome: 'approved', intentsOnly: true },
    });
  });

  it('an intent switched off since isn’t asked again: approving another leaves it off', async () => {
    const off = await asAna<Application>('PATCH', `/api/v1/applications/${halo.id}`, {
      intents: { guildMembers: false, messageContent: false },
    });
    expect(off.body.flags).toBe(0);
    const asked = await asAna<ApplicationVerification>(
      'POST',
      `/api/v1/applications/${halo.id}/verification`,
      { intents: { messageContent: CONTENT_REASON } },
    );
    expect(asked.status).toBe(201);
    expect(asked.body.request).toEqual({ ...PAGES, intents: { messageContent: CONTENT_REASON } });
    const approved = await asAdmin<AdminApplication>(
      'POST',
      `/api/admin/v1/applications/${halo.id}/verification/approve`,
    );
    expect(approved.body.flags).toBe(CONTENT);
  });

  it('an unverified bot: the intents alone are 400, and the 101st is still 6133 with its intents', async () => {
    const onlyIntents = await asAna('POST', `/api/v1/applications/${plain.id}/verification`, {
      intents: { guildMembers: MEMBERS_REASON },
    });
    expect(onlyIntents.status).toBe(400);
    expect(onlyIntents.body.code).toBe(ErrorCode.INVALID_BODY);

    await fill(plain);
    expect((await install(plain, first)).status).toBe(201);
    const refused = await install(plain, second);
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe(ErrorCode.BOT_VERIFICATION_REQUIRED);
    expect(await flagsOf(plain.id)).toBe(MEMBERS_LIMITED | CONTENT_LIMITED);
  });
});
