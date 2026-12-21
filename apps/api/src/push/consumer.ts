/**
 * The phone's notifications' consumer (docs/01, the phone's notifications): it reads the queue
 * (`push:queue`, queue.ts), decides who to notify (recipients.ts) and sends to Apple and Google.
 *
 * It runs inside each API process (index.ts), only if push is configured: a Valkey consumer group
 * shares the jobs between the instances, so adding APIs adds consumers and no job is handled
 * twice. A job an instance took and never finished (it stopped halfway) is taken by another after
 * a minute (`XAUTOCLAIM`); one older than two minutes is no longer news and is dropped.
 *
 * For each phone of each recipient:
 * - **Not if its app is open**: its session has a gateway connection (`gw:live:{sessionId}`, the
 *   gateway writes it, docs/02). The app closes its connection when it goes to the background
 *   (apps/mobile, lifecycle.ts), so a phone in a pocket gets them within a second.
 * - **A limit per person and minute** (`PER_MINUTE`): beyond it, nothing until the next minute.
 * - **Grouped by conversation**: a newer one replaces the older one on screen, and only the first
 *   of a burst sounds (`push:burst`, 30 s); the rest arrive quiet.
 * - **The icon's number**: mentions and unread DMs, as the web's rail (devices.ts, `badgesOf`).
 */
import { hostname } from 'node:os';

import {
  DEFAULT_LANGUAGE,
  isLanguage,
  liveSessionKey,
  timestampOf,
  type Language,
  type PushPlatform,
} from '@klang/shared';

import { logger } from '../logger.js';
import { reportError } from '../sentry.js';
import { valkey } from '../valkey.js';

import { createTransports, pushEnabled } from './config.js';
import {
  badgesOf,
  deleteDevices,
  deleteExpiredDevices,
  devicesOf,
  type Device,
} from './devices.js';
import { hiddenText, mentionNames, pushText, pushTitle } from './notification.js';
import { PUSH_STREAM, pushJobSchema, type PushJob } from './queue.js';
import { placeOf, pushRecipients, type PushRecipient } from './recipients.js';
import type { PushNotification, PushTransport } from './types.js';

export const PUSH_GROUP = 'push';
/** Notifications per person and minute, at most. */
export const PER_MINUTE = 20;
/** After a notification that sounded, the same conversation's arrive quiet this long. */
export const BURST_SECONDS = 30;
/** A job older than this (from its message's time) is dropped: it's no longer news. */
const MAX_AGE_MS = 2 * 60_000;
/** Jobs read at once. */
const BATCH = 10;
/** How long a read waits for jobs before trying again (and seeing if it has to stop). */
const BLOCK_MS = 5_000;
/** A job taken by an instance that didn't finish it goes to another after this long. */
const CLAIM_AFTER_MS = 60_000;
const SWEEP_EVERY_MS = 60 * 60_000;
const SWEEP_LOCK = 'push:sweep:lock';

export type Transports = Partial<Record<PushPlatform, PushTransport>>;

export interface PushOutcome {
  /** Notifications Apple or Google accepted. */
  readonly sent: number;
  /** Devices deleted because their token or their session no longer works. */
  readonly deleted: number;
  /** Why nothing was sent, when nothing was. */
  readonly skipped?: 'stale' | 'gone' | 'nobody' | 'open' | 'limited';
}

