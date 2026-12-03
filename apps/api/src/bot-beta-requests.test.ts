import { and, desc, eq, schema } from '@klang/db';
import {
  BOT_BETA_RETRY_DAYS,
  ErrorCode,
  type AdminBotBetaRequestPage,
  type AdminBotDeveloper,
  type BotBetaRequest,
  type DeveloperStatus,
} from '@klang/shared';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { purgeAccount } from './delete-account.js';
import { valkey } from './valkey.js';

/**
 * Asking to join the bots beta (Klang 0.0.25, U15), against the real API of the `.env`: who can
 * ask (registered, confirmed email, outside the beta), validation, one open request, the 30 days
 * after a rejection, the staff's queue (admins only), approving (into the beta, the bell, the
 * staff log), rejecting (the reason, the bell), the rate limit, the GDPR export and the purge.
 */
const API = process.env['BETTER_AUTH_URL'] ?? 'http://localhost:3001';
const WEB = { origin: process.env['WEB_ORIGIN'] ?? 'http://localhost:5173' };
const ADMIN = { origin: process.env['ADMIN_ORIGIN'] ?? 'http://localhost:5174' };
const PASSWORD = 'a-long-enough-password';
const TEXT = 'A bot that posts the patch notes of our game in the right channel.';

interface User {
  readonly cookie: string;
  readonly id: string;
  readonly username: string;
}
interface WithError {
  readonly code?: number;
  readonly details?: Record<string, unknown>;
}

async function anonymous(): Promise<{ cookie: string; id: string }> {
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
  return { cookie, id: me.id };
}

/** A registered account; with its email confirmed unless `verified` is false. */
async function createUser(verified = true): Promise<User> {
  const { cookie, id } = await anonymous();
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const registration = await fetch(`${API}/api/v1/users/@me/claim`, {
    method: 'POST',
    headers: { ...WEB, 'content-type': 'application/json', cookie },
    body: JSON.stringify({
      username: `q${suffix}`,
      displayName: 'Beta asker',
      email: `q${suffix}@example.com`,
      password: PASSWORD,
    }),
  });
  if (!registration.ok)
    throw new Error(`Could not register (HTTP ${String(registration.status)}).`);
  if (verified) {
    await db
      .update(schema.users)
      .set({ emailVerified: true })
      .where(eq(schema.users.id, BigInt(id)));
  }
  return { cookie, id, username: `q${suffix}` };
}

