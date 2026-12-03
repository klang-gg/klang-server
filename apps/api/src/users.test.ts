import { and, eq, schema } from '@klang/db';
import { ErrorCode, generate } from '@klang/shared';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { ApiError } from './errors.js';
import { claimAnonymousAccount } from './users.js';

/**
 * Integration against real Postgres. What is tested here (that the promotion
 * happens on the same row and that two attempts don't duplicate it) depends on a
 * WHERE clause and a unique index: against a test double nothing would be tested.
 *
 * Needs the infrastructure up:
 *   docker compose -f infra/docker-compose.yml up -d
 */
const suffix = Date.now().toString(36);
const created: bigint[] = [];

async function createAnonymousUser(): Promise<bigint> {
  const id = generate();
  await db.insert(schema.users).values({
    id,
    username: `guest-${id.toString(36)}`,
    displayName: 'Guest',
    email: `guest-${id.toString(36)}@anonymous.invalid`,
    isAnonymous: true,
  });
  created.push(id);
  return id;
}

function claimInput(id: bigint, name: string) {
  return {
    userId: id,
    username: `${name}-${suffix}`,
    displayName: 'Probador',
    email: `${name}-${suffix}@ejemplo.com`,
    password: 'contrasena-de-prueba',
  };
}

afterAll(async () => {
  if (created.length > 0) {
    await sql`DELETE FROM users WHERE id = ANY(${created.map(String)}::bigint[])`;
  }
  await sql.end();
});

describe('claimAnonymousAccount', () => {
  let userId: bigint;

  beforeEach(async () => {
    userId = await createAnonymousUser();
  });

  it('converts the account without changing the id or creating another row', async () => {
    const input = claimInput(userId, 'promocion');
    await claimAnonymousAccount(input);

    const [user] = await db.select().from(schema.users).where(eq(schema.users.id, userId));
    expect(user?.id).toBe(userId);
    expect(user?.isAnonymous).toBe(false);
    expect(user?.email).toBe(input.email);
    expect(user?.username).toBe(input.username);

    const rows = await db.select().from(schema.users).where(eq(schema.users.email, input.email));
    expect(rows).toHaveLength(1);
  });

  it('stores the password in accounts with the credential provider, not in users', async () => {
    await claimAnonymousAccount(claimInput(userId, 'credencial'));

    const [account] = await db
      .select()
      .from(schema.accounts)
      .where(and(eq(schema.accounts.userId, userId), eq(schema.accounts.providerId, 'credential')));

    expect(account).toBeDefined();
    expect(account?.password).toBeTruthy();
    // Hashed, never in plain text.
    expect(account?.password).not.toContain('contrasena-de-prueba');
  });

  it('the same account cannot be claimed twice', async () => {
    await claimAnonymousAccount(claimInput(userId, 'primera'));

    await expect(claimAnonymousAccount(claimInput(userId, 'segunda'))).rejects.toMatchObject({
      code: ErrorCode.ACCOUNT_ALREADY_CLAIMED,
    });
  });

  it('rejects a username that already exists, case-insensitively', async () => {
    const taken = claimInput(userId, 'repetido');
    await claimAnonymousAccount(taken);

    const other = await createAnonymousUser();
    const collision = { ...claimInput(other, 'otro'), username: taken.username.toUpperCase() };

    await expect(claimAnonymousAccount(collision)).rejects.toMatchObject({
      code: ErrorCode.USERNAME_TAKEN,
    });
  });

  it('rejects an email that already exists', async () => {
    const taken = claimInput(userId, 'correo');
    await claimAnonymousAccount(taken);

    const other = await createAnonymousUser();
    const collision = { ...claimInput(other, 'otrocorreo'), email: taken.email };

    await expect(claimAnonymousAccount(collision)).rejects.toBeInstanceOf(ApiError);
    await expect(claimAnonymousAccount(collision)).rejects.toMatchObject({
      code: ErrorCode.EMAIL_TAKEN,
    });
  });
});
