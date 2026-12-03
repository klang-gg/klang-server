import { randomBytes } from 'node:crypto';

import { and, desc, eq, inArray, or, schema } from '@klang/db';
import {
  DEVICE_HEADER,
  SIGNUP_BLOCKED_ERROR,
  deviceIdFromBytes,
  generate,
  type AdminPage,
  type AdminSanction,
  type AdminSignupAttempt,
  type AdminSignupFlagRow,
  type AdminUserDetail,
} from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { env } from './env.js';
import { buildServer } from './server.js';
import {
  cleanOldSignupAttempts,
  cleanOldSignupFlags,
  findSharedIpBlocks,
  liftSharedIpBlocks,
  signupBlockedBody,
} from './signup-blocks.js';

/**
 * Coming back with another account (docs/02, signup_blocks; docs/09) against the real API
 * (`inject`) and Postgres: on a ban or suspension, no accounts are created from that person's
 * IPs and devices; signing in to one that already exists, yes.
 *
 * Each test comes from made-up random IPs (`remoteAddress`: with `TRUST_PROXY_HOPS=1` and no
 * `X-Forwarded-For`, the IP is the socket's), never from 127.0.0.1, which is the whole
 * suite's; and even if it did, loopback ones are never blocked. It only cleans up its own:
 * its blocks, its sanctions and its staff.
 */
let app: FastifyInstance;
const DAY = 86_400_000;

interface Person {
  readonly cookie: string;
  readonly id: bigint;
  readonly username?: string;
}

const created: bigint[] = [];
const staffIds: bigint[] = [];

/** A random public IPv4 (no private ones: 20 to 90 in the first octet). */
function randomIp(): string {
  const n = (max: number) => Math.floor(Math.random() * max);
  return `${String(20 + n(70))}.${String(n(256))}.${String(n(256))}.${String(1 + n(254))}`;
}

/** A random IPv6 /64, from the documentation network. */
function randomNet64(): string {
  const g = () => Math.floor(Math.random() * 0xffff).toString(16);
  return `2001:db8:${g()}:${g()}`;
}

function randomDevice(): string {
  return deviceIdFromBytes(randomBytes(16));
}

function headers(device: string | null, extra: Record<string, string> = {}) {
  return {
    origin: env.WEB_ORIGIN,
    'content-type': 'application/json',
    ...(device === null ? {} : { [DEVICE_HEADER]: device }),
    ...extra,
  };
}

function cookieOf(response: { headers: Record<string, unknown> }): string {
  const header = response.headers['set-cookie'];
  const list = Array.isArray(header)
    ? (header as string[])
    : typeof header === 'string'
      ? [header]
      : [];
  return list.map((value) => value.split(';')[0]).join('; ');
}

function request(
  person: Person,
  method: 'GET' | 'POST',
  url: string,
  body?: unknown,
  extra: Record<string, string> = {},
) {
  return app.inject({
    method,
    url,
    remoteAddress: '198.51.100.250',
    headers: {
      ...headers(null, extra),
      // The panel's API only answers to the panel's origin (server.ts, CORS).
      ...(url.startsWith('/api/admin/') ? { origin: env.ADMIN_ORIGIN } : {}),
      cookie: person.cookie,
    },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
}

/** The anonymous signup, as is: to see whether it gets rejected. */
function anonymousSignup(ip: string, device: string | null = null) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/sign-in/anonymous',
    remoteAddress: ip,
    headers: headers(device),
    payload: '{}',
  });
}

/** The email signup, as is. */
function emailSignup(ip: string, device: string | null = null) {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return {
    username: `bl${suffix}`,
    response: app.inject({
      method: 'POST',
      url: '/api/auth/sign-up/email',
      remoteAddress: ip,
      headers: headers(device),
      payload: JSON.stringify({
        email: `bl${suffix}@ejemplo.com`,
        password: 'una-contraseña-larga',
        name: 'Bloqueos',
        username: `bl${suffix}`,
      }),
    }),
  };
}

async function whoAmI(cookie: string): Promise<bigint> {
  const me = await app.inject({
    method: 'GET',
    url: '/api/v1/users/@me',
    remoteAddress: '198.51.100.250',
    headers: { origin: env.WEB_ORIGIN, cookie },
  });
  expect(me.statusCode).toBe(200);
  return BigInt(me.json<{ id: string }>().id);
}

async function anonymous(ip = randomIp(), device: string | null = null): Promise<Person> {
  const signup = await anonymousSignup(ip, device);
  expect(signup.statusCode, signup.body).toBe(200);
  const cookie = cookieOf(signup);
  const person = { cookie, id: await whoAmI(cookie) };
  created.push(person.id);
  return person;
}

