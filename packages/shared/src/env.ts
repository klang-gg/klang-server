/**
 * Environment validation (docs/01-arquitectura.md).
 *
 * Rule: **no loose `process.env.X` around the code**. Everything goes through here.
 * If a required variable is missing, the process dies naming it.
 *
 * This module is server only (it uses `process.exit`) and that's why it's published in
 * the `@klang/shared/env` subpath, never from the package index: that way the browser
 * bundle can't drag it in by mistake.
 */
import { z } from 'zod';

import {
  CLOUD_INSTANCE,
  editionSchema,
  qualityById,
  type Edition,
  type InstanceInfo,
} from './edition.js';
import { SCREEN_SHARE_QUALITIES, type QualityId, type SelfLimits } from './entitlements.js';
import { SHARED_IP_MIN_OTHER_DEVICES, SHARED_IP_WINDOW_DAYS } from './signup-blocks.js';

const logLevel = z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']);
const port = z.coerce.number().int().min(1).max(65535);

/**
 * An optional variable where **empty is the same as not set**. On a hosting platform with
 * variable references, a reference to a variable that doesn't exist (`${{api.SENTRY_DSN}}`
 * without a DSN) arrives as an empty string, and without this the process wouldn't start
 * because of an optional (docs/10).
 */
function optional<Schema extends z.ZodType>(schema: Schema) {
  return z.preprocess((value) => (value === '' ? undefined : value), schema.optional());
}

/** What any server process needs. */
export const baseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: logLevel.default('info'),
  // The snowflake generator no longer comes from the environment: each process leases a
  // free one in Valkey on startup (packages/shared/src/leased-snowflake.ts, docs/02, IDs).
});

/**
 * Trusted proxies right in front of the process, **not counting Cloudflare** when
 * `BEHIND_CLOUDFLARE` is on: behind a hosting platform's proxy, 1. It decides which
 * `X-Forwarded-For` entry tells who talked to that proxy (docs/09): the first one is written
 * by the client if it wants.
 */
const trustProxyHops = z.coerce.number().int().min(0).max(5).default(1);

/**
 * With `true`, if whoever talked to the trusted proxy is a Cloudflare IP, the client's IP is
 * the one in `CF-Connecting-IP` (packages/shared/src/real-ip.ts). If it doesn't come from
 * Cloudflare, the header is ignored: anyone could write it. Off in development.
 */
const behindCloudflare = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');

/**
 * Prepared statements against Postgres (packages/db/src/client.ts): one round trip per
 * query instead of two. It needs a PgBouncer with `max_prepared_statements` (1.21+; managed
 * Postgres providers often set it to 200). `false` goes back to sending everything unprepared.
 */
const databasePrepare = z
  .enum(['true', 'false'])
  .default('true')
  .transform((value) => value === 'true');

/**
 * Sentry (docs/01, observability). Optional: without a DSN, Sentry isn't even loaded and
 * does nothing. `SENTRY_ENVIRONMENT` separates production from tests in the same project.
 */
const sentryEnv = {
  SENTRY_DSN: optional(z.url()),
  SENTRY_ENVIRONMENT: optional(z.string().min(1)),
  /** Fraction of requests with a performance trace, from 0 to 1. By default, none. */
  SENTRY_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(0),
};

const flag = z.enum(['true', 'false']).transform((value) => value === 'true');

/**
 * A PEM key pasted in one line (a hosting platform's variable, a `.env`): its `\n` back to line
 * breaks. One that already has them stays as it is.
 */
function withLineBreaks(value: string): string {
  return value.includes('\n') ? value : value.replaceAll('\\n', '\n');
}

/** What the API needs from a Google service account (FCM, docs/19 M2). */
export interface ServiceAccount {
  readonly projectId: string;
  readonly clientEmail: string;
  readonly privateKey: string;
  /** Where its OAuth tokens are asked for (`token_uri`). */
  readonly tokenUri: string;
}

const serviceAccountSchema = z.object({
  project_id: z.string().min(1),
  client_email: z.email(),
  private_key: z.string().includes('PRIVATE KEY'),
  token_uri: z.url().default('https://oauth2.googleapis.com/token'),
});

/** A service account's JSON (Firebase's download, as is), or `null` if it isn't one. */
export function parseServiceAccount(json: string): ServiceAccount | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  const account = serviceAccountSchema.safeParse(parsed);
  if (!account.success) return null;
  return {
    projectId: account.data.project_id,
    clientEmail: account.data.client_email,
    privateKey: withLineBreaks(account.data.private_key),
    tokenUri: account.data.token_uri,
  };
}

/**
 * The edition (Klang 0.0.30, docs/14): `cloud` (Klang Cloud) or `self` (a self-hosted install).
 * **Required in production, with no default**: a variable missing on a deploy must never mean
 * "everything unlocked", so the process doesn't start (the previous deploy keeps running). In
 * development and the tests, `cloud`, so the stacks and the suites behave as always.
 */
const editionEnv = {
  KLANG_EDITION: optional(editionSchema),
};

/** The ids `LIMIT_CAMERA` accepts: up to the best camera (1080p at 30 fps). */
const CAMERA_IDS = ['720p30', '1080p30'] as const satisfies readonly QualityId[];
const SCREEN_SHARE_IDS = SCREEN_SHARE_QUALITIES.map((quality) => quality.id) as [
  QualityId,
  ...QualityId[],
];

/**
 * What a self install switches and lowers (docs/14, its section on what only Klang Cloud has). The API
 * and the gateway read the same ones (one `.env` for both in the kit): the API applies them and
 * the gateway tells the web in the `READY` (`instance`). Only with `KLANG_EDITION=self`: in
 * Cloud, the plans decide, and setting one of these is a mistake that stops the process.
 *
 * The limits only lower what everyone has (Pro's and the best tier's, docs/06): each maximum
 * is that one.
 */