/** Handles one message's job. Exported for the tests, which give it fake transports. */
export async function handlePushJob(
  job: PushJob,
  transports: Transports,
  now: number = Date.now(),
): Promise<PushOutcome> {
  if (now - timestampOf(BigInt(job.messageId)) > MAX_AGE_MS) {
    return { sent: 0, deleted: 0, skipped: 'stale' };
  }
  const place = await placeOf(BigInt(job.channelId));
  if (place === null) return { sent: 0, deleted: 0, skipped: 'gone' };
  const recipients = await pushRecipients(job, place);
  if (recipients.length === 0) return { sent: 0, deleted: 0, skipped: 'nobody' };

  const byUser = new Map(recipients.map((r) => [r.userId, r]));
  const { live, expired } = await devicesOf([...byUser.keys()]);
  const reachable = live.filter((device) => transports[device.platform] !== undefined);
  const closed = await appClosed(reachable);
  if (closed.length === 0) {
    await deleteDevices(expired);
    return { sent: 0, deleted: expired.length, skipped: 'open' };
  }

  const allowance = await allowances(
    [...new Set(closed.map((d) => d.userId))],
    BigInt(job.channelId),
    now,
  );
  const targets = closed.filter((device) => allowance.get(device.userId) !== undefined);
  if (targets.length === 0) {
    await deleteDevices(expired);
    return { sent: 0, deleted: expired.length, skipped: 'limited' };
  }

  const [badges, names] = await Promise.all([
    badgesOf([...new Set(targets.map((d) => d.userId))]),
    mentionNames(job),
  ]);

  const invalid: bigint[] = [];
  let sent = 0;
  await Promise.all(
    targets.map(async (device) => {
      const recipient = byUser.get(device.userId);
      const transport = transports[device.platform];
      if (recipient === undefined || transport === undefined) return;
      const language = languageFor(recipient, device);
      const notification: PushNotification = {
        title: pushTitle(job, place, language),
        body: recipient.showText ? pushText(job, names, language) : hiddenText(recipient, language),
        badge: badges.get(device.userId) ?? 0,
        sound: allowance.get(device.userId) === 'sound',
        group: job.channelId,
        data: { channelId: job.channelId, messageId: job.messageId, guildId: job.guildId },
      };
      const result = await transport.send(device.token, notification);
      if (result.ok) {
        sent += 1;
        return;
      }
      if (result.invalidToken) invalid.push(device.id);
      else {
        logger.warn(
          { platform: device.platform, status: result.status, reason: result.reason },
          'a push notification was refused',
        );
      }
    }),
  );
  await deleteDevices([...expired, ...invalid]);
  return { sent, deleted: expired.length + invalid.length };
}

/** The account's language or, if it follows the device, the phone app's. */
function languageFor(recipient: PushRecipient, device: Device): Language {
  if (recipient.language !== null) return recipient.language;
  return isLanguage(device.locale) ? device.locale : DEFAULT_LANGUAGE;
}

/** The phones whose app isn't open now (their session has no gateway connection). One trip. */
async function appClosed(devices: readonly Device[]): Promise<Device[]> {
  if (devices.length === 0) return [];
  const read = valkey.pipeline();
  for (const device of devices) read.exists(liveSessionKey(device.sessionId.toString()));
  const results = (await read.exec()) ?? [];
  return devices.filter((_device, i) => results[i]?.[1] !== 1);
}

/**
 * Who may still get one this minute, and whether it sounds (the first of a burst in this
 * conversation) or arrives quiet. One trip: each one's minute counter and the burst's mark.
 */
async function allowances(
  userIds: readonly bigint[],
  channelId: bigint,
  now: number,
): Promise<Map<bigint, 'sound' | 'quiet'>> {
  const minute = Math.floor(now / 60_000);
  const write = valkey.multi();
  for (const userId of userIds) {
    const counter = `push:rate:${userId.toString()}:${String(minute)}`;
    write.incr(counter).expire(counter, 120);
    write.set(
      `push:burst:${userId.toString()}:${channelId.toString()}`,
      '1',
      'EX',
      BURST_SECONDS,
      'NX',
    );
  }
  const results = (await write.exec()) ?? [];
  const allowed = new Map<bigint, 'sound' | 'quiet'>();
  userIds.forEach((userId, i) => {
    const count = Number(results[i * 3]?.[1] ?? 0);
    if (count > PER_MINUTE) return;
    allowed.set(userId, results[i * 3 + 2]?.[1] === 'OK' ? 'sound' : 'quiet');
  });
  return allowed;
}

type StreamEntry = [id: string, fields: string[]];