async function registered(ip = randomIp(), device: string | null = null): Promise<Person> {
  const { username, response } = emailSignup(ip, device);
  const signup = await response;
  expect(signup.statusCode, signup.body).toBe(200);
  const cookie = cookieOf(signup);
  const person = { cookie, id: await whoAmI(cookie), username };
  created.push(person.id);
  return person;
}

/** Signing in to an account that already exists, from an IP and a device. */
function signIn(person: Person, ip: string, device: string | null = null) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/sign-in/username',
    remoteAddress: ip,
    headers: headers(device),
    payload: JSON.stringify({ username: person.username, password: 'una-contraseña-larga' }),
  });
}

/** A staff member (moderator, with 2FA on): just enough for `requireStaff`. */
async function staffMember(): Promise<Person> {
  const person = await anonymous();
  await db.insert(schema.staffMembers).values({ userId: person.id, role: 'moderator' });
  await db
    .update(schema.users)
    .set({ twoFactorEnabled: true })
    .where(eq(schema.users.id, person.id));
  // And the session, as signing in with the code leaves it: the panel asks for both (staff.ts).
  await db
    .update(schema.sessions)
    .set({ twoFactorVerifiedAt: new Date() })
    .where(eq(schema.sessions.userId, person.id));
  staffIds.push(person.id);
  return person;
}