const instanceEnv = {
  ...editionEnv,
  /** Discovery inside the install. Off unless `true`. */
  DISCOVERY_ENABLED: optional(flag),
  /**
   * Where people write to whoever runs it (0.0.30): a refused sign-up and the panel point there.
   * Any edition (Klang Cloud sets its own on deploy: it isn't in the code). Unset, no address.
   */
  CONTACT_EMAIL: optional(z.email()),
  /** The operator's terms and privacy policy: linked where Cloud links its own. */
  TERMS_URL: optional(z.url()),
  PRIVACY_URL: optional(z.url()),
  /** Per file, in MB (Pro's 500 at most). */
  LIMIT_UPLOAD_MB: optional(z.coerce.number().int().min(1).max(500)),
  /** Per person, all their attachments, in GB (Pro's 100 at most). */
  LIMIT_STORAGE_GB: optional(z.coerce.number().int().min(1).max(100)),
  /** Screen share quality: `720p30`, `1080p30`, `1080p60` or `1440p60` (the best). */
  LIMIT_SCREEN_SHARE: optional(z.enum(SCREEN_SHARE_IDS)),
  /** Camera quality: `720p30` or `1080p30` (the best). */
  LIMIT_CAMERA: optional(z.enum(CAMERA_IDS)),
  /** Microphone bitrate, in kbps (256 at most). */
  LIMIT_VOICE_KBPS: optional(z.coerce.number().int().min(32).max(256)),
  /** Screen shares at once in one voice channel (10 at most). */
  LIMIT_STREAMS_PER_CHANNEL: optional(z.coerce.number().int().min(1).max(10)),
};

/** The variables that only mean something in a self install. */
const SELF_ONLY = [
  'DISCOVERY_ENABLED',
  'TERMS_URL',
  'PRIVACY_URL',
  'LIMIT_UPLOAD_MB',
  'LIMIT_STORAGE_GB',
  'LIMIT_SCREEN_SHARE',
  'LIMIT_CAMERA',
  'LIMIT_VOICE_KBPS',
  'LIMIT_STREAMS_PER_CHANNEL',
] as const;

interface EditionFields {
  readonly NODE_ENV: string;
  readonly KLANG_EDITION?: Edition | undefined;
}

function checkEdition(
  env: EditionFields & Readonly<Record<string, unknown>>,
  context: z.RefinementCtx,
  selfOnly: readonly string[] = [],
): void {
  if (env.NODE_ENV === 'production' && env.KLANG_EDITION === undefined) {
    context.addIssue({
      code: 'custom',
      path: ['KLANG_EDITION'],
      message: 'required in production: cloud (Klang Cloud) or self (a self-hosted install)',
    });
  }
  if ((env.KLANG_EDITION ?? 'cloud') === 'self') return;
  for (const name of selfOnly) {
    if (env[name] !== undefined) {
      context.addIssue({
        code: 'custom',
        path: [name],
        message: 'only for a self-hosted install (KLANG_EDITION=self)',
      });
    }
  }
}

/** After validating: the edition resolved, `cloud` where it may be missing (development, tests). */
function withEdition<Env extends { readonly KLANG_EDITION?: Edition | undefined }>(
  env: Env,
): Omit<Env, 'KLANG_EDITION'> & { readonly KLANG_EDITION: Edition } {
  return { ...env, KLANG_EDITION: env.KLANG_EDITION ?? 'cloud' };
}

/**
 * Bots (`BOTS_ENABLED`, docs/12, 12.5) when the variable isn't set: on in Klang Cloud, off in a
 * self install (0.0.31, docs/14), where everything optional starts off and the operator turns on
 * what they want. Set, it wins in both.
 */
function withBotsDefault<
  Env extends { readonly KLANG_EDITION: Edition; readonly BOTS_ENABLED?: boolean | undefined },
>(env: Env): Omit<Env, 'BOTS_ENABLED'> & { readonly BOTS_ENABLED: boolean } {
  return { ...env, BOTS_ENABLED: env.BOTS_ENABLED ?? env.KLANG_EDITION === 'cloud' };
}

/**
 * New gateway connections per IP every 5 minutes, when `GATEWAY_CONNECTIONS_PER_5_MIN` isn't
 * set: **10 in Klang Cloud** (docs/01); 60 in a self install (0.0.31, docs/14), where a whole
 * household or club often shares one IP behind its router.
 */
export const GATEWAY_CONNECTIONS_DEFAULT: Readonly<Record<Edition, number>> = {
  cloud: 10,
  self: 60,
};

const MB_BYTES = 1024 * 1024;
const GB_BYTES = 1024 * MB_BYTES;

type InstanceEnv = { readonly KLANG_EDITION: Edition; readonly BOTS_ENABLED?: boolean } & Partial<{
  readonly [Name in keyof typeof instanceEnv]: z.infer<(typeof instanceEnv)[Name]>;
}>;

