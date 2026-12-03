/**
 * The evidence of the restricted cases (docs/02, the evidence of the restricted cases): in a
 * restricted decision (child safety, terrorism) an image isn't deleted just like that. First
 * it's copied, server side and without downloading it, to a **private bucket without a public
 * domain** (`R2_EVIDENCE_BUCKET`) under
 * `decisions/{decisionId}/`, and only then the public one is deleted, as always. The copy is
 * deleted when the report's legal hold ends or, without one, 90 days after the decision.
 *
 * Without the bucket set up, nothing is copied and nothing restricted with an image can be
 * decided: `EVIDENCE_STORAGE_UNAVAILABLE` (503). No infrastructure is created from here.
 *
 * The same bucket keeps, under `reports/{reportId}/`, the files of a message that's deleted
 * while an open report points at it (`preserveReportedEvidence`, the hook of
 * attachment-disposal.ts): the staff still sees what was reported after its author deletes it.
 * Those copies last while the report is open, then 90 days after it's resolved, or until its
 * legal hold ends if that's later.
 */
import {
  DeleteObjectsCommand,
  CopyObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { and, asc, eq, gt, inArray, schema } from '@klang/db';
import { ErrorCode, generate, timestampOf } from '@klang/shared';

import { db } from './db.js';
import { env } from './env.js';
import { ApiError } from './errors.js';
import { logger } from './logger.js';
import { valkey } from './valkey.js';

/** How long the copy is kept without a legal hold. */
export const EVIDENCE_DAYS = 90;
const PREFIX = 'decisions/';
const REPORTS_PREFIX = 'reports/';

let client: S3Client | null = null;
function evidenceClient(): S3Client {
  client ??= new S3Client({
    region: 'auto',
    endpoint: env.R2_ENDPOINT,
    forcePathStyle: true,
    credentials: {
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    },
  });
  return client;
}

/** Whether the private evidence storage is set up here. */
export function evidenceAvailable(): boolean {
  return env.R2_EVIDENCE_BUCKET !== undefined;
}

/** 503 if a restricted image has to be kept and there's nowhere to keep it. */
export function requireEvidenceStorage(): string {
  const bucket = env.R2_EVIDENCE_BUCKET;
  if (bucket === undefined) {
    throw new ApiError(ErrorCode.EVIDENCE_STORAGE_UNAVAILABLE, 503, {
      evidence: 'R2_EVIDENCE_BUCKET isn’t set up: a restricted image can’t be removed.',
    });
  }
  return bucket;
}

/**
 * Copies the objects (keys of the attachments bucket) to the evidence bucket, under the
 * decision. Throws if one fails: then nothing is removed and the decision isn't taken.
 */
export async function preserveEvidence(decisionId: bigint, keys: readonly string[]): Promise<void> {
  if (keys.length === 0) return;
  const bucket = requireEvidenceStorage();
  for (const key of keys) {
    await evidenceClient().send(
      new CopyObjectCommand({
        Bucket: bucket,
        CopySource: `${env.R2_BUCKET}/${key}`,
        Key: `${PREFIX}${decisionId.toString()}/${key}`,
      }),
    );
  }
}

/**
 * Before messages' files are deleted (attachment-disposal.ts): the files of each message an
 * open report points at are copied to `reports/{reportId}/` (the oldest open report of that
 * message). One query for the whole batch, whatever its size. Without the bucket, a log line
 * and nothing else (the deletion goes on: keeping reported content public weighs more). A copy
 * that fails is logged and doesn't stop the deletion either.
 */
export async function preserveReportedEvidence(
  byMessage: ReadonlyMap<bigint, readonly string[]>,
): Promise<number> {
  const messageIds = [...byMessage].flatMap(([id, keys]) => (keys.length > 0 ? [id] : []));
  if (messageIds.length === 0) return 0;
  // `reports` has no index on `message_id`: the open ones are a handful and
  // `reports_queue_idx` starts with `status`, so this reads only the open queue.
  const reports = await db
    .select({ id: schema.reports.id, messageId: schema.reports.messageId })
    .from(schema.reports)
    .where(and(eq(schema.reports.status, 'open'), inArray(schema.reports.messageId, messageIds)))
    .orderBy(asc(schema.reports.id))
    .limit(1000);
  const reportOf = new Map<bigint, bigint>();
  for (const report of reports) {
    if (report.messageId !== null && !reportOf.has(report.messageId)) {
      reportOf.set(report.messageId, report.id);
    }
  }
  if (reportOf.size === 0) return 0;
  const bucket = env.R2_EVIDENCE_BUCKET;
  if (bucket === undefined) {
    logger.warn(
      {
        reports: [...reportOf.values()].map(String),
        objects: [...reportOf.keys()].reduce((n, id) => n + (byMessage.get(id)?.length ?? 0), 0),
      },
      'no evidence bucket: the files of a reported message are deleted without a copy',
    );
    return 0;
  }
  let copied = 0;
  for (const [messageId, reportId] of reportOf) {
    for (const key of byMessage.get(messageId) ?? []) {
      await evidenceClient()
        .send(
          new CopyObjectCommand({
            Bucket: bucket,
            CopySource: `${env.R2_BUCKET}/${key}`,
            Key: `${REPORTS_PREFIX}${reportId.toString()}/${key}`,
          }),
        )
        .then(() => {
          copied += 1;
        })
        .catch((error: unknown) => {
          logger.error(
            { err: error, report: reportId.toString() },
            'failed to keep the file of a reported message',
          );
        });
    }
  }
  return copied;
}

/** The decisions (or reports) that have a copy, from the bucket's listing (`decisions/{id}/`). */
async function decisionsWithEvidence(bucket: string, prefix = PREFIX): Promise<bigint[]> {
  const ids: bigint[] = [];
  let token: string | undefined;
  do {
    const page = await evidenceClient().send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        Delimiter: '/',
        ContinuationToken: token,
        MaxKeys: 1000,
      }),
    );
    for (const entry of page.CommonPrefixes ?? []) {
      const id = entry.Prefix?.slice(prefix.length, -1);
      if (id !== undefined && /^\d{1,20}$/.test(id)) ids.push(BigInt(id));
    }
    token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
  } while (token !== undefined && ids.length < 10_000);
  return ids;
}

