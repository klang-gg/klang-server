/**
 * The closed beta (phase 9; docs/02, closed beta): generating codes, listing them,
 * revoking them and spending them when creating an account.
 */
import { randomInt } from 'node:crypto';

import { and, desc, eq, gt, inArray, isNull, lt, or, schema, sql } from '@klang/db';
import {
  BETA_ALPHABET,
  BETA_HEADER,
  BETA_ERRORS,
  ErrorCode,
  BETA_CODE_LENGTH,
  generate,
  normalizeBetaCode,
  type AdminBetaCode,
  type CreateBetaCodes,
} from '@klang/shared';
import { APIError } from 'better-auth/api';

import { db } from './db.js';
import { ApiError } from './errors.js';

const DAY_MS = 86_400_000;
/** Codes per page in the admin panel. */
export const BETA_PAGE_SIZE = 50;

type CodeRow = typeof schema.betaInvites.$inferSelect;

function randomCode(): string {
  return Array.from({ length: BETA_CODE_LENGTH }, () =>
    BETA_ALPHABET.charAt(randomInt(BETA_ALPHABET.length)),
  ).join('');
}

/** Creates N codes at once. A collision (31^10 possible) is simply retried. */
export async function createBetaCodes(
  input: CreateBetaCodes,
  createdBy: bigint | null,
): Promise<CodeRow[]> {
  const expiresAt =
    input.validDays === null ? null : new Date(Date.now() + input.validDays * DAY_MS);
  for (let attempt = 0; attempt < 3; attempt++) {
    const rows = Array.from({ length: input.count }, () => ({
      id: generate(),
      code: randomCode(),
      note: input.note === undefined || input.note === '' ? null : input.note,
      maxUses: input.maxUses,
      expiresAt,
      createdBy,
    }));
    const created = await db
      .insert(schema.betaInvites)
      .values(rows)
      .onConflictDoNothing({ target: schema.betaInvites.code })
      .returning();
    if (created.length === rows.length) return created;
    // Some clashed: the ones that did get in are deleted and it rolls again, to return N.
    await db.delete(schema.betaInvites).where(
      inArray(
        schema.betaInvites.id,
        created.map((c) => c.id),
      ),
    );
  }
  throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
}

export function isBetaCodeActive(row: CodeRow, now = Date.now()): boolean {
  return (
    row.revokedAt === null &&
    (row.expiresAt === null || row.expiresAt.getTime() > now) &&
    row.uses < row.maxUses
  );
}

/** The codes, newest to oldest, by cursor. */
export async function listBetaCodes(before?: bigint): Promise<AdminBetaCode[]> {
  const rows = await db
    .select({
      code: schema.betaInvites,
      author: { id: schema.users.id, username: schema.users.username },
    })
    .from(schema.betaInvites)
    .leftJoin(schema.users, eq(schema.users.id, schema.betaInvites.createdBy))
    .where(before === undefined ? undefined : lt(schema.betaInvites.id, before))
    .orderBy(desc(schema.betaInvites.id))
    .limit(BETA_PAGE_SIZE);
  return rows.map(({ code, author }) => toAdminBetaCode(code, author));
}

export function toAdminBetaCode(
  row: CodeRow,
  author: { id: bigint; username: string } | null = null,
): AdminBetaCode {
  return {
    id: row.id.toString(),
    code: row.code,
    note: row.note,
    maxUses: row.maxUses,
    uses: row.uses,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    createdBy: author ? { id: author.id.toString(), username: author.username } : null,
    active: isBetaCodeActive(row),
  };
}

/** Revokes a code by id or by the code itself. Returns the row, or null if it doesn't exist. */
export async function revokeBetaCode(which: {
  id?: bigint;
  code?: string;
}): Promise<CodeRow | null> {
  const [row] = await db
    .update(schema.betaInvites)
    .set({ revokedAt: new Date() })
    .where(
      and(
        which.id === undefined
          ? eq(schema.betaInvites.code, normalizeBetaCode(which.code ?? ''))
          : eq(schema.betaInvites.id, which.id),
        isNull(schema.betaInvites.revokedAt),
      ),
    )
    .returning();
  return row ?? null;
}

/**
 * Spends one use of the code, if it's valid. A single `UPDATE` with all the conditions in
 * the `WHERE`: two signups at once can't go over the maximum.
 */
export async function consumeBetaCode(text: string): Promise<boolean> {
  const code = normalizeBetaCode(text);
  if (code.length !== BETA_CODE_LENGTH) return false;
  const spent = await db
    .update(schema.betaInvites)
    .set({ uses: sql`${schema.betaInvites.uses} + 1` })
    .where(
      and(
        eq(schema.betaInvites.code, code),
        isNull(schema.betaInvites.revokedAt),
        or(isNull(schema.betaInvites.expiresAt), gt(schema.betaInvites.expiresAt, new Date())),
        lt(schema.betaInvites.uses, schema.betaInvites.maxUses),
      ),
    )
    .returning({ id: schema.betaInvites.id });
  return spent.length > 0;
}

/**
 * Better Auth calls it before creating any user with the beta closed: without a valid code
 * in the header, there's no account. The web reads the error by its `code`.
 *
 * The use is spent here, before inserting: if the insert failed afterwards (a name taken
 * in between), that use is lost. It's rare and cheap, and the opposite (spending it
 * afterwards) would let two people sneak in with the last use.
 */
export async function requireBetaCode(headers: Headers | null | undefined): Promise<void> {
  const code = headers?.get(BETA_HEADER) ?? '';
  if (code.trim() === '') {
    throw new APIError('FORBIDDEN', {
      code: BETA_ERRORS.missing,
      message: 'Klang is in closed beta: you need an invite code.',
    });
  }
  if (!(await consumeBetaCode(code))) {
    throw new APIError('FORBIDDEN', {
      code: BETA_ERRORS.invalid,
      message:
        'That invite code isn’t valid: it doesn’t exist, has expired or has already been used.',
    });
  }
}