/** What the operator lowered, as `getEntitlements` takes it (entitlements.ts, `SelfLimits`). */
export function selfLimitsFromEnv(env: InstanceEnv): SelfLimits {
  return {
    ...(env.LIMIT_UPLOAD_MB === undefined
      ? {}
      : { maxUploadBytes: env.LIMIT_UPLOAD_MB * MB_BYTES }),
    ...(env.LIMIT_STORAGE_GB === undefined
      ? {}
      : { maxStorageBytes: env.LIMIT_STORAGE_GB * GB_BYTES }),
    ...(env.LIMIT_SCREEN_SHARE === undefined
      ? {}
      : { maxScreenShareQuality: qualityById(env.LIMIT_SCREEN_SHARE) }),
    ...(env.LIMIT_CAMERA === undefined ? {} : { maxCameraQuality: qualityById(env.LIMIT_CAMERA) }),
    ...(env.LIMIT_VOICE_KBPS === undefined ? {} : { maxVoiceBitrate: env.LIMIT_VOICE_KBPS * 1000 }),
    ...(env.LIMIT_STREAMS_PER_CHANNEL === undefined
      ? {}
      : { maxSimultaneousStreams: env.LIMIT_STREAMS_PER_CHANNEL }),
  };
}

/** Whether Discovery exists here: always in Cloud; in a self install, if switched on. */
export function discoveryEnabled(env: InstanceEnv): boolean {
  return env.KLANG_EDITION === 'cloud' || env.DISCOVERY_ENABLED === true;
}

/** `smtp://…` or `smtps://…` with a host: what nodemailer reads as an SMTP server. */
function isSmtpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'smtp:' || url.protocol === 'smtps:') && url.hostname !== '';
  } catch {
    return false;
  }
}

function isSet(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== '';
}

/**
 * What the web is told about this instance (`READY.instance` and `GET /api/v1/beta`, docs/03).
 * Email counts as configured with any provider (`RESEND_API_KEY`, or SMTP's `SMTP_URL`): read
 * from the raw environment, so the gateway knows it without holding those secrets' schema.
 */
export function instanceInfoOf(
  env: InstanceEnv,
  source: Readonly<Record<string, string | undefined>> = process.env,
): InstanceInfo {
  const contactEmail = env.CONTACT_EMAIL ?? null;
  // The same switch as the API's and the bot gateway's (`withBotsDefault`): unset, each edition's.
  const bots = env.BOTS_ENABLED ?? env.KLANG_EDITION === 'cloud';
  if (env.KLANG_EDITION === 'cloud') return { ...CLOUD_INSTANCE, contactEmail, bots };
  const limits = selfLimitsFromEnv(env);
  return {
    edition: 'self',
    billing: false,
    discovery: discoveryEnabled(env),
    email: isSet(source['RESEND_API_KEY']) || isSet(source['SMTP_URL']),
    termsUrl: env.TERMS_URL ?? null,
    privacyUrl: env.PRIVACY_URL ?? null,
    contactEmail,
    limits: { ...limits },
    bots,
  };
}

/**
 * The development values of `.env.example` (and the compose's): in production they're refused
 * (docs/09, the 0.0.22 review). A secret everyone can read in the repo signs nothing: with
 * `BETTER_AUTH_SECRET` one forges sessions, with LiveKit's one mints room tokens, with
 * Stripe's one fakes webhooks. Stripe's `dev` also means "no billing": a production
 * API that would sell nothing doesn't start.
 */
const DEVELOPMENT_VALUES: Readonly<Record<string, readonly string[]>> = {
  BETTER_AUTH_SECRET: ['cambia-esto-por-un-secreto-de-al-menos-32-caracteres'],
  LIVEKIT_API_KEY: ['devkey'],
  LIVEKIT_API_SECRET: ['devsecretdevsecretdevsecretdevsecret', 'secret'],
  R2_ACCESS_KEY_ID: ['klangdev'],
  R2_SECRET_ACCESS_KEY: ['klang-dev-secret'],
  STRIPE_SECRET_KEY: ['dev'],
  STRIPE_WEBHOOK_SECRET: ['dev'],
  WEBHOOK_TOKEN_KEY: ['a2xhbmctZGV2LXdlYmhvb2stdG9rZW4ta2V5LTAwMDE='],
  APP_SIGNING_KEY_KEY: ['a2xhbmctZGV2LWFwcC1zaWduaW5nLWtleS1rZXktMDE='],
  IMAGE_PROXY_KEY: ['klang-dev-image-proxy-key-0001-not-for-production'],
};

/**
 * The key incoming webhooks' tokens are encrypted with (Klang 0.0.23, docs/02, incoming
 * webhooks): exactly 32 bytes, in base64. Only the API has it. Losing it means regenerating
 * every webhook (their URLs stop working); leaking it, together with the database, gives
 * every token away.
 */
const webhookTokenKey = z
  .string()
  .trim()
  .refine(
    (value) => {
      const bytes = Buffer.from(value, 'base64');
      return bytes.length === 32 && bytes.toString('base64') === value;
    },
    { message: 'must be 32 bytes in base64 (openssl rand -base64 32)' },
  );

function refuseDevelopmentValues(
  env: { readonly NODE_ENV: string } & Readonly<Record<string, unknown>>,
  context: z.RefinementCtx,
): void {
  if (env.NODE_ENV !== 'production') return;
  for (const [name, values] of Object.entries(DEVELOPMENT_VALUES)) {
    // A self install sells nothing (docs/14): Stripe's `dev` is what it has to say there.
    if (env['KLANG_EDITION'] === 'self' && name.startsWith('STRIPE_')) continue;
    const value = env[name];
    if (typeof value === 'string' && values.includes(value)) {
      context.addIssue({
        code: 'custom',
        path: [name],
        message: 'the development value from .env.example cannot be used in production',
      });
    }
  }
  refusePlaceholders(env, context);
}

/**
 * The placeholder of the self-hosting kit's `.env.example` (0.0.30, docs/14): `init-env.sh`
 * swaps every one for a fresh secret. One left behind (the script not run, a line added by hand)
 * would be a secret everyone knows, so a production process doesn't start with it anywhere: as a
 * whole value, or as the password of a URL (`DATABASE_URL` carries `POSTGRES_PASSWORD`).
 */