/** A stream entry's job, or `null` if it isn't one (it's dropped). */
function jobOf(fields: readonly string[]): PushJob | null {
  const at = fields.indexOf('job');
  if (at === -1) return null;
  try {
    const parsed = pushJobSchema.safeParse(JSON.parse(fields[at + 1] ?? ''));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Starts the consumer in this process, if push is configured. Returns how to stop it (the API
 * closing). Also, every hour in a single instance, deletes the phones whose session expired.
 */
export function startPushConsumer(): () => Promise<void> {
  if (!pushEnabled()) return () => Promise.resolve();
  const transports = createTransports();
  // A blocking read holds its connection: its own, not the one every request uses.
  const reader = valkey.duplicate();
  const consumer = `${hostname()}-${String(process.pid)}`;
  // An object, not a `let`: the loop reads it after each wait, and the stop sets it.
  const state = { stopped: false };
  const isStopped = (): boolean => state.stopped;

  const ensureGroup = async (): Promise<void> => {
    try {
      await valkey.xgroup('CREATE', PUSH_STREAM, PUSH_GROUP, '$', 'MKSTREAM');
    } catch (error) {
      if (!String(error).includes('BUSYGROUP')) throw error;
    }
  };

  const handle = async (entries: readonly StreamEntry[]): Promise<void> => {
    if (entries.length === 0) return;
    await Promise.all(
      entries.map(async ([, fields]) => {
        const job = jobOf(fields);
        if (job === null) return;
        try {
          await handlePushJob(job, transports);
        } catch (error) {
          logger.error({ err: error, messageId: job.messageId }, 'could not send the push');
          reportError(error, { where: 'push' });
        }
      }),
    );
    const ids = entries.map(([id]) => id);
    // Handled (or given up): out of the group and out of the stream, its text with it.
    await valkey
      .multi()
      .xack(PUSH_STREAM, PUSH_GROUP, ...ids)
      .xdel(PUSH_STREAM, ...ids)
      .exec();
  };

  const loop = async (): Promise<void> => {
    await ensureGroup();
    while (!isStopped()) {
      try {
        const result = (await reader.xreadgroup(
          'GROUP',
          PUSH_GROUP,
          consumer,
          'COUNT',
          BATCH,
          'BLOCK',
          BLOCK_MS,
          'STREAMS',
          PUSH_STREAM,
          '>',
        )) as [stream: string, entries: StreamEntry[]][] | null;
        for (const [, entries] of result ?? []) await handle(entries);
      } catch (error) {
        if (isStopped()) return;
        logger.error({ err: error }, 'the push consumer failed to read: retrying');
        if (String(error).includes('NOGROUP')) await ensureGroup().catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
  };
  const running = loop().catch((error: unknown) => {
    logger.error({ err: error }, 'the push consumer stopped');
    reportError(error, { where: 'push' });
  });

  const reclaim = setInterval(() => {
    void (async () => {
      const [, entries] = (await valkey.xautoclaim(
        PUSH_STREAM,
        PUSH_GROUP,
        consumer,
        CLAIM_AFTER_MS,
        '0-0',
        'COUNT',
        BATCH,
      )) as [next: string, entries: (StreamEntry | null)[]];
      await handle(entries.filter((entry): entry is StreamEntry => entry !== null));
    })().catch((error: unknown) => {
      logger.warn({ err: error }, 'could not reclaim the push jobs left behind');
    });
  }, CLAIM_AFTER_MS);
  reclaim.unref();

  const sweep = (): void => {
    void (async () => {
      const taken = await valkey.set(SWEEP_LOCK, consumer, 'PX', SWEEP_EVERY_MS - 60_000, 'NX');
      if (taken !== 'OK') return;
      const deleted = await deleteExpiredDevices();
      if (deleted > 0) logger.info({ deleted }, 'phones of expired sessions deleted');
    })().catch((error: unknown) => {
      logger.error({ err: error }, 'failed to delete the phones of expired sessions');
    });
  };
  const sweeper = setInterval(sweep, SWEEP_EVERY_MS);
  sweeper.unref();
  sweep();

  logger.info({ platforms: Object.keys(transports) }, 'push consumer started');
  return async () => {
    state.stopped = true;
    clearInterval(reclaim);
    clearInterval(sweeper);
    reader.disconnect();
    await running;
    for (const transport of Object.values(transports)) transport.close();
  };
}
