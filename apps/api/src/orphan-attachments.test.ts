import { eq, inArray, schema } from '@klang/db';
import { fromTimestamp, generate } from '@klang/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { db, sql } from './db.js';
import { env } from './env.js';
import { ORPHAN_LIFETIME_MS, cleanOrphanAttachments } from './orphan-attachments.js';
import { buildServer } from './server.js';
import { createUploadUrl, headObject, publicUrlFor } from './storage.js';
import { valkey } from './valkey.js';

/**
 * The sweep of orphan attachments against the development database and storage: whatever
 * has gone more than a day without a message goes (row and object), and what is recent or
 * already in a message stays.
 *
 * Needs the infrastructure up (Postgres, Valkey and MinIO).
 */
let app: FastifyInstance;
let uploaderId: bigint;

beforeAll(async () => {
  app = buildServer();
  await app.ready();
  const signup = await app.inject({
    method: 'POST',
    url: '/api/auth/sign-in/anonymous',
    remoteAddress: '10.77.0.41',
    headers: { origin: env.WEB_ORIGIN, 'content-type': 'application/json' },
    payload: '{}',
  });
  uploaderId = BigInt(signup.json<{ user: { id: string } }>().user.id);
}, 30_000);

afterAll(async () => {
  await app.close();
  await sql.end();
  valkey.disconnect();
});

/** An attachment with its file really uploaded, created at the given instant. */
async function attachment(createdMsAgo: number, messageId: bigint | null) {
  const id =
    createdMsAgo === 0
      ? generate()
      : fromTimestamp(Date.now() - createdMsAgo) + BigInt(Math.floor(Math.random() * 4_000_000));
  const r2Key = `adjuntos/${uploaderId.toString()}/${id.toString()}`;
  const bytes = new TextEncoder().encode(`adjunto ${id.toString()}`);
  await db.insert(schema.attachments).values({
    id,
    messageId,
    uploaderId,
    filename: 'nota.txt',
    contentType: 'application/octet-stream',
    sizeBytes: bytes.length,
    r2Key,
  });
  const url = await createUploadUrl(r2Key, 'application/octet-stream', {
    contentLength: bytes.length,
  });
  const upload = await fetch(url, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream' },
    body: bytes,
  });
  expect(upload.ok).toBe(true);
  return { id, r2Key };
}

describe('cleanOrphanAttachments', () => {
  it('deletes the orphans older than a day, row and file, and nothing else', async () => {
    const TWO_DAYS = 2 * 24 * 60 * 60 * 1000;
    const old = await attachment(TWO_DAYS, null);
    const recent = await attachment(0, null);
    const sent = await attachment(TWO_DAYS, generate());

    const deleted = await cleanOrphanAttachments(new Date(Date.now() - ORPHAN_LIFETIME_MS));
    expect(deleted).toBeGreaterThanOrEqual(1);

    const remaining = await db
      .select({ id: schema.attachments.id })
      .from(schema.attachments)
      .where(inArray(schema.attachments.id, [old.id, recent.id, sent.id]))
      .limit(3);
    expect(remaining.map((row) => row.id).sort()).toEqual([recent.id, sent.id].sort());

    expect(await headObject(old.r2Key)).toBeNull();
    expect((await fetch(publicUrlFor(old.r2Key))).status).toBe(404);
    expect(await headObject(recent.r2Key)).not.toBeNull();
    expect(await headObject(sent.r2Key)).not.toBeNull();

    // A second pass finds nothing else of its own.
    await cleanOrphanAttachments(new Date(Date.now() - ORPHAN_LIFETIME_MS));
    const stillThere = await db
      .select({ id: schema.attachments.id })
      .from(schema.attachments)
      .where(eq(schema.attachments.uploaderId, uploaderId))
      .limit(10);
    expect(stillThere).toHaveLength(2);
  });
});