async function sanction(
  by: Person,
  target: Person,
  type: 'ban' | 'suspension' | 'warning',
  durationHours?: number,
): Promise<AdminSanction> {
  const response = await request(by, 'POST', '/api/admin/v1/sanctions', {
    userId: target.id.toString(),
    type,
    reasonCode: 'spam',
    internalNote: 'Testing the signup blocks',
    ...(durationHours === undefined ? {} : { durationHours }),
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json<AdminSanction>();
}

function blocksOf(person: Person) {
  return db
    .select()
    .from(schema.signupBlocks)
    .where(eq(schema.signupBlocks.userId, person.id))
    .limit(50);
}

async function lastAuditEntry(
  staff: Person,
  action: 'sanction_create' | 'sanction_revoke' | 'signup_block_lift',
) {
  const [row] = await db
    .select()
    .from(schema.staffAuditLogs)
    .where(
      and(eq(schema.staffAuditLogs.staffId, staff.id), eq(schema.staffAuditLogs.action, action)),
    )
    .orderBy(desc(schema.staffAuditLogs.id))
    .limit(1);
  return row;
}

/** The newest entry of an action by that staff member (the 0.0.26 ones too). */
async function lastAuditEntryOf(
  staffMember: Person,
  action: 'signup_flag_clear' | 'signup_attempts_search',
) {
  const [row] = await db
    .select()
    .from(schema.staffAuditLogs)
    .where(
      and(
        eq(schema.staffAuditLogs.staffId, staffMember.id),
        eq(schema.staffAuditLogs.action, action),
      ),
    )
    .orderBy(desc(schema.staffAuditLogs.id))
    .limit(1);
  return row;
}

describe('the refusal’s way out (0.0.30)', () => {
  it('names the instance’s contact address, and none without one', () => {
    expect(signupBlockedBody('contact@example.test')).toEqual({
      code: SIGNUP_BLOCKED_ERROR,
      message:
        'You can’t create an account from here right now. If you think it’s a mistake, write to contact@example.test.',
      contact: 'contact@example.test',
    });
    expect(signupBlockedBody(undefined)).toEqual({
      code: SIGNUP_BLOCKED_ERROR,
      message: 'You can’t create an account from here right now.',
    });
  });
});

function isBlocked(response: { statusCode: number; json: () => unknown }): void {
  expect(response.statusCode).toBe(403);
  const body = response.json() as { code: string; message: string };
  expect(body.code).toBe(SIGNUP_BLOCKED_ERROR);
  // Neutral: it doesn't say why, and it leaves a way out: this instance's contact, if it has one.
  const contact = env.CONTACT_EMAIL;
  if (contact !== undefined) expect(body.message).toContain(contact);
  expect(body.message.toLowerCase()).not.toMatch(/ban|sanction|suspen/);
}

/** The flag of the account a sign-up created (0.0.26), or undefined. */
async function flagOfSignup(response: {
  statusCode: number;
  body: string;
  headers: Record<string, unknown>;
}) {
  expect(response.statusCode, response.body).toBe(200);
  const id = await whoAmI(cookieOf(response));
  created.push(id);
  const [flag] = await db
    .select()
    .from(schema.signupFlags)
    .where(eq(schema.signupFlags.userId, id))
    .limit(1);
  return flag;
}

/** Since 0.0.26 an IP alone doesn't refuse: the account is created and flagged with that block. */
async function isFlagged(
  response: { statusCode: number; body: string; headers: Record<string, unknown> },
  sanctionId: string,
  value: string,
): Promise<void> {
  const flag = await flagOfSignup(response);
  expect(flag?.sanctionId.toString()).toBe(sanctionId);
  expect(flag?.value).toBe(value);
  expect(flag?.clearedAt).toBeNull();
}

async function isNotFlagged(response: {
  statusCode: number;
  body: string;
  headers: Record<string, unknown>;
}): Promise<void> {
  expect(await flagOfSignup(response)).toBeUndefined();
}

let staff: Person;

beforeAll(async () => {
  app = buildServer();
  await app.ready();
  staff = await staffMember();
});

afterAll(async () => {
  if (created.length > 0) {
    const sanctions = await db
      .select({ id: schema.platformSanctions.id })
      .from(schema.platformSanctions)
      .where(inArray(schema.platformSanctions.userId, created))
      .limit(1000);
    if (sanctions.length > 0) {
      await db.delete(schema.signupAttempts).where(
        inArray(
          schema.signupAttempts.sanctionId,
          sanctions.map((s) => s.id),
        ),
      );
    }
    await db
      .delete(schema.signupFlags)
      .where(
        or(
          inArray(schema.signupFlags.userId, created),
          inArray(schema.signupFlags.sanctionedUserId, created),
        ),
      );
    await db.delete(schema.signupBlocks).where(inArray(schema.signupBlocks.userId, created));
    await db
      .delete(schema.platformSanctions)
      .where(inArray(schema.platformSanctions.userId, created));
  }
  if (staffIds.length > 0) {
    await db.delete(schema.staffMembers).where(inArray(schema.staffMembers.userId, staffIds));
  }
  await app.close();
});

describe('a ban closes signups from their devices and flags the ones from their IPs', () => {
  it('from their two IPs accounts are created but flagged (anonymous and registered); from another, not flagged; signing in, yes', async () => {
    const [ip1, ip2] = [randomIp(), randomIp()];
    const juan = await registered(ip1);
    expect((await signIn(juan, ip2)).statusCode).toBe(200);
    // Someone who already had an account and shares Juan's IP (his home, his university).
    const neighbour = await registered(randomIp());

    const issued = await sanction(staff, juan, 'ban');
    const entry1 = await lastAuditEntry(staff, 'sanction_create');
    expect(entry1?.details).toMatchObject({ signupBlocks: 2 });

    const blocks = await blocksOf(juan);
    expect(blocks.map((b) => `${b.kind}:${b.value}`).sort()).toEqual(
      [`ip:${ip1}`, `ip:${ip2}`].sort(),
    );
    for (const b of blocks) {
      expect(Math.abs(b.expiresAt.getTime() - (Date.now() + 30 * DAY))).toBeLessThan(60_000);
      // Nobody else signed in from them: not shared.
      expect(b.shared).toBe(false);
      expect(b.otherDevices).toBe(0);
    }

    // An IP alone no longer refuses (0.0.26, CGNAT): the account is created and flagged.
    await isFlagged(await anonymousSignup(ip1), issued.id, ip1);
    await isFlagged(await emailSignup(ip2).response, issued.id, ip2);
    await isFlagged(await emailSignup(ip1).response, issued.id, ip1);
    await isNotFlagged(await anonymousSignup(randomIp()));
    // Only creating: signing in to an existing account from the blocked IP still works.
    expect((await signIn(neighbour, ip1)).statusCode).toBe(200);
  });

  it('an IP and its device: the device refuses, and the refused attempt is kept', async () => {
    const [ip, device] = [randomIp(), randomDevice()];
    const juan = await anonymous(ip, device);
    const issued = await sanction(staff, juan, 'ban');
    const { response } = emailSignup(ip, device);
    isBlocked(await response);
    const [attempt] = await db
      .select()
      .from(schema.signupAttempts)
      .where(eq(schema.signupAttempts.sanctionId, BigInt(issued.id)))
      .orderBy(desc(schema.signupAttempts.id))
      .limit(1);
    expect(attempt).toMatchObject({ kind: 'device', ip, deviceId: device });
    expect(attempt?.email).toMatch(/^bl.*@ejemplo\.com$/);
    const [deviceBlock] = (await blocksOf(juan)).filter((b) => b.kind === 'device');
    expect(attempt?.blockId).toBe(deviceBlock?.id);
    // An anonymous one has no email.
    isBlocked(await anonymousSignup(randomIp(), device));
    const anonymousAttempts = await db
      .select()
      .from(schema.signupAttempts)
      .where(eq(schema.signupAttempts.sanctionId, BigInt(issued.id)))
      .limit(10);
    expect(anonymousAttempts).toHaveLength(2);
    expect(anonymousAttempts.filter((a) => a.email === null)).toHaveLength(1);
  });

  it('the blocked device rejects even if the IP changes', async () => {
    const device = randomDevice();
    const juan = await anonymous(randomIp(), device);
    const [session] = await db
      .select({ deviceId: schema.sessions.deviceId })
      .from(schema.sessions)
      .where(eq(schema.sessions.userId, juan.id))
      .limit(1);
    expect(session?.deviceId).toBe(device);

    await sanction(staff, juan, 'ban');
    isBlocked(await anonymousSignup(randomIp(), device));
    isBlocked(await emailSignup(randomIp(), device).response);
    // Without it, or with another one, from another IP: yes.
    expect((await anonymousSignup(randomIp())).statusCode).toBe(200);
    expect((await anonymousSignup(randomIp(), randomDevice())).statusCode).toBe(200);
  });

  it('an IPv6 flags its whole /64, and not the one next to it', async () => {
    const net = randomNet64();
    const juan = await anonymous(`${net}::1`);
    const issued = await sanction(staff, juan, 'ban');
    expect((await blocksOf(juan)).map((b) => b.value)).toEqual([`${net}::/64`]);
    await isFlagged(await anonymousSignup(`${net}::abcd:1234`), issued.id, `${net}::/64`);
    await isNotFlagged(await anonymousSignup(`${randomNet64()}::1`));
  });

  it('loopback and private IPs are never blocked', async () => {
    const juan = await anonymous(`10.${String(Math.floor(Math.random() * 250))}.7.9`);
    await sanction(staff, juan, 'ban');
    expect(await blocksOf(juan)).toEqual([]);
    expect((await lastAuditEntry(staff, 'sanction_create'))?.details).toMatchObject({
      signupBlocks: 0,
    });
  });

  it('a warning blocks nothing', async () => {
    const ip = randomIp();
    const juan = await anonymous(ip);
    await sanction(staff, juan, 'warning');
    expect(await blocksOf(juan)).toEqual([]);
    expect((await anonymousSignup(ip)).statusCode).toBe(200);
  });

  it('when it expires, it stops blocking and flagging', async () => {
    const [ip, device] = [randomIp(), randomDevice()];
    const juan = await anonymous(ip, device);
    await sanction(staff, juan, 'ban');
    isBlocked(await anonymousSignup(randomIp(), device));
    await db
      .update(schema.signupBlocks)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.signupBlocks.userId, juan.id));
    await isNotFlagged(await anonymousSignup(ip, device));
  });
});