export const PLACEHOLDER_SECRET = 'change-me';

function refusePlaceholders(
  env: { readonly NODE_ENV: string } & Readonly<Record<string, unknown>>,
  context: z.RefinementCtx,
): void {
  if (env.NODE_ENV !== 'production') return;
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    if (value.trim() === PLACEHOLDER_SECRET || value.includes(`:${PLACEHOLDER_SECRET}@`)) {
      context.addIssue({
        code: 'custom',
        path: [name],
        message: `still ${PLACEHOLDER_SECRET} from .env.example: run init-env.sh or set a secret`,
      });
    }
  }
}

export const apiEnvSchema = baseEnvSchema
  .extend({
    API_HOST: z.string().min(1).default('0.0.0.0'),
    API_PORT: port.default(3001),
    WEB_ORIGIN: z.url(),
    /** The staff panel (phase 6), on its own origin: the API lets it call. */
    ADMIN_ORIGIN: z.url().default('http://localhost:5174'),
    /**
     * The landing page (apps/landing, klang.gg). It can only read, without credentials, the
     * Overture Pass status (`GET /api/v1/overture`): the counter and the founders (docs/09).
     */
    LANDING_ORIGIN: z.url().default('http://localhost:4400'),

    DATABASE_URL: z.string().min(1),
    DATABASE_PREPARE: databasePrepare,
    VALKEY_URL: z.string().min(1),

    BETTER_AUTH_SECRET: z.string().min(32),
    BETTER_AUTH_URL: z.url(),

    /** Public URL of the gateway. It travels in the READY as `resumeUrl`. */
    GATEWAY_PUBLIC_URL: z.string().min(1),

    /**
     * Anonymous sign-ups per hour and per IP. **10 in production** (docs/01-arquitectura.md).
     *
     * It can be raised per environment because the test suite creates throwaway accounts:
     * with the production limit, the suite runs out of quota halfway and the failures have
     * nothing to do with what was being tested. It's raised in development and in CI,
     * never in production.
     */
    ANONYMOUS_SIGNUPS_PER_HOUR: z.coerce.number().int().min(1).max(10_000).default(10),

    /**
     * Coming back with another account (docs/09): an IP counts as shared, and a sanction
     * flags nothing from it, when at least this many other devices signed in from it in the last
     * `SIGNUP_SHARED_IP_WINDOW_DAYS`. **Klang Cloud's values are the defaults** (3 and 30,
     * packages/shared/src/signup-blocks.ts); they're variables because the code is public (0.0.30,
     * the security pass): an install, Cloud included, can pick its own without a release.
     */
    SIGNUP_SHARED_IP_MIN_DEVICES: z.coerce
      .number()
      .int()
      .min(1)
      .max(10_000)
      .default(SHARED_IP_MIN_OTHER_DEVICES),
    SIGNUP_SHARED_IP_WINDOW_DAYS: z.coerce
      .number()
      .int()
      .min(1)
      .max(365)
      .default(SHARED_IP_WINDOW_DAYS),

    LIVEKIT_URL: z.string().min(1),
    LIVEKIT_API_KEY: z.string().min(1),
    LIVEKIT_API_SECRET: z.string().min(1),

    /**
     * Where bots connect (Klang 0.0.25, docs/12, 12.3): what `GET /api/v10/gateway` and
     * `/gateway/bot` answer. `wss://bot-gateway.klang.gg` in production; locally, the bot
     * gateway's port (3003).
     */
    BOT_GATEWAY_PUBLIC_URL: z
      .string()
      .regex(/^wss?:\/\/\S+$/)
      .default('ws://localhost:3003'),

    R2_ENDPOINT: z.url(),
    R2_ACCOUNT_ID: z.string().min(1),
    R2_ACCESS_KEY_ID: z.string().min(1),
    R2_SECRET_ACCESS_KEY: z.string().min(1),
    R2_BUCKET: z.string().min(1),
    R2_PUBLIC_BASE_URL: z.url(),
    /**
     * Purging the attachments CDN when a file is deleted (docs/09, deleted files): a
     * Cloudflare API token with "Cache Purge" on the zone that serves `R2_PUBLIC_BASE_URL`,
     * and that zone's id. Optional, both or neither: without them, what's deleted from R2
     * may still come out of Cloudflare's cache until it expires.
     */
    CLOUDFLARE_PURGE_TOKEN: optional(z.string().min(1)),
    /**
     * The private bucket for the evidence of the restricted cases (docs/02), with no public
     * domain: removing an image in a restricted case copies it
     * there first, server side, with the API's own R2 key (which needs to read `R2_BUCKET` and
     * write this one). Optional: without it, an image can't be removed in a restricted case
     * (`EVIDENCE_STORAGE_UNAVAILABLE`) and the panel says so.
     */
    R2_EVIDENCE_BUCKET: optional(z.string().min(1)),
    CLOUDFLARE_ZONE_ID: optional(z.string().regex(/^[0-9a-f]{32}$/)),

    /**
     * Stripe (0.0.29, docs/06): the secret key (`sk_test_…` in development and tests, `sk_live_…`
     * in production; a restricted `rk_…` works too) and the signing secret of the webhook
     * endpoint (`whsec_…`; `stripe listen` prints its own). With `dev`, the default, the app works
     * the same but offers nothing to buy (`billingAvailable` in stripe.ts), and webhooks are
     * signed with `dev` (the tests). Both refused as `dev` in production.
     */
    STRIPE_SECRET_KEY: z
      .string()
      .trim()
      .regex(/^(dev|(sk|rk)_(test|live)_[A-Za-z0-9]+)$/, {
        message: 'must be dev or a Stripe secret key (sk_test_…, sk_live_…, rk_…)',
      })
      .default('dev'),
    STRIPE_WEBHOOK_SECRET: z
      .string()
      .trim()
      .regex(/^(dev|whsec_[A-Za-z0-9]+)$/, {
        message: 'must be dev or a Stripe webhook signing secret (whsec_…)',
      })
      .default('dev'),

    WEBHOOK_TOKEN_KEY: webhookTokenKey,
    /**
     * The key the applications' Ed25519 private keys are encrypted with (Klang 0.0.26, docs/02,
     * `applications.signing_key_encrypted`): 32 bytes in base64, like `WEBHOOK_TOKEN_KEY`, and only
     * the API has it. In development it defaults to the value of `.env.example`, so an older
     * `.env` keeps working; in production that value is refused, so it has to be set (the deploy's
     * variables, docs/10) or the API doesn't start. Losing it means new key pairs for every
     * application with an interactions URL (their bots must be given the new public key).
     */
    APP_SIGNING_KEY_KEY: webhookTokenKey.default('a2xhbmctZGV2LWFwcC1zaWduaW5nLWtleS1rZXktMDE='),
    /**
     * The image proxy (Klang 0.0.25, docs/09, its image proxy section): where it lives
     * (`https://img.klangcdn.com`, the Worker in apps/image-proxy) and the key the API signs its
     * addresses with, the same one the Worker has (`wrangler secret`). Both or neither: without
     * them, the images of link previews and embeds go out without `proxyUrl` and the app loads
     * them straight from their website, as before the 0.0.25 (development without the Worker).
     */
    IMAGE_PROXY_URL: optional(z.url()),
    IMAGE_PROXY_KEY: optional(z.string().min(32)),
    /**
     * KLIPY API key (GIFs). Optional: without it, the GIF picker says it's not available
     * and everything else works the same. It's requested in KLIPY's partner panel; the
     * test one gives 100 requests per hour.
     */
    KLIPY_API_KEY: optional(z.string().min(1)),

    /**
     * Email (docs/10, step 7): Resend's API key, secret. Optional: without it, the links
     * (verify, reset the password, change the email) go to the log, which is how
     * development and the tests work. In production, without it no email goes out (and the
     * log carries neither the link nor the address).
     */
    RESEND_API_KEY: optional(z.string().min(1)),
    /**
     * Email over SMTP (0.0.30, a self-hosted install, docs/14), when there's no Resend key:
     * `smtp://user:pass@host:587` (STARTTLS) or `smtps://user:pass@host:465` (TLS). Secret: it
     * carries the password, so it's never logged. With both, Resend sends.
     */
    SMTP_URL: optional(
      z.string().refine(isSmtpUrl, {
        message: 'must be smtp://user:pass@host:port or smtps://user:pass@host:port',
      }),
    ),
    /** Sender, e.g. `Klang <hi@mail.klang.gg>`. Required with `RESEND_API_KEY` or `SMTP_URL`. */
    EMAIL_FROM: optional(z.string().min(3)),

    TRUST_PROXY_HOPS: trustProxyHops,
    BEHIND_CLOUDFLARE: behindCloudflare,
    ...sentryEnv,
    ...instanceEnv,
    /**
     * The bots' beta (docs/12, 12.5): with `true`, only the accounts on its list
     * (`bot_developers`, which the team fills from the panel) create applications and install
     * bots. Klang Cloud's, always on. A self install (0.0.30, docs/14) has it off by default:
     * any registered account can.
     */
    BOTS_BETA: optional(flag),
    /**
     * Closed beta (phase 9): with `true`, creating an account (registered or anonymous)
     * requires a beta invite code. Off by default, which is how development and CI work:
     * the test suite creates accounts without a code. In a self install (docs/14) it's
     * "registration by invite only": the codes come from the panel, the same way.
     */
    BETA_CLOSED: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    /**
     * Bots (Klang 0.0.25, docs/12, 12.5): the general switch, also in the bot gateway. Off,
     * nobody creates applications or installs bots, `/api/v10` answers 401 and the bot gateway
     * closes with `4004`. Unset, on in Klang Cloud (who uses them is decided by the beta's list,
     * `bot_developers`, and the switch is for turning everything off at once) and off in a self
     * install (`withBotsDefault`).
     */
    BOTS_ENABLED: optional(flag),
    /**
     * **Tests only.** With `true`, link previews can request pages from the machine
     * itself (`localhost`, 127.0.0.0/8 and ::1, on any port), which is where the e2e serves
     * its test pages. Nothing else is opened: the other private addresses stay closed. With
     * `NODE_ENV=production` the API doesn't start if it's set (docs/09, link previews).
     */
    LINK_PREVIEWS_ALLOW_LOCAL: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    /**
     * **Development and tests only** (0.0.26, docs/09, outbound requests to interactions URLs).
     * With `true`, an application's interactions URL can be `http://localhost` (or 127.0.0.0/8,
     * ::1) on any port: where a bot under test listens. Nothing else is opened, and anywhere else
     * it's `https` only. With `NODE_ENV=production` the API doesn't start if it's set.
     */
    INTERACTIONS_ALLOW_LOCAL: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    /**
     * Where the catalogue of detected games comes from (docs/02, games): a JSON list of
     * detectable applications in Discord's format. No default: unset or empty, there's no
     * catalogue (the weekly sweep skips it and the panel says so), and
     * `pnpm --filter @klang/api games -- --url <list>` still works with the URL it's given.
     */
    GAMES_CATALOG_URL: z.union([z.url(), z.literal('')]).default(''),
    /**
     * Game covers (docs/02, game covers): the Twitch application used to
     * sign in to IGDB (dev.twitch.tv › Applications). Both or neither: without them nothing
     * is looked up and every game gets the controller.
     */
    IGDB_CLIENT_ID: optional(z.string().min(1)),
    IGDB_CLIENT_SECRET: optional(z.string().min(1)),
    /**
     * Where IGDB and the Twitch token are requested from. Only for the e2e and for
     * measuring, with the mock IGDB (`pnpm --filter @klang/api fake-igdb`); in
     * production, unset: they go to the real ones.
     */
    IGDB_API_URL: optional(z.url()),
    IGDB_TOKEN_URL: optional(z.url()),
    /**
     * Where Discord's server templates are requested from (docs/00, Discord
     * import). By default, the real API; for the tests and the e2e, the mock Discord
     * (`pnpm --filter @klang/api fake-discord`). Set by whoever deploys, never by whoever
     * uses the app: the route only receives the template code (docs/09).
     */
    DISCORD_API_URL: z.url().default('https://discord.com/api/v10'),
    /**
     * The Overture Pass (docs/06): the three dates, in ISO with a zone
     * (`2026-11-01T17:00:00Z`). From the presale the accounts that already existed can buy;
     * from the public sale, anyone; at the closing (or when #500 sells) it ends for good.
     * Without all three, the pass isn't shown or sold anywhere.
     */
    OVERTURE_PRESALE_FROM: optional(z.iso.datetime({ offset: true })),
    OVERTURE_PUBLIC_FROM: optional(z.iso.datetime({ offset: true })),
    OVERTURE_CLOSES_AT: optional(z.iso.datetime({ offset: true })),
    /** The private Overture server. Without it, a pass owner doesn't see how to join. */
    OVERTURE_SERVER_ID: optional(z.string().regex(/^\d{1,20}$/)),
    /**
     * The phone's notifications (docs/19, M2; docs/10, the phone app's notifications), straight to
     * Apple. The key's id and the team's (Apple Developer › Keys and Membership), and the key
     * itself: the `.p8`'s text, with its line breaks or with `\n` in their place. The three or
     * none: without them, nothing goes to iPhones (the API still registers them).
     */
    APNS_KEY_ID: optional(z.string().regex(/^[A-Z0-9]{10}$/)),
    APNS_TEAM_ID: optional(z.string().regex(/^[A-Z0-9]{10}$/)),
    APNS_PRIVATE_KEY: optional(z.string().includes('PRIVATE KEY').transform(withLineBreaks)),
    /** The app's bundle id: the topic of every notification (apps/mobile/app.config.ts). */
    APNS_BUNDLE_ID: z.string().min(1).default('gg.klang.app'),
    /**
     * Which APNs: `production` for the App Store, TestFlight and the `preview` builds; `sandbox`
     * only for a development build (the dev client), whose tokens production refuses.
     */
    APNS_ENVIRONMENT: z.enum(['production', 'sandbox']).default('production'),
    /** Only for the tests: a fake APNs (`http://` is HTTP/2 without TLS). In production, unset. */
    APNS_URL: optional(z.url()),
    /**
     * The same to Android, through Firebase Cloud Messaging (HTTP v1): the service account's
     * JSON, whole (Firebase › Project settings › Service accounts › Generate new private key).
     * Without it, nothing goes to Android phones.
     */
    FCM_SERVICE_ACCOUNT: optional(
      z
        .string()
        .min(1)
        .transform((value, context) => {
          const account = parseServiceAccount(value);
          if (account === null) {
            context.addIssue({
              code: 'custom',
              message:
                'the Firebase service account’s JSON: project_id, client_email and private_key',
            });
            return z.NEVER;
          }
          return account;
        }),
    ),
    /** Only for the tests: a fake FCM and its token endpoint. In production, unset. */
    FCM_URL: optional(z.url()),
    FCM_TOKEN_URL: optional(z.url()),
  })
  .refine(
    (env) =>
      [env.APNS_KEY_ID, env.APNS_TEAM_ID, env.APNS_PRIVATE_KEY].every((v) => v === undefined) ||
      [env.APNS_KEY_ID, env.APNS_TEAM_ID, env.APNS_PRIVATE_KEY].every((v) => v !== undefined),
    {
      path: ['APNS_PRIVATE_KEY'],
      message: 'APNS_KEY_ID, APNS_TEAM_ID and APNS_PRIVATE_KEY go together: the three or none',
    },
  )
  .refine((env) => (env.IGDB_CLIENT_ID === undefined) === (env.IGDB_CLIENT_SECRET === undefined), {
    path: ['IGDB_CLIENT_SECRET'],
    message: 'IGDB_CLIENT_ID and IGDB_CLIENT_SECRET go together: both or neither',
  })
  .refine(
    (env) => {
      const dates = [env.OVERTURE_PRESALE_FROM, env.OVERTURE_PUBLIC_FROM, env.OVERTURE_CLOSES_AT];
      if (dates.every((date) => date === undefined)) return true;
      if (dates.some((date) => date === undefined)) return false;
      const [presale, publicSale, closing] = dates.map((date) => Date.parse(date ?? ''));
      return (presale ?? 0) <= (publicSale ?? 0) && (publicSale ?? 0) < (closing ?? 0);
    },
    {
      path: ['OVERTURE_CLOSES_AT'],
      message: 'the Overture Pass dates go all three and in order: presale ≤ public sale < closing',
    },
  )
  .refine(
    (env) => (env.CLOUDFLARE_PURGE_TOKEN === undefined) === (env.CLOUDFLARE_ZONE_ID === undefined),
    {
      path: ['CLOUDFLARE_ZONE_ID'],
      message: 'CLOUDFLARE_PURGE_TOKEN and CLOUDFLARE_ZONE_ID go together',
    },
  )
  .refine(
    (env) =>
      (env.RESEND_API_KEY === undefined && env.SMTP_URL === undefined) ||
      env.EMAIL_FROM !== undefined,
    {
      path: ['EMAIL_FROM'],
      message: 'RESEND_API_KEY or SMTP_URL needs EMAIL_FROM (e.g. «Klang <hi@mail.klang.gg>»)',
    },
  )
  .refine((env) => (env.IMAGE_PROXY_URL === undefined) === (env.IMAGE_PROXY_KEY === undefined), {
    path: ['IMAGE_PROXY_KEY'],
    message: 'IMAGE_PROXY_URL and IMAGE_PROXY_KEY go together: both or neither',
  })
  .refine(
    (env) =>
      !(
        env.NODE_ENV === 'production' &&
        env.IMAGE_PROXY_URL !== undefined &&
        !env.IMAGE_PROXY_URL.startsWith('https://')
      ),
    {
      path: ['IMAGE_PROXY_URL'],
      message: 'in production the image proxy is https (https://img.klangcdn.com)',
    },
  )
  .refine((env) => !(env.NODE_ENV === 'production' && env.LINK_PREVIEWS_ALLOW_LOCAL), {
    path: ['LINK_PREVIEWS_ALLOW_LOCAL'],
    message: 'in production the local machine cannot be opened to link previews',
  })
  .refine((env) => !(env.NODE_ENV === 'production' && env.INTERACTIONS_ALLOW_LOCAL), {
    path: ['INTERACTIONS_ALLOW_LOCAL'],
    message: 'in production the local machine cannot be an interactions URL',
  })
  // Without it, production would send bots to the development default (docs/10, the bot
  // gateway): better not to start, and the previous deploy keeps running.
  .refine(
    (env) =>
      !(
        env.NODE_ENV === 'production' &&
        /^wss?:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/.test(env.BOT_GATEWAY_PUBLIC_URL)
      ),
    {
      path: ['BOT_GATEWAY_PUBLIC_URL'],
      message: 'in production it is the public bot gateway (wss://bot-gateway.klang.gg)',
    },
  )
  .superRefine(refuseDevelopmentValues)
  .superRefine((env, context) => {
    checkEdition(env, context, [...SELF_ONLY, 'BOTS_BETA']);
    if (env.KLANG_EDITION !== 'self') return;
    // Nothing is sold in a self install (docs/14): no Stripe key, no Overture Pass dates.
    for (const name of ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'] as const) {
      if (env[name] !== 'dev') {
        context.addIssue({
          code: 'custom',
          path: [name],
          message: 'a self-hosted install has no billing: leave it unset',
        });
      }
    }
    for (const name of [
      'OVERTURE_PRESALE_FROM',
      'OVERTURE_PUBLIC_FROM',
      'OVERTURE_CLOSES_AT',
      'OVERTURE_SERVER_ID',
    ] as const) {
      if (env[name] !== undefined) {
        context.addIssue({
          code: 'custom',
          path: [name],
          message: 'the Overture Pass is Klang Cloud’s: leave it unset in a self-hosted install',
        });
      }
    }
  })
  .transform((env) => withBotsDefault(withEdition(env)));

