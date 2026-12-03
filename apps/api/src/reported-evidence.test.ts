import { eq, schema } from '@klang/db';
import { generate } from '@klang/shared';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { disposeAttachmentObjects, keysByMessage } from './attachment-disposal.js';
import { db, sql } from './db.js';
import { env } from './env.js';
import { preserveReportedEvidence } from './evidence.js';
import { logger } from './logger.js';
import { valkey } from './valkey.js';

/**
 * Keeping the files of a reported message when its author deletes it (docs/09, deleted files;
 * evidence.ts): with an open report and no evidence bucket, it says so in the logs and the
 * deletion goes on; without a report, nothing is looked at twice. With the bucket set up
 * (production), the copy goes to `reports/{id}/` — that path needs R2 and isn't run here.
 *
 * Needs the infrastructure up (Postgres and Valkey); only cleans up what it creates.
 */
const created: bigint[] = [];

afterAll(async () => {
  for (const id of created) await db.delete(schema.reports).where(eq(schema.reports.id, id));
  await sql.end();
  valkey.disconnect();
});

async function openReportOn(messageId: bigint): Promise<bigint> {
  const id = generate();
  await db.insert(schema.reports).values({
    id,
    reporterId: generate(),
    targetType: 'message',
    messageId,
    reason: 'illegal',
    priority: 1,
  });
  created.push(id);
  return id;
}

describe('the files of a reported message, before deleting them', () => {
  it('without an open report, nothing to keep and nothing logged', async () => {
    const warn = vi.spyOn(logger, 'warn');
    await preserveReportedEvidence(new Map([[generate(), ['attachments/1/2']]]));
    expect(warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('reported message'),
    );
    warn.mockRestore();
  });

  it.skipIf(env.R2_EVIDENCE_BUCKET !== undefined)(
    'with an open report and no evidence bucket, it says so and the deletion goes on',
    async () => {
      const messageId = generate();
      const reportId = await openReportOn(messageId);
      const warn = vi.spyOn(logger, 'warn');
      await expect(
        disposeAttachmentObjects([`attachments/${generate().toString()}/missing`], { messageId }),
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        expect.objectContaining({ reports: [reportId.toString()], objects: 1 }),
        'no evidence bucket: the files of a reported message are deleted without a copy',
      );
      warn.mockRestore();
    },
  );

  it.skipIf(env.R2_EVIDENCE_BUCKET !== undefined)(
    'in a batch, the reported message is found whichever it is, in one look',
    async () => {
      // Three messages removed together; only the second (and the third, twice) is reported.
      const [first, second, third] = [generate(), generate(), generate()];
      const secondReport = await openReportOn(second);
      const thirdReport = await openReportOn(third);
      await openReportOn(third);
      const { keys, context } = keysByMessage([
        { messageId: first, keys: ['attachments/1/a'] },
        { messageId: second, keys: ['attachments/2/a', 'attachments/2/b'] },
        { messageId: third, keys: ['attachments/3/a'] },
        { messageId: generate(), keys: [] },
      ]);
      expect(keys).toHaveLength(4);
      const warn = vi.spyOn(logger, 'warn');
      await preserveReportedEvidence('messages' in context ? context.messages : new Map());
      // Each reported message once, with its oldest open report; the first isn't reported.
      expect(warn).toHaveBeenCalledWith(
        { reports: [secondReport.toString(), thirdReport.toString()], objects: 3 },
        'no evidence bucket: the files of a reported message are deleted without a copy',
      );
      warn.mockRestore();
    },
  );

  it('a closed report keeps nothing', async () => {
    const messageId = generate();
    const reportId = await openReportOn(messageId);
    await db
      .update(schema.reports)
      .set({ status: 'resolved', resolvedAt: new Date() })
      .where(eq(schema.reports.id, reportId));
    const warn = vi.spyOn(logger, 'warn');
    await preserveReportedEvidence(new Map([[messageId, ['attachments/1/2']]]));
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