describe('shared IPs (CGNAT, 0.0.26)', () => {
  it('an IP with 3 other devices in 30 days is recorded as shared and flags nothing', async () => {
    const [carrier, home] = [randomIp(), randomIp()];
    // Three strangers behind the carrier's IP, each with their device.
    for (let i = 0; i < 3; i++) await anonymous(carrier, randomDevice());
    const device = randomDevice();
    const juan = await registered(carrier, device);
    // From home, one other person (a flatmate): not shared.
    await anonymous(home, randomDevice());
    expect((await signIn(juan, home, device)).statusCode).toBe(200);

    const issued = await sanction(staff, juan, 'ban');
    const blocks = await blocksOf(juan);
    const ofCarrier = blocks.find((b) => b.value === carrier);
    const ofHome = blocks.find((b) => b.value === home);
    expect(ofCarrier).toMatchObject({ kind: 'ip', shared: true, otherDevices: 3 });
    expect(ofHome).toMatchObject({ kind: 'ip', shared: false, otherDevices: 1 });

    // From the carrier's IP: created, not flagged. From home: flagged.
    await isNotFlagged(await anonymousSignup(carrier));
    await isFlagged(await anonymousSignup(home), issued.id, home);
    // The device refuses wherever it comes from.
    isBlocked(await anonymousSignup(carrier, device));

    // The panel shows it, with its count.
    const profile = (
      await request(staff, 'GET', `/api/admin/v1/users/${juan.id.toString()}`)
    ).json<AdminUserDetail>();
    expect(profile.signupBlocks.find((b) => b.value === carrier)).toMatchObject({
      shared: true,
      otherDevices: 3,
      active: true,
    });
  });

  it('their other accounts on their own device don’t make the IP shared', async () => {
    const [ip, device] = [randomIp(), randomDevice()];
    // Juan and three more accounts of his, all from his browser.
    const juan = await anonymous(ip, device);
    for (let i = 0; i < 3; i++) await anonymous(ip, device);
    const issued = await sanction(staff, juan, 'ban');
    expect((await blocksOf(juan)).find((b) => b.kind === 'ip')).toMatchObject({
      shared: false,
      otherDevices: 0,
    });
    await isFlagged(await anonymousSignup(ip), issued.id, ip);
  });

  it('sessions older than 30 days don’t count', async () => {
    const ip = randomIp();
    const strangers: Person[] = [];
    for (let i = 0; i < 3; i++) strangers.push(await anonymous(ip, randomDevice()));
    await db
      .update(schema.sessions)
      .set({ updatedAt: new Date(Date.now() - 31 * DAY) })
      .where(
        inArray(
          schema.sessions.userId,
          strangers.map((s) => s.id),
        ),
      );
    const juan = await anonymous(ip, randomDevice());
    await sanction(staff, juan, 'ban');
    expect((await blocksOf(juan)).find((b) => b.kind === 'ip')).toMatchObject({
      shared: false,
      otherDevices: 0,
    });
  });

  it('signing in again from a shared IP adds it as shared', async () => {
    const carrier = randomIp();
    for (let i = 0; i < 3; i++) await anonymous(carrier, randomDevice());
    const juan = await registered(randomIp());
    await sanction(staff, juan, 'ban');
    expect((await signIn(juan, carrier, randomDevice())).statusCode).toBe(200);
    expect((await blocksOf(juan)).find((b) => b.value === carrier)).toMatchObject({
      shared: true,
      otherDevices: 3,
    });
    await isNotFlagged(await anonymousSignup(carrier));
  });

  it('the review of the old blocks finds the shared ones in force, and lifting marks them', async () => {
    const carrier = randomIp();
    const juan = await anonymous(carrier, randomDevice());
    await sanction(staff, juan, 'ban');
    // As 0.0.25 recorded it: nobody else there yet, so not shared.
    expect((await blocksOf(juan)).find((b) => b.kind === 'ip')).toMatchObject({ shared: false });
    // Then three strangers sign in from that IP.
    for (let i = 0; i < 3; i++) await anonymous(carrier, randomDevice());

    const found = (await findSharedIpBlocks()).filter((b) => b.userId === juan.id);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ value: carrier, otherDevices: 3 });

    expect(await liftSharedIpBlocks(found, staff.id, 'Shared IP (CGNAT)')).toBe(1);
    const block = (await blocksOf(juan)).find((b) => b.kind === 'ip');
    expect(block).toMatchObject({ shared: true, otherDevices: 3, liftedBy: staff.id });
    expect(block?.liftedAt).not.toBeNull();
    expect((await lastAuditEntry(staff, 'signup_block_lift'))?.details).toMatchObject({
      type: 'ip',
      value: carrier,
      otherDevices: 3,
    });
    expect((await findSharedIpBlocks()).filter((b) => b.userId === juan.id)).toEqual([]);
  });
});

