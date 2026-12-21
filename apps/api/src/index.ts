import { subscribeToAccessInvalidations } from './access-cache.js';
import { startSweep } from './billing.js';
import { subscribeToBotTokenRevocations } from './bot-rest/auth.js';
import { subscribeToCommandInvalidations } from './command-catalogue.js';
import { schedulePurges } from './delete-account.js';
import { env } from './env.js';
import { scheduleEphemeralFileSweep } from './ephemeral-files.js';
import { scheduleEvidenceCleanup } from './evidence.js';
import { cutOffThisProcessTask, scheduleGameCatalog } from './game-jobs.js';
import { drainInteractionDeliveries } from './interaction-http.js';
import { scheduleInteractionTimeouts } from './interaction-responses.js';
import { logger } from './logger.js';
import { warnIfNoEmail, mailer } from './mail.js';
import { scheduleMessagePartitions } from './message-partitions.js';
import { scheduleAttachmentCleanup } from './orphan-attachments.js';
import { schedulePollClosing } from './polls.js';
import { startPushConsumer } from './push/consumer.js';
import { scheduleRecentGamesExpiry } from './recent-games.js';
import { cleanExpiredStaffNotes } from './routes/admin-accounts.js';
import { scheduleStaffHousekeeping } from './routes/admin-banners.js';
import { initSentry } from './sentry.js';
import { buildServer } from './server.js';
import { scheduleSignupBlockCleanup } from './signup-blocks.js';
import { leaseSnowflake } from './snowflake.js';
import { scheduleStats } from './stats/jobs.js';
import { loadSuspendedGuilds } from './validity.js';
import { subscribeToEmptyChannels, scheduleVoiceStatusSweep } from './voice-status.js';

// First thing, so whatever fails on startup also gets reported (if there's a DSN).
await initSentry();

// Before generating any id: this process's snowflake generator, leased in Valkey
// (docs/02, IDs). Without a free one, the API doesn't start.
const generator = await leaseSnowflake('api');

const app = buildServer();
warnIfNoEmail();

/** Stops the push consumer (set once it starts, below). */
let stopPush: () => Promise<void> = () => Promise.resolve();

const close = (signal: NodeJS.Signals): void => {
  logger.info({ signal }, 'closing api');
  // A half-done catalog job is considered cut right now, not when its lock expires. Emails
  // on their way have a few seconds to go out.
  void cutOffThisProcessTask()
    .then(() => app.close())
    .then(() => stopPush())
    // Interactions on their way to a bot's URL: 3 s at most each (interaction-http.ts).
    .then(() => drainInteractionDeliveries(3_500))
    .then(() => mailer.drain(8_000))
    // After closing: nothing is generated anymore. It goes into quarantine, not free right away.
    .then(() => generator.release().catch(() => undefined))
    .then(() => {
      process.exit(0);
    });
};

process.on('SIGINT', close);
process.on('SIGTERM', close);

// Suspended servers (phase 6) live in a Valkey set: it's rebuilt on startup, in case
// Valkey was wiped.
await loadSuspendedGuilds();
// What expires without a webhook (end of a grace period or of a cancelled period), every 5 min.
startSweep();
// The conversation access cache is also invalidated by what the other APIs change
// (access-cache.ts): we must subscribe before serving anyone.
subscribeToAccessInvalidations();
// A bot token reset, suspended or deleted stops working in this API at once (docs/12, 12.5).
subscribeToBotTokenRevocations();
// The bots' command catalogues (0.0.26) follow the commands, installs and suspensions changed
// by any API (command-catalogue.ts).
subscribeToCommandInvalidations();
// Voice channels with a status that the gateway sees empty out (docs/05): an API removes it.
subscribeToEmptyChannels();
await app.listen({ host: env.API_HOST, port: env.API_PORT });
// The `messages` partitions two months ahead (docs/02, messages): every six hours, in a single
// instance. Without next month's, no message can be sent from day 1 on.
scheduleMessagePartitions();
// Accounts whose deletion is due (GDPR, phase 9): every hour, in a single instance.
schedulePurges();
// Attachments that never made it to a message: every hour, those older than a day.
scheduleAttachmentCleanup();
// The files of bots' ephemeral answers (0.0.28): every minute, the ones whose time has come.
scheduleEphemeralFileSweep();
// Signup blocks (docs/02, signup_blocks): every hour, those that expired a week ago.
scheduleSignupBlockCleanup();
// The staff's internal notes a year old and the banners 90 days after they end (docs/02):
// every hour, in a single instance.
scheduleStaffHousekeeping(cleanExpiredStaffNotes);
// The private copies of the restricted cases' evidence, when their time is up (docs/02).
scheduleEvidenceCleanup();
// The catalog of detectable games: once a week (docs/02, games), with the same lock as
// the admin panel's jobs.
scheduleGameCatalog();
// What each user has played: every hour, what's older than 90 days (docs/02, user_recent_games).
scheduleRecentGamesExpiry();
// Server stats (docs/02): every minute, voice sampling (and every ten, online) and the
// flush of the counters to Postgres; every hour, what's expired.
scheduleStats();
// Polls that end (docs/02, polls): every 5 s, in a single instance.
schedulePollClosing();
// Voice channel statuses left empty without anyone noticing (docs/05): every minute, in a
// single instance.
scheduleVoiceStatusSweep();
// Interactions that no bot answered in 3 s, or a "thinking…" never followed by its message in 15
// minutes (0.0.26, docs/01): every 500 ms, in a single instance.
scheduleInteractionTimeouts();
// The phone's notifications (docs/19, M2; docs/01): this process reads its share of the queue,
// only if APNs or FCM are configured. Stopped when closing (`stopPush`).
stopPush = startPushConsumer();