async function deletePrefix(bucket: string, decisionId: bigint, under = PREFIX): Promise<void> {
  const prefix = `${under}${decisionId.toString()}/`;
  const page = await evidenceClient().send(
    new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, MaxKeys: 1000 }),
  );
  const keys = (page.Contents ?? []).flatMap((o) => (o.Key === undefined ? [] : [{ Key: o.Key }]));
  if (keys.length === 0) return;
  await evidenceClient().send(
    new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys, Quiet: true } }),
  );
}

/**
 * Deletes the copies whose time is up: 90 days after the decision, unless its report has a
 * legal hold that lasts longer. Restricted decisions are few: the listing is the index.
 */
export async function cleanExpiredEvidence(now = Date.now()): Promise<number> {
  const bucket = env.R2_EVIDENCE_BUCKET;
  if (bucket === undefined) return 0;
  const due = (await decisionsWithEvidence(bucket)).filter(
    (id) => timestampOf(id) < now - EVIDENCE_DAYS * 86_400_000,
  );
  const reports = await cleanExpiredReportEvidence(bucket, now);
  if (due.length === 0) return reports;
  const held = await db
    .select({ id: schema.platformSanctions.id })
    .from(schema.platformSanctions)
    .innerJoin(schema.reports, eq(schema.reports.id, schema.platformSanctions.reportId))
    .where(
      and(
        inArray(schema.platformSanctions.id, due),
        gt(schema.reports.legalHoldUntil, new Date(now)),
      ),
    )
    .limit(due.length);
  const keep = new Set(held.map((row) => row.id));
  let deleted = 0;
  for (const id of due) {
    if (keep.has(id)) continue;
    await deletePrefix(bucket, id);
    deleted += 1;
  }
  return deleted + reports;
}

/**
 * The copies of reported messages' files (`reports/{id}/`) whose time is up: the report was
 * closed (or is gone) more than 90 days ago and has no legal hold that lasts longer.
 */
async function cleanExpiredReportEvidence(bucket: string, now: number): Promise<number> {
  const ids = await decisionsWithEvidence(bucket, REPORTS_PREFIX);
  if (ids.length === 0) return 0;
  const rows = await db
    .select({
      id: schema.reports.id,
      status: schema.reports.status,
      resolvedAt: schema.reports.resolvedAt,
      legalHoldUntil: schema.reports.legalHoldUntil,
    })
    .from(schema.reports)
    .where(inArray(schema.reports.id, ids))
    .limit(ids.length);
  const byId = new Map(rows.map((row) => [row.id, row]));
  let deleted = 0;
  for (const id of ids) {
    const row = byId.get(id);
    const keep =
      row !== undefined &&
      (row.status === 'open' ||
        (row.legalHoldUntil !== null && row.legalHoldUntil.getTime() > now) ||
        (row.resolvedAt !== null && row.resolvedAt.getTime() > now - EVIDENCE_DAYS * 86_400_000));
    if (keep) continue;
    await deletePrefix(bucket, id, REPORTS_PREFIX);
    deleted += 1;
  }
  return deleted;
}

const EVERY_MS = 60 * 60 * 1000;
const LOCK = 'evidence:cleanup:lock';

/** Every hour, in a single API instance (the one that takes the lock). */
export function scheduleEvidenceCleanup(): () => void {
  if (!evidenceAvailable()) return () => undefined;
  const run = (): void => {
    void (async () => {
      const taken = await valkey.set(LOCK, generate().toString(), 'PX', EVERY_MS - 60_000, 'NX');
      if (taken !== 'OK') return;
      const deleted = await cleanExpiredEvidence();
      if (deleted > 0) logger.info({ deleted }, 'expired restricted evidence deleted');
    })().catch((error: unknown) => {
      logger.error({ err: error }, 'failed to delete the expired restricted evidence');
    });
  };
  const timer = setInterval(run, EVERY_MS);
  timer.unref();
  run();
  return () => {
    clearInterval(timer);
  };
}