describe('a suspension, for as long as it lasts (30 days at most)', () => {
  it('a 3-day one blocks for 3 days', async () => {
    const ip = randomIp();
    const juan = await anonymous(ip);
    const issued = await sanction(staff, juan, 'suspension', 72);
    const [block] = await blocksOf(juan);
    expect(block?.expiresAt.toISOString()).toBe(issued.expiresAt);
    await isFlagged(await anonymousSignup(ip), issued.id, ip);
  });

  // From 0.0.22 a suspension lasts 30 days at most (DECISION_DURATIONS): the longest, 30.
  it('the longest one, 30', async () => {
    const juan = await anonymous();
    await sanction(staff, juan, 'suspension', 30 * 24);
    const [block] = await blocksOf(juan);
    expect(Math.abs((block?.expiresAt.getTime() ?? 0) - (Date.now() + 30 * DAY))).toBeLessThan(
      60_000,
    );
  });
});

describe('signing in again with the sanction in force', () => {
  it('the new IP and device are added to that sanction’s blocks', async () => {
    const juan = await registered(randomIp());
    const issued = await sanction(staff, juan, 'ban');
    expect(await blocksOf(juan)).toHaveLength(1);

    const [newIp, device] = [randomIp(), randomDevice()];
    // He can sign in (to see his sanction and appeal it); but from there no more accounts are created.
    expect((await signIn(juan, newIp, device)).statusCode).toBe(200);
    const blocks = await blocksOf(juan);
    expect(blocks.map((b) => `${b.kind}:${b.value}`)).toEqual(
      expect.arrayContaining([`ip:${newIp}`, `device:${device}`]),
    );
    expect(blocks.every((b) => b.sanctionId.toString() === issued.id)).toBe(true);
    await isFlagged(await anonymousSignup(newIp), issued.id, newIp);
    isBlocked(await anonymousSignup(randomIp(), device));

    // Signing in again from the same IP doesn't repeat the block.
    expect((await signIn(juan, newIp, device)).statusCode).toBe(200);
    expect(await blocksOf(juan)).toHaveLength(blocks.length);
  });

  it('without a sanction, signing in blocks nothing', async () => {
    const juan = await registered(randomIp());
    expect((await signIn(juan, randomIp(), randomDevice())).statusCode).toBe(200);
    expect(await blocksOf(juan)).toEqual([]);
  });
});