export const gatewayEnvSchema = baseEnvSchema
  .extend({
    GATEWAY_HOST: z.string().min(1).default('0.0.0.0'),
    GATEWAY_PORT: port.default(3002),
    GATEWAY_PUBLIC_URL: z.string().min(1),

    DATABASE_URL: z.string().min(1),
    DATABASE_PREPARE: databasePrepare,
    VALKEY_URL: z.string().min(1),

    /**
     * To take out of the LiveKit room whoever leaves a channel (or is left without a
     * session): without this, a modified client could keep listening without showing in the list.
     */
    LIVEKIT_URL: z.string().min(1),
    LIVEKIT_API_KEY: z.string().min(1),
    LIVEKIT_API_SECRET: z.string().min(1),

    TRUST_PROXY_HOPS: trustProxyHops,
    BEHIND_CLOUDFLARE: behindCloudflare,
    ...sentryEnv,
    /**
     * Port of `/metrics` (Prometheus), separate from the public one (docs/09): on the hosting
     * platform it's only reached through the private network, because the public domain points at
     * `GATEWAY_PORT`. Unset, there are no metrics over HTTP (that's how the tests go, which
     * start several gateways).
     */
    GATEWAY_METRICS_PORT: optional(port),
    /** Interface of the metrics port. The hosting platform's private network is dual-stack. */
    GATEWAY_METRICS_HOST: z.string().min(1).default('0.0.0.0'),
    /**
     * New gateway connections per IP every 5 minutes. Unset, **10 in Klang Cloud** (docs/01) and 60
     * in a self install (`GATEWAY_CONNECTIONS_DEFAULT`). Like anonymous sign-ups, it's raised in
     * development and in CI: the test suite opens dozens of connections from the same machine.
     */
    GATEWAY_CONNECTIONS_PER_5_MIN: optional(z.coerce.number().int().min(1).max(100_000)),
    // The edition and what the web is told about the instance (`READY.instance`, docs/03).
    ...instanceEnv,
    /**
     * The API's switch (0.0.31), only to tell the web whether bots exist here
     * (`READY.instance.bots`): the gateway doesn't enforce anything with it. Unset, on in Klang
     * Cloud and off in a self install (`withBotsDefault`), as in the API.
     */
    BOTS_ENABLED: optional(flag),
  })
  .superRefine(refuseDevelopmentValues)
  .superRefine((env, context) => {
    checkEdition(env, context, SELF_ONLY);
  })
  .transform((env) => withBotsDefault(withEdition(env)))
  .transform((env) => ({
    ...env,
    GATEWAY_CONNECTIONS_PER_5_MIN:
      env.GATEWAY_CONNECTIONS_PER_5_MIN ?? GATEWAY_CONNECTIONS_DEFAULT[env.KLANG_EDITION],
  }));