function as(user: { cookie: string }, origin: { origin: string } = WEB) {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller states the response's shape, as in webhooks.test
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

async function staffMember(role: 'moderator' | 'admin'): Promise<User> {
  const person = await createUser();
  const id = BigInt(person.id);
  await db.insert(schema.staffMembers).values({ userId: id, role });
  await db.update(schema.users).set({ twoFactorEnabled: true }).where(eq(schema.users.id, id));
  await db
    .update(schema.sessions)
    .set({ twoFactorVerifiedAt: new Date() })
    .where(eq(schema.sessions.userId, id));
  return person;
}

const ask = (user: User, body: unknown) =>
  as(user)<BotBetaRequest & WithError>('POST', '/api/v1/users/@me/developer/requests', body);

const request = (link?: string) => ({
  text: TEXT,
  ...(link === undefined ? {} : { link }),
  contactConsent: true,
});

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

async function staffLog(targetId: string) {
  return db
    .select()
    .from(schema.staffAuditLogs)
    .where(eq(schema.staffAuditLogs.targetId, BigInt(targetId)))
    .orderBy(desc(schema.staffAuditLogs.id))
    .limit(10);
}

describe('asking to join the bots beta (0.0.25, U15)', () => {
  const people: User[] = [];
  let admin: User | undefined;

  async function person(verified = true): Promise<User> {
    const user = await createUser(verified);
    people.push(user);
    return user;
  }
  async function anAdmin(): Promise<User> {
    admin ??= await staffMember('admin');
    return admin;
  }

  beforeEach(async () => {
    const keys = people.flatMap((u) => [`rl:bot-beta-request:${u.id}`, `rl:global:${u.id}`]);
    if (keys.length > 0) await valkey.del(...keys);
  });

  afterAll(async () => {
    await sql.end();
    valkey.disconnect();
  });

  describe('who can ask', () => {
    it('a guest can’t (4008), nor an account without a confirmed email (3003)', async () => {
      const guest = await anonymous();
      const asGuest = await as(guest)('POST', '/api/v1/users/@me/developer/requests', request());
      expect(asGuest.status).toBe(403);
      expect(asGuest.body.code).toBe(ErrorCode.ACCOUNT_NOT_CLAIMED);

      const unverified = await person(false);
      const answer = await ask(unverified, request());
      expect(answer.status).toBe(403);
      expect(answer.body.code).toBe(ErrorCode.EMAIL_NOT_VERIFIED);
    });

    it('someone already in the beta can’t (4095)', async () => {
      const ana = await person();
      await db.insert(schema.botDevelopers).values({ userId: BigInt(ana.id) });
      const answer = await ask(ana, request());
      expect(answer.status).toBe(409);
      expect(answer.body.code).toBe(ErrorCode.ALREADY_BOT_DEVELOPER);
    });

    it('validates the text (20-1000), the link (http or https) and the consent', async () => {
      const luis = await person();
      const bad = [
        { text: 'Too short.', contactConsent: true },
        { text: 'x'.repeat(1001), contactConsent: true },
        { text: TEXT, contactConsent: false },
        { text: TEXT },
        { text: TEXT, link: 'javascript:alert(1)', contactConsent: true },
        { text: TEXT, link: 'ftp://files.example.com', contactConsent: true },
        { text: TEXT, link: 'not a link', contactConsent: true },
        { text: TEXT, link: `https://example.com/${'a'.repeat(300)}`, contactConsent: true },
      ];
      for (const body of bad) {
        const answer = await ask(luis, body);
        expect(answer.status, JSON.stringify(body)).toBe(400);
      }
      // Nothing was written.
      const rows = await db
        .select()
        .from(schema.botBetaRequests)
        .where(eq(schema.botBetaRequests.userId, BigInt(luis.id)))
        .limit(1);
      expect(rows).toHaveLength(0);
    });
  });

  describe('asking', () => {
    it('writes it, shows it in the status and allows only one open', async () => {
      const carla = await person();
      const created = await ask(carla, request('  https://github.com/carla/patch-bot  '));
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({
        status: 'pending',
        text: TEXT,
        link: 'https://github.com/carla/patch-bot',
        decidedAt: null,
        reason: null,
        retryAt: null,
      });

      const status = await as(carla)<DeveloperStatus>('GET', '/api/v1/users/@me/developer');
      expect(status.body.developer).toBe(false);
      expect(status.body.request?.id).toBe(created.body.id);

      const again = await ask(carla, request());
      expect(again.status).toBe(409);
      expect(again.body.code).toBe(ErrorCode.BOT_BETA_REQUEST_PENDING);
    });

    it('two at once: only one gets in (the partial unique index)', async () => {
      const dani = await person();
      const answers = await Promise.all([ask(dani, request()), ask(dani, request())]);
      expect(answers.map((a) => a.status).sort()).toEqual([201, 409]);
    });

    it('an empty link is no link', async () => {
      const eva = await person();
      const created = await ask(eva, { text: TEXT, link: '', contactConsent: true });
      expect(created.status).toBe(201);
      expect(created.body.link).toBeNull();
    });

    it('5 tries a day per person, then 429', async () => {
      const fede = await person();
      expect((await ask(fede, request())).status).toBe(201);
      for (let i = 0; i < 4; i++) expect((await ask(fede, request())).status).toBe(409);
      const limited = await ask(fede, request());
      expect(limited.status).toBe(429);
      expect(limited.body.code).toBe(ErrorCode.RATE_LIMITED);
    });
  });

  describe('the staff', () => {
    it('only admins see the queue and decide (moderators: 403)', async () => {
      const gema = await person();
      const created = await ask(gema, request());
      const moderator = await staffMember('moderator');
      const asModerator = as(moderator, ADMIN);
      expect((await asModerator('GET', '/api/admin/v1/bot-beta-requests')).status).toBe(403);
      expect(
        (await asModerator('POST', `/api/admin/v1/bot-beta-requests/${created.body.id}/approve`))
          .status,
      ).toBe(403);
      expect(
        (await asModerator('POST', `/api/admin/v1/bot-beta-requests/${created.body.id}/reject`, {}))
          .status,
      ).toBe(403);
      // And a person, not even from the app's origin.
      expect((await as(gema, ADMIN)('GET', '/api/admin/v1/bot-beta-requests')).status).toBe(403);
    });

    it('approving: in the queue, then into the beta, the bell and the staff log', async () => {
      const hugo = await person();
      const created = await ask(hugo, request('https://hugo.example.com'));
      const asAdmin = as(await anAdmin(), ADMIN);

      const queue = await asAdmin<AdminBotBetaRequestPage>(
        'GET',
        '/api/admin/v1/bot-beta-requests',
      );
      expect(queue.status).toBe(200);
      const item = queue.body.items.find((i) => i.id === created.body.id);
      expect(item).toMatchObject({
        user: { id: hugo.id, username: hugo.username },
        text: TEXT,
        link: 'https://hugo.example.com',
      });

      const approved = await asAdmin<AdminBotDeveloper>(
        'POST',
        `/api/admin/v1/bot-beta-requests/${created.body.id}/approve`,
      );
      expect(approved.status).toBe(200);
      expect(approved.body.user.id).toBe(hugo.id);
      expect(approved.body.note).toBe(TEXT);

      const status = await as(hugo)<DeveloperStatus>('GET', '/api/v1/users/@me/developer');
      expect(status.body.developer).toBe(true);
      expect(status.body.request?.status).toBe('approved');
      // The portal opens.
      expect((await as(hugo)('GET', '/api/v1/applications')).status).toBe(200);

      const [bell] = await bellOf(hugo.id);
      expect(bell?.data).toEqual({ betaRequest: 'approved' });
      expect(bell?.readAt).toBeNull();
      const log = await staffLog(hugo.id);
      expect(log.find((row) => row.action === 'bot_beta_request_approve')?.details).toEqual({
        request: created.body.id,
      });

      // Gone from the queue; deciding it again is 409.
      const after = await asAdmin<AdminBotBetaRequestPage>(
        'GET',
        '/api/admin/v1/bot-beta-requests',
      );
      expect(after.body.items.some((i) => i.id === created.body.id)).toBe(false);
      const twice = await asAdmin(
        'POST',
        `/api/admin/v1/bot-beta-requests/${created.body.id}/reject`,
        {},
      );
      expect(twice.status).toBe(409);
      expect(twice.body.code).toBe(ErrorCode.BOT_BETA_REQUEST_DECIDED);
      expect(
        (await asAdmin('POST', '/api/admin/v1/bot-beta-requests/123456789/approve')).status,
      ).toBe(404);
    });

    it('rejecting: the reason in the bell and the status, and 30 days before asking again', async () => {
      const irene = await person();
      const created = await ask(irene, request());
      const asAdmin = as(await anAdmin(), ADMIN);
      const tooLong = await asAdmin(
        'POST',
        `/api/admin/v1/bot-beta-requests/${created.body.id}/reject`,
        { reason: 'x'.repeat(501) },
      );
      expect(tooLong.status).toBe(400);
      const rejected = await asAdmin(
        'POST',
        `/api/admin/v1/bot-beta-requests/${created.body.id}/reject`,
        { reason: '  We need a bit more detail on what it does.  ' },
      );
      expect(rejected.status).toBe(204);

      const [bell] = await bellOf(irene.id);
      expect(bell?.data).toEqual({
        betaRequest: 'rejected',
        reason: 'We need a bit more detail on what it does.',
      });
      const log = await staffLog(irene.id);
      const entry = log.find((row) => row.action === 'bot_beta_request_reject');
      expect(entry?.reason).toBe('We need a bit more detail on what it does.');

      const status = await as(irene)<DeveloperStatus>('GET', '/api/v1/users/@me/developer');
      expect(status.body.developer).toBe(false);
      expect(status.body.request).toMatchObject({
        status: 'rejected',
        reason: 'We need a bit more detail on what it does.',
      });
      const decidedAt = Date.parse(status.body.request?.decidedAt ?? '');
      const retryAt = Date.parse(status.body.request?.retryAt ?? '');
      expect(retryAt - decidedAt).toBe(BOT_BETA_RETRY_DAYS * 86_400_000);

      const tooSoon = await ask(irene, request());
      expect(tooSoon.status).toBe(409);
      expect(tooSoon.body.code).toBe(ErrorCode.BOT_BETA_REQUEST_TOO_SOON);
      expect(tooSoon.body.details?.['retryAt']).toBe(status.body.request?.retryAt);

      // 30 days later, they can.
      await db
        .update(schema.botBetaRequests)
        .set({ decidedAt: new Date(Date.now() - (BOT_BETA_RETRY_DAYS * 86_400_000 + 60_000)) })
        .where(eq(schema.botBetaRequests.id, BigInt(created.body.id)));
      expect((await ask(irene, request())).status).toBe(201);
    });

    it('a rejection without a reason says none', async () => {
      const jon = await person();
      const created = await ask(jon, request());
      const asAdmin = as(await anAdmin(), ADMIN);
      expect(
        (await asAdmin('POST', `/api/admin/v1/bot-beta-requests/${created.body.id}/reject`, {}))
          .status,
      ).toBe(204);
      const [bell] = await bellOf(jon.id);
      expect(bell?.data).toEqual({ betaRequest: 'rejected' });
    });

    it('adding someone by hand closes their pending request, without a bell', async () => {
      const kai = await person();
      const created = await ask(kai, request());
      const asAdmin = as(await anAdmin(), ADMIN);
      const added = await asAdmin('POST', '/api/admin/v1/bot-developers', {
        userId: kai.id,
        note: 'By hand',
      });
      expect(added.status).toBe(201);
      const [row] = await db
        .select()
        .from(schema.botBetaRequests)
        .where(eq(schema.botBetaRequests.id, BigInt(created.body.id)))
        .limit(1);
      expect(row?.status).toBe('approved');
      expect(row?.decidedBy?.toString()).toBe(admin?.id);
      expect(await bellOf(kai.id)).toHaveLength(0);
    });

    it('approving and rejecting at once: one wins, and the beta matches it (docs/09, the 0.0.25 review)', async () => {
      const asAdmin = as(await anAdmin(), ADMIN);
      for (let round = 0; round < 8; round++) {
        const someone = await person();
        const created = await ask(someone, request());
        expect(created.status).toBe(201);
        const [approve, reject] = await Promise.all([
          asAdmin('POST', `/api/admin/v1/bot-beta-requests/${created.body.id}/approve`),
          asAdmin('POST', `/api/admin/v1/bot-beta-requests/${created.body.id}/reject`, {}),
        ]);
        const [row] = await db
          .select({ status: schema.botBetaRequests.status })
          .from(schema.botBetaRequests)
          .where(eq(schema.botBetaRequests.id, BigInt(created.body.id)))
          .limit(1);
        const [inBeta] = await db
          .select({ userId: schema.botDevelopers.userId })
          .from(schema.botDevelopers)
          .where(eq(schema.botDevelopers.userId, BigInt(someone.id)))
          .limit(1);
        // Exactly one answered 2xx, and the list says the same as the request.
        expect([approve.status < 300, reject.status < 300].filter(Boolean)).toHaveLength(1);
        expect(inBeta !== undefined, `round ${String(round)}`).toBe(row?.status === 'approved');
        // The person's bell says only what happened.
        const bells = await bellOf(someone.id);
        expect(bells).toHaveLength(1);
      }
    }, 60_000);
  });

  describe('GDPR', () => {
    it('the export carries the requests, never who decided; the purge removes them', async () => {
      const lea = await person();
      const created = await ask(lea, request('https://lea.example.com'));
      const asAdmin = as(await anAdmin(), ADMIN);
      await asAdmin('POST', `/api/admin/v1/bot-beta-requests/${created.body.id}/reject`, {
        reason: 'Not yet.',
      });

      await valkey.del(`rl:export:${lea.id}`);
      const response = await fetch(`${API}/api/v1/users/@me/export`, {
        headers: { ...WEB, cookie: lea.cookie },
      });
      expect(response.status).toBe(200);
      const data = (await response.json()) as { botBetaRequests: Record<string, unknown>[] };
      expect(data.botBetaRequests).toHaveLength(1);
      expect(data.botBetaRequests[0]).toMatchObject({
        id: created.body.id,
        text: TEXT,
        link: 'https://lea.example.com',
        status: 'rejected',
        reason: 'Not yet.',
      });
      expect(data.botBetaRequests[0]).not.toHaveProperty('decidedBy');

      await purgeAccount(BigInt(lea.id));
      const rows = await db
        .select()
        .from(schema.botBetaRequests)
        .where(eq(schema.botBetaRequests.userId, BigInt(lea.id)))
        .limit(1);
      expect(rows).toHaveLength(0);
    });
  });
});