describe('lifting', () => {
  it('revoking the sanction lifts its blocks', async () => {
    const [ip, device] = [randomIp(), randomDevice()];
    const juan = await anonymous(ip, device);
    const issued = await sanction(staff, juan, 'ban');
    isBlocked(await anonymousSignup(ip, device));

    const revoke = await request(staff, 'POST', `/api/admin/v1/sanctions/${issued.id}/revoke`, {
      reason: 'Era un error',
    });
    expect(revoke.statusCode).toBe(204);
    const blocks = await blocksOf(juan);
    expect(blocks).toHaveLength(2);
    expect(blocks.every((b) => b.liftedAt !== null && b.liftedBy === staff.id)).toBe(true);
    expect((await lastAuditEntry(staff, 'sanction_revoke'))?.details).toMatchObject({
      liftedSignupBlocks: 2,
    });
    await isNotFlagged(await anonymousSignup(ip, device));

    // No longer sanctioned, he can download his data: his blocks go in, with the whole device.
    const copy = await request(juan, 'GET', '/api/v1/users/@me/export');
    expect(copy.statusCode).toBe(200);
    const { signupBlocks } = copy.json<{
      signupBlocks: { kind: string; value: string; liftedAt: string | null }[];
    }>();
    expect(signupBlocks.map((b) => b.kind).sort()).toEqual(['device', 'ip']);
    expect(signupBlocks.find((b) => b.kind === 'ip')?.value).toBe(ip);
    expect(signupBlocks.every((b) => b.liftedAt !== null)).toBe(true);
  });

  it('from the admin panel, a single one, with a reason and in the staff audit log', async () => {
    const [ip1, ip2, device] = [randomIp(), randomIp(), randomDevice()];
    const juan = await registered(ip1, device);
    expect((await signIn(juan, ip2)).statusCode).toBe(200);
    const issued = await sanction(staff, juan, 'ban');

    const profile = (
      await request(staff, 'GET', `/api/admin/v1/users/${juan.id.toString()}`)
    ).json<AdminUserDetail>();
    expect(profile.signupBlocks).toHaveLength(3);
    expect(profile.signupBlocks.every((b) => b.active)).toBe(true);
    // The whole IP for staff; the device, shortened.
    expect(profile.signupBlocks.map((b) => b.value)).toEqual(
      expect.arrayContaining([ip1, ip2, `${device.slice(0, 6)}…`]),
    );
    const ofIp1 = profile.signupBlocks.find((b) => b.value === ip1);
    if (!ofIp1) throw new Error('the IP block is missing');

    // Without a reason, no; someone who isn't staff, neither.
    expect(
      (await request(staff, 'POST', `/api/admin/v1/signup-blocks/${ofIp1.id}/lift`, {})).statusCode,
    ).toBe(400);
    const other = await anonymous();
    expect(
      (
        await request(other, 'POST', `/api/admin/v1/signup-blocks/${ofIp1.id}/lift`, {
          reason: 'Universidad',
        })
      ).statusCode,
    ).toBe(403);

    const lift = await request(staff, 'POST', `/api/admin/v1/signup-blocks/${ofIp1.id}/lift`, {
      reason: 'Es la IP de una universidad',
    });
    expect(lift.statusCode).toBe(204);
    const entry1 = await lastAuditEntry(staff, 'signup_block_lift');
    expect(entry1?.targetId).toBe(juan.id);
    expect(entry1?.reason).toBe('Es la IP de una universidad');
    expect(entry1?.details).toMatchObject({ block: ofIp1.id, type: 'ip', value: ip1 });

    await isNotFlagged(await anonymousSignup(ip1));
    await isFlagged(await anonymousSignup(ip2), issued.id, ip2);
    // Already lifted: 404.
    expect(
      (
        await request(staff, 'POST', `/api/admin/v1/signup-blocks/${ofIp1.id}/lift`, {
          reason: 'Otra vez',
        })
      ).statusCode,
    ).toBe(404);

    const after = (
      await request(staff, 'GET', `/api/admin/v1/users/${juan.id.toString()}`)
    ).json<AdminUserDetail>();
    const lifted = after.signupBlocks.find((b) => b.id === ofIp1.id);
    expect(lifted?.active).toBe(false);
    expect(lifted?.liftedBy?.id).toBe(staff.id.toString());

    // If he signs in again from the lifted IP, it is respected: it isn't put back.
    expect((await signIn(juan, ip1)).statusCode).toBe(200);
    await isNotFlagged(await anonymousSignup(ip1));
  });
});