/**
 * The bot gateway (`apps/bot-gateway`, Klang 0.0.25, docs/03 "El gateway de bots"): a process of
 * its own, for the bots written for Discord's API. Like the gateway's, without LiveKit (bots have
 * no voice yet) and without a per-IP connection limit (a bot's limits go by application).
 */
export const botGatewayEnvSchema = baseEnvSchema
  .extend({
    BOT_GATEWAY_HOST: z.string().min(1).default('0.0.0.0'),
    BOT_GATEWAY_PORT: port.default(3003),
    /**
     * Where bots connect and resume (`wss://bot-gateway.klang.gg`): it travels in the `READY` as
     * `resume_gateway_url`. The API reads the same variable for `GET /api/v10/gateway` and
     * `/gateway/bot`. Optional in development (`ws://localhost:<port>`), required in production.
     */
    BOT_GATEWAY_PUBLIC_URL: optional(z.string().min(1)),

    DATABASE_URL: z.string().min(1),
    DATABASE_PREPARE: databasePrepare,
    VALKEY_URL: z.string().min(1),

    /**
     * The general switch, the API's (docs/12, 12.5): off, every `IDENTIFY` closes with `4004`.
     * Unset, on in Klang Cloud and off in a self install (`withBotsDefault`).
     */
    BOTS_ENABLED: optional(flag),

    /**
     * The real IP, as the gateway's (U20): only for the ceiling of failed token checks per IP
     * (docs/03, the bot gateway, limits). Without them in production, every bot would look like
     * the hosting platform's proxy, and one IP's failures would turn everyone away.
     */
    TRUST_PROXY_HOPS: trustProxyHops,
    BEHIND_CLOUDFLARE: behindCloudflare,

    ...sentryEnv,
    /** `/metrics` (Prometheus) on its own port, as the gateway's (`GATEWAY_METRICS_PORT`). */
    BOT_GATEWAY_METRICS_PORT: optional(port),
    BOT_GATEWAY_METRICS_HOST: z.string().min(1).default('0.0.0.0'),
    ...editionEnv,
  })
  .superRefine(refusePlaceholders)
  .superRefine((env, context) => {
    checkEdition(env, context);
    if (env.NODE_ENV === 'production' && env.BOT_GATEWAY_PUBLIC_URL === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['BOT_GATEWAY_PUBLIC_URL'],
        message: 'required in production: bots resume there',
      });
    }
  })
  .transform((env) => withBotsDefault(withEdition(env)));

