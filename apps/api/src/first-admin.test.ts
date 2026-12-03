import { eq, inArray, schema } from '@klang/db';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db } from './db.js';
import { env } from './env.js';
import { createFirstAdmin, type FirstAdminResult } from './first-admin.js';
import { buildServer } from './server.js';

/**
 * The first admin of a self-hosted install (0.0.30, docs/14) against the real database. The
 * development database already has admins (other suites make them), so each case runs in a
 * transaction that starts by taking them away and always rolls back: nothing it does stays.
 */
const ip = `10.${String(Math.floor(Math.random() * 250))}.${String(Math.floor(Math.random() * 250))}.27`;
const created: bigint[] = [];
let app: FastifyInstance;

class Rollback extends Error {}

/** `createFirstAdmin` in a transaction with no admins, then rolled back. */
async function withoutAdmins(
  run: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<void>,
): Promise<void> {
  await db
    .transaction(async (tx) => {
      await tx.delete(schema.staffMembers).where(eq(schema.staffMembers.role, 'admin'));
      await run(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
}

async function registered(): Promise<{ id: bigint; username: string; email: string }> {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const username = `fa${suffix}`;
  const email = `fa${suffix}@example.test`;
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    remoteAddress: ip,
    headers: { origin: env.WEB_ORIGIN, 'content-type': 'application/json' },
    payload: JSON.stringify({ email, password: 'a-long-enough-password', name: 'First', username }),
  });
  expect(response.statusCode).toBe(200);
  const [user] = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.username, username))
    .limit(1);
  if (!user) throw new Error('no user');
  created.push(user.id);
  return { id: user.id, username, email };
}

async function anonymous(): Promise<bigint> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-in/anonymous',
    remoteAddress: ip,
    headers: { origin: env.WEB_ORIGIN, 'content-type': 'application/json' },
    payload: '{}',
  });
  expect(response.statusCode).toBe(200);
  const body = response.json<{ user: { id: string } }>();
  const id = BigInt(body.user.id);
  created.push(id);
  return id;
}

beforeAll(async () => {
  app = buildServer();
  await app.ready();
});

afterAll(async () => {
  if (created.length > 0) {
    await db.delete(schema.users).where(inArray(schema.users.id, created));
  }
  await app.close();
});

describe('createFirstAdmin', () => {
  it('makes a registered account the admin, by username or by email, without 2FA yet', async () => {
    const person = await registered();
    for (const who of [person.username, person.email.toUpperCase()]) {
      await withoutAdmins(async (tx) => {
        const result = await createFirstAdmin(tx, who);
        expect(result).toEqual({ ok: true, username: person.username, twoFactorEnabled: false });
        const [row] = await tx
          .select()
          .from(schema.staffMembers)
          .where(eq(schema.staffMembers.userId, person.id))
          .limit(1);
        expect(row?.role).toBe('admin');
        expect(row?.createdBy).toBeNull();
      });
    }
  });

  it('only the first one: with an admin already there it refuses', async () => {
    const first = await registered();
    const second = await registered();
    await withoutAdmins(async (tx) => {
      expect((await createFirstAdmin(tx, first.username)).ok).toBe(true);
      const again = await createFirstAdmin(tx, second.username);
      expect(again).toEqual({ ok: false, reason: 'admin-exists' });
      const rows = await tx
        .select()
        .from(schema.staffMembers)
        .where(eq(schema.staffMembers.userId, second.id))
        .limit(1);
      expect(rows).toHaveLength(0);
    });
  });

  it('refuses an unknown name and a guest account, which has no password for 2FA', async () => {
    const guest = await anonymous();
    const [row] = await db
      .select({ username: schema.users.username })
      .from(schema.users)
      .where(eq(schema.users.id, guest))
      .limit(1);
    await withoutAdmins(async (tx) => {
      const results: FirstAdminResult[] = [
        await createFirstAdmin(tx, `nobody-${String(Date.now())}`),
        await createFirstAdmin(tx, row?.username ?? ''),
      ];
      expect(results).toEqual([
        { ok: false, reason: 'not-found' },
        { ok: false, reason: 'anonymous' },
      ]);
    });
  });

  it('leaves the database as it was (the transaction rolls back)', async () => {
    const admins = await db
      .select({ userId: schema.staffMembers.userId })
      .from(schema.staffMembers)
      .where(inArray(schema.staffMembers.userId, created))
      .limit(10);
    expect(admins).toHaveLength(0);
  });
});