describe('the panel: flagged accounts and refused sign-ups (0.0.26)', () => {
  it('the flagged account is listed and on its page, with the sanction; clearing it takes a reason and goes to the log', async () => {
    const ip = randomIp();
    const juan = await anonymous(ip);
    const issued = await sanction(staff, juan, 'ban');
    const signup = await anonymousSignup(ip);
    await isFlagged(signup, issued.id, ip);
    const newcomer = { cookie: cookieOf(signup), id: await whoAmI(cookieOf(signup)) };

    const pending = (await request(staff, 'GET', '/api/admin/v1/signup-flags')).json<
      AdminPage<AdminSignupFlagRow>
    >();
    const row = pending.items.find((r) => r.id === newcomer.id.toString());
    expect(row?.flag).toMatchObject({
      value: ip,
      clearedAt: null,
      sanction: { id: issued.id, type: 'ban', user: { id: juan.id.toString() } },
    });
    if (!row) throw new Error('the flagged account is missing');

    const page = (
      await request(staff, 'GET', `/api/admin/v1/users/${newcomer.id.toString()}`)
    ).json<AdminUserDetail>();
    expect(page.signupFlag).toMatchObject({ id: row.flag.id, value: ip });

    // Not staff: no. Without a reason: no.
    expect((await request(newcomer, 'GET', '/api/admin/v1/signup-flags')).statusCode).toBe(403);
    const clear = `/api/admin/v1/signup-flags/${row.flag.id}/clear`;
    expect((await request(staff, 'POST', clear, {})).statusCode).toBe(400);
    expect(
      (await request(staff, 'POST', clear, { reason: 'Su hermano, revisado' })).statusCode,
    ).toBe(204);
    const entry = await lastAuditEntryOf(staff, 'signup_flag_clear');
    expect(entry?.targetId).toBe(newcomer.id);
    expect(entry?.reason).toBe('Su hermano, revisado');
    expect(entry?.details).toMatchObject({ flag: row.flag.id, sanction: issued.id, value: ip });
    expect((await request(staff, 'POST', clear, { reason: 'Otra vez' })).statusCode).toBe(404);

    // Now among the reviewed, not the pending.
    const after = (await request(staff, 'GET', '/api/admin/v1/signup-flags')).json<
      AdminPage<AdminSignupFlagRow>
    >();
    expect(after.items.some((r) => r.id === newcomer.id.toString())).toBe(false);
    const cleared = (await request(staff, 'GET', '/api/admin/v1/signup-flags?status=cleared')).json<
      AdminPage<AdminSignupFlagRow>
    >();
    expect(cleared.items.find((r) => r.id === newcomer.id.toString())?.flag.clearedBy?.id).toBe(
      staff.id.toString(),
    );

    // Their own data export says it, without anyone else's.
    const copy = (await request(newcomer, 'GET', '/api/v1/users/@me/export')).json<{
      signupReview: { createdAt: string; clearedAt: string | null } | null;
    }>();
    expect(copy.signupReview?.clearedAt).not.toBeNull();
    expect(Object.keys(copy.signupReview ?? {}).sort()).toEqual(['clearedAt', 'createdAt']);
  });

  it('the refused sign-ups are searched by email or by IP, and the search goes to the log without the query', async () => {
    const [ip, device] = [randomIp(), randomDevice()];
    const juan = await anonymous(ip, device);
    const issued = await sanction(staff, juan, 'ban');
    const { username, response } = emailSignup(randomIp(), device);
    isBlocked(await response);
    const email = `${username}@ejemplo.com`;

    const byEmail = await request(
      staff,
      'GET',
      `/api/admin/v1/signup-attempts?q=${encodeURIComponent(email.toUpperCase())}`,
    );
    expect(byEmail.statusCode, byEmail.body).toBe(200);
    const [found] = byEmail.json<AdminPage<AdminSignupAttempt>>().items;
    expect(found).toMatchObject({
      email,
      kind: 'device',
      device: `${device.slice(0, 6)}…`,
      sanction: { id: issued.id, user: { id: juan.id.toString() } },
    });
    const entry = await lastAuditEntryOf(staff, 'signup_attempts_search');
    expect(entry?.details).toEqual({ by: 'email', results: 1 });
    expect(entry?.reason).toBeNull();
    expect(JSON.stringify(entry?.details)).not.toContain(username);

    const byIp = (
      await request(staff, 'GET', `/api/admin/v1/signup-attempts?q=${found?.ip ?? ''}`)
    ).json<AdminPage<AdminSignupAttempt>>();
    expect(byIp.items.map((a) => a.id)).toContain(found?.id);

    // Neither an email nor an IP: 400. Empty: 400. Not staff: 403.
    expect((await request(staff, 'GET', '/api/admin/v1/signup-attempts?q=juan')).statusCode).toBe(
      400,
    );
    expect((await request(staff, 'GET', '/api/admin/v1/signup-attempts')).statusCode).toBe(400);
    expect(
      (await request(juan, 'GET', `/api/admin/v1/signup-attempts?q=${encodeURIComponent(email)}`))
        .statusCode,
    ).toBe(403);
  });

  it('the cleanup: attempts after 30 days, reviewed flags 30 days after, the rest after 90', async () => {
    const juan = await anonymous();
    const issued = await sanction(staff, juan, 'ban');
    const day = (n: number) => new Date(Date.now() - n * DAY);
    const attempt = (createdAt: Date) => ({
      id: generate(),
      blockId: 1n,
      kind: 'device' as const,
      sanctionId: BigInt(issued.id),
      email: null,
      ip: null,
      deviceId: null,
      createdAt,
    });
    const [oldAttempt, newAttempt] = [attempt(day(31)), attempt(day(29))];
    await db.insert(schema.signupAttempts).values([oldAttempt, newAttempt]);

    const accounts = [await anonymous(), await anonymous(), await anonymous(), await anonymous()];
    const flag = (i: number, createdAt: Date, clearedAt: Date | null) => ({
      id: generate(),
      userId: accounts[i]?.id ?? 0n,
      blockId: 1n,
      value: '203.0.113.9',
      sanctionId: BigInt(issued.id),
      sanctionedUserId: juan.id,
      createdAt,
      clearedAt,
      clearedBy: clearedAt === null ? null : staff.id,
    });
    const flags = [
      flag(0, day(40), day(31)), // reviewed 31 days ago: goes
      flag(1, day(40), day(29)), // reviewed 29 days ago: stays
      flag(2, day(91), null), // nobody reviewed it in 91 days: goes
      flag(3, day(89), null), // 89: stays
    ];
    await db.insert(schema.signupFlags).values(flags);

    expect(await cleanOldSignupAttempts()).toBeGreaterThanOrEqual(1);
    expect(await cleanOldSignupFlags()).toBeGreaterThanOrEqual(2);
    const attempts = await db
      .select({ id: schema.signupAttempts.id })
      .from(schema.signupAttempts)
      .where(inArray(schema.signupAttempts.id, [oldAttempt.id, newAttempt.id]))
      .limit(2);
    expect(attempts.map((a) => a.id)).toEqual([newAttempt.id]);
    const left = await db
      .select({ id: schema.signupFlags.id })
      .from(schema.signupFlags)
      .where(
        inArray(
          schema.signupFlags.id,
          flags.map((f) => f.id),
        ),
      )
      .limit(4);
    expect(left.map((f) => f.id).sort()).toEqual([flags[1]?.id, flags[3]?.id].sort());
  });
});