/** Variables the web client needs at build time (Vite exposes them). */
export const webEnvSchema = z.object({
  VITE_API_URL: z.url(),
  VITE_GATEWAY_URL: z.string().min(1),
  /** Sentry in the browser (web and panel). Optional: without a DSN it isn't downloaded or started. */
  VITE_SENTRY_DSN: z.url().optional(),
  VITE_SENTRY_ENVIRONMENT: z.string().min(1).optional(),
  /**
   * Stripe's publishable key (0.0.29, docs/06), for the embedded Checkout: `pk_test_…` or
   * `pk_live_…`. Public: it goes in the bundle. Optional: without it, the web can't show the
   * payment form.
   */
  VITE_STRIPE_PUBLISHABLE_KEY: z
    .string()
    .regex(/^pk_(test|live)_[A-Za-z0-9]+$/, { message: 'must be a Stripe publishable key (pk_…)' })
    .optional(),
});

/**
 * A self build for any domain (0.0.30, docs/14; self-runtime.ts): the API and the gateway are the
 * page's own origin, so their URLs aren't needed.
 */
export const selfWebEnvSchema = webEnvSchema.partial({
  VITE_API_URL: true,
  VITE_GATEWAY_URL: true,
});

export type ApiEnv = z.infer<typeof apiEnvSchema>;
export type GatewayEnv = z.infer<typeof gatewayEnvSchema>;
export type BotGatewayEnv = z.infer<typeof botGatewayEnvSchema>;
export type WebEnv = z.infer<typeof webEnvSchema>;

type EnvSource = Record<string, string | undefined>;

/**
 * Validates `source` against `schema`. If something fails, it writes to stderr which
 * specific variable is extra or missing and kills the process with code 1.
 */
export function loadEnv<Schema extends z.ZodType>(
  schema: Schema,
  source: EnvSource = process.env,
): z.infer<Schema> {
  const result = schema.safeParse(source);

  if (!result.success) {
    process.stderr.write(formatEnvErrors(result.error, source));
    process.exit(1);
  }

  return result.data;
}

function formatEnvErrors(error: z.ZodError, source: EnvSource): string {
  const lines = error.issues.map((issue) => {
    const name = issue.path.length > 0 ? String(issue.path[0]) : '(unknown)';
    const reason = source[name] === undefined ? 'missing and required' : issue.message;
    return `  - ${name}: ${reason}`;
  });

  return [
    '',
    'Invalid environment configuration. The process cannot start.',
    ...lines,
    '',
    'Copy .env.example to .env and fill in the missing values.',
    '',
    '',
  ].join('\n');
}