describe('the device mark', () => {
  it('a malformed one is ignored', async () => {
    const juan = await anonymous(randomIp(), 'esto-no-es-una-marca');
    const [session] = await db
      .select({ deviceId: schema.sessions.deviceId })
      .from(schema.sessions)
      .where(eq(schema.sessions.userId, juan.id))
      .limit(1);
    expect(session?.deviceId).toBeNull();
  });

  it('the gateway ticket sets it on a session that didn’t have it, and doesn’t change it afterwards', async () => {
    const juan = await anonymous();
    const read = async () =>
      (
        await db
          .select({ deviceId: schema.sessions.deviceId })
          .from(schema.sessions)
          .where(eq(schema.sessions.userId, juan.id))
          .limit(1)
      )[0]?.deviceId;
    expect(await read()).toBeNull();

    const device = randomDevice();
    const ticket = await request(juan, 'POST', '/api/v1/gateway/ticket', undefined, {
      [DEVICE_HEADER]: device,
    });
    expect(ticket.statusCode).toBe(200);
    expect(await read()).toBe(device);

    await request(juan, 'POST', '/api/v1/gateway/ticket', undefined, {
      [DEVICE_HEADER]: randomDevice(),
    });
    expect(await read()).toBe(device);
  });

  it('the browser can send it: it is in the CORS allowed headers', async () => {
    const response = await app.inject({
      method: 'OPTIONS',
      url: '/api/auth/sign-in/anonymous',
      headers: { origin: env.WEB_ORIGIN, 'access-control-request-method': 'POST' },
    });
    expect(response.headers['access-control-allow-headers']).toContain(DEVICE_HEADER);
  });
});
