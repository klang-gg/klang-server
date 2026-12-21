import { randomUUID } from 'node:crypto';

import {
  BETA_HEADER,
  DEVICE_HEADER,
  ErrorCode,
  redactUrlTokens,
  type BetaStatus,
} from '@klang/shared';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';

import { isBotApiPath, registerBotApi } from './bot-rest/plugin.js';
import { discoveryOn, instance, selfHosted, sellsPlans } from './edition.js';
import { env } from './env.js';
import { ApiError, registerErrorHandler } from './errors.js';
import { routePath } from './http.js';
import { registerRequestLocale } from './locale.js';
import { BUCKETS, enforce, forget, ipSubject } from './rate-limit.js';
import { registerAccountRoutes } from './routes/account.js';
import { registerAdminAccountRoutes } from './routes/admin-accounts.js';
import { registerAdminApplicationRoutes } from './routes/admin-applications.js';
import { registerAdminBannerRoutes } from './routes/admin-banners.js';
import { registerAdminBetaRoutes } from './routes/admin-beta.js';
import { registerAdminBillingRoutes } from './routes/admin-billing.js';
import { registerAdminDecisionRoutes } from './routes/admin-decisions.js';
import { registerAdminDeleteAllRoutes } from './routes/admin-delete-all.js';
import { registerAdminDiscoveryRoutes } from './routes/admin-discovery.js';
import { registerAdminGameRoutes } from './routes/admin-games.js';
import { registerAdminModifiedClientRoutes } from './routes/admin-modified-clients.js';
import { registerAdminOvertureRoutes } from './routes/admin-overture.js';
import { registerAdminSignupBlockRoutes } from './routes/admin-signup-blocks.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerApplicationRoutes } from './routes/applications.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerAutomodRoutes } from './routes/automod.js';
import { registerBillingRoutes } from './routes/billing.js';
import { registerChannelRoutes } from './routes/channels.js';
import { registerDecisionRoutes } from './routes/decisions.js';
import { registerDiscordRoutes } from './routes/discord.js';
import { DISCOVERY_ROUTE, registerDiscoveryRoutes } from './routes/discovery.js';
import { registerDmPrivacyRoutes } from './routes/dm-privacy.js';
import { registerEmojiRoutes } from './routes/emojis.js';
import { registerGameRoutes } from './routes/games.js';
import { registerGifRoutes } from './routes/gifs.js';
import { registerGuildProfileRoutes } from './routes/guild-profile.js';
import { registerInteractionRoutes } from './routes/interactions.js';
import { registerLivekitRoutes } from './routes/livekit.js';
import { registerModifiedClientRoutes } from './routes/modified-client.js';
import { registerMuteRoutes } from './routes/mutes.js';
import { registerNotificationLevelRoutes } from './routes/notification-levels.js';
import { registerNotificationRoutes } from './routes/notifications.js';
import { registerOvertureRoutes } from './routes/overture.js';
import { registerConversationPinRoutes } from './routes/pinned-conversations.js';
import { registerPushDeviceRoutes } from './routes/push-devices.js';
import { registerRelationshipRoutes } from './routes/relationships.js';
import { registerReportRoutes } from './routes/reports.js';
import { registerRolePanelRoutes } from './routes/role-panels.js';
import { registerSavedMessageRoutes } from './routes/saved-messages.js';
import { registerSearchRoutes } from './routes/search.js';
import { SECRET_SCANNING_ROUTE, registerSecretScanningRoutes } from './routes/secret-scanning.js';
import { registerServerRoutes } from './routes/servers.js';
import { registerStatsRoutes } from './routes/stats.js';
import { registerStickerRoutes } from './routes/stickers.js';
import { registerThemeRoutes } from './routes/themes.js';
import { registerThreadRoutes } from './routes/threads.js';
import { registerTicketRoutes } from './routes/tickets.js';
import { registerNoteRoutes } from './routes/user-notes.js';
import { registerUserRoutes } from './routes/users.js';
import { registerVoiceStatusRoutes } from './routes/voice-status.js';
import { registerVoiceRoutes } from './routes/voice.js';
import { registerWebhookRoutes } from './routes/webhooks.js';
import { githubKeys, type SecretScanningKeys } from './secret-scanning.js';
import { IMAGE_PROXY_PREFIX, MEDIA_PREFIX, registerSelfMediaRoutes } from './self-media.js';
import { sessionCookies, requireSession } from './session.js';
import { phase, registerTiming } from './timing.js';

const ALLOWED_METHODS = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
// The closed beta code one travels when creating the account (phase 9); the device mark,
// when creating it, when signing in and when asking for the gateway ticket (docs/02, sessions).
const ALLOWED_HEADERS = ['content-type', 'authorization', BETA_HEADER, DEVICE_HEADER].join(', ');
const PREFLIGHT_MAX_AGE = '86400';
/** The Overture Pass status: the landing reads it too, from its own origin (docs/09). */
const OVERTURE_ROUTE = '/api/v1/overture';
/** The admin panel's API: only its origin gets in (`registerCors`). */
const ADMIN_PREFIX = '/api/admin/';
/** /api/v1 routes that don't require a session. */
const PUBLIC_ROUTES = new Set(['/api/v1/beta', OVERTURE_ROUTE]);
/** An invite's preview without a session (`GET /public/invites/:code`), with its own cap. */
const PUBLIC_INVITE = '/api/v1/public/invites/:code';
/**
 * Executing an incoming webhook (docs/02): server to server, without a session, cookies or
 * CORS. Its routes set their own limits.
 */
const WEBHOOK_EXECUTE_PREFIX = '/api/webhooks/';

/**
 * CORS by hand, without a plugin.
 *
 * The case is so narrow that a dependency isn't worth it: there are exactly **two**
 * origins with credentials, the web client's (`WEB_ORIGIN`) and the admin panel's
 * (`ADMIN_ORIGIN`). The landing (`LANDING_ORIGIN`) can only read, without credentials, the
 * Overture Pass status. The caller's `Origin` is only echoed back if it's one of those
 * literals, so there's no way for a third party to sneak in. `Vary: Origin` stops an
 * intermediate cache from sharing the response between different origins.
 *
 * The panel's API (`/api/admin/v1`) is only for the panel's origin: the web's got
 * credentialed CORS there too, so a script on the web (an XSS) could drive the panel with a
 * staff member's session (docs/09, the 0.0.22 review). A request with another `Origin`, 403;
 * without one (not a browser), as before.
 */
function registerCors(app: FastifyInstance): void {
  app.addHook('onRequest', async (request, reply) => {
    const origin = request.headers.origin;
    // By the route reached and by the raw path: a preflight reaches `/*`, and `%61dmin`
    // reaches the panel's routes (http.ts, `routePath`).
    const toPanel =
      routePath(request).startsWith(ADMIN_PREFIX) || request.url.startsWith(ADMIN_PREFIX);
    if (toPanel && origin !== undefined && origin !== env.ADMIN_ORIGIN) {
      throw new ApiError(ErrorCode.MISSING_ACCESS, 403);
    }
    // A webhook's URL gets no CORS from anyone, the web's origin included: publishing is
    // server to server, and without cookies there's nothing a browser could take from it. The
    // same for the bots' API (`/api/v10`, `/api/v9` and their webhook aliases, 0.0.25): a
    // token, never a cookie, and nothing a browser page should call. And GitHub's secret
    // scanning notices (0.0.26): signed server to server.
    const path = routePath(request);
    if (
      path.startsWith(WEBHOOK_EXECUTE_PREFIX) ||
      // A self-hosted install's image proxy and bot CDN (0.0.30): images, with their own CORS.
      path.startsWith(IMAGE_PROXY_PREFIX) ||
      path.startsWith(MEDIA_PREFIX) ||
      path === SECRET_SCANNING_ROUTE ||
      isBotApiPath(path) ||
      isBotApiPath(request.url)
    ) {
      return;
    }
    if (origin === env.WEB_ORIGIN || origin === env.ADMIN_ORIGIN) {
      reply.header('access-control-allow-origin', origin);
      reply.header('access-control-allow-credentials', 'true');
      reply.header('vary', 'Origin');
    } else if (
      origin === env.LANDING_ORIGIN &&
      request.method === 'GET' &&
      routePath(request) === OVERTURE_ROUTE
    ) {
      // The landing only reads the counter and the founders: no credentials, and nothing else.
      reply.header('access-control-allow-origin', origin);
      reply.header('vary', 'Origin');
    }
  });

  app.options('/*', async (_request, reply) => {
    reply.header('access-control-allow-methods', ALLOWED_METHODS);
    reply.header('access-control-allow-headers', ALLOWED_HEADERS);
    reply.header('access-control-max-age', PREFLIGHT_MAX_AGE);
    await reply.status(204).send();
  });
}

/**
 * The policy for what the API returns: JSON, never something that gets rendered or run.
 * If a browser ever opened a response as a document (a direct link, a type mistake), it
 * can't load anything, nor go inside a frame, nor submit forms.
 */
const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/** Two years, with subdomains: what the preload lists ask for. */
const HSTS = 'max-age=63072000; includeSubDomains';

/**
 * Security headers on **every** response, errors included (docs/09).
 *
 * HSTS only in production: in development everything is `http://localhost`, and a browser
 * that remembered it would force HTTPS on anything else served on that host.
 * `no-store` on the API because what it returns belongs to one specific user: no
 * intermediate cache should keep it.
 */
function registerSecurityHeaders(app: FastifyInstance): void {
  const inProduction = env.NODE_ENV === 'production';

  app.addHook('onRequest', (request, reply, done) => {
    reply.header('content-security-policy', API_CSP);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('x-frame-options', 'DENY');
    reply.header('cross-origin-opener-policy', 'same-origin');
    reply.header('cross-origin-resource-policy', 'same-site');
    if (inProduction) reply.header('strict-transport-security', HSTS);
    // On everything, not only what starts with `/api/` as written: `/%61pi/v1/…` reaches the
    // same routes (http.ts, `routePath`). Nothing the API serves wants caching.
    reply.header('cache-control', 'no-store');
    done();
  });
}

/**
 * By default Fastify rejects a POST with `content-type: application/json` and an empty
 * body, and Better Auth sends some like that (signing out, for instance).
 */
function acceptEmptyJsonBody(app: FastifyInstance): void {
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (_request, body: string, done) => {
      if (body.length === 0) {
        done(null, undefined);
        return;
      }
      try {
        done(null, JSON.parse(body) as unknown);
      } catch {
        // Broken JSON is the sender's fault: 400, not a 500 of ours in the logs.
        done(new ApiError(ErrorCode.INVALID_BODY, 400), undefined);
      }
    },
  );
}

/** Where a two-factor verification code is checked (Better Auth). */
const CODE_ROUTES: ReadonlySet<string> = new Set([
  '/api/auth/two-factor/verify-totp',
  '/api/auth/two-factor/verify-backup-code',
  '/api/auth/two-factor/verify-otp',
  '/api/auth/two-factor/send-otp',
]);

/** The account's sensitive bits: they ask for the password or send an email (docs/09). */
const ACCOUNT_ROUTES: ReadonlySet<string> = new Set([
  '/api/auth/two-factor/enable',
  '/api/auth/change-password',
  '/api/auth/set-password',
  '/api/auth/change-email',
  '/api/auth/request-password-reset',
  '/api/auth/forget-password',
  '/api/auth/reset-password',
  '/api/auth/send-verification-email',
  '/api/auth/delete-user',
]);

/** The route that mounts Better Auth (routes/auth.ts). */
const AUTH_ROUTE = '/api/auth/*';

/**
 * The path Better Auth will see, checked to be the one the client wrote (docs/09, rate
 * limits and paths).
 *
 * Better Auth gets `new URL(request.url)`, which resolves `/./`, `/../`, `%2e` and `\`
 * before routing: `/api/auth/./sign-in/email` reached the sign-in while the buckets below,
 * which compared the raw text, saw an unknown path and let it through. None of its routes
 * needs any of that, so a path that changes when normalised, or that carries a `%`
 * (nothing of Better Auth is percent-encoded, and its router could decode it), is
 * rejected; and the trailing slashes go, as Better Auth's own limiter does.
 */
function authPath(request: FastifyRequest): string {
  const raw = request.url.split('?')[0] ?? '';
  const normalised = new URL(request.url, env.BETTER_AUTH_URL).pathname;
  if (raw.includes('%') || normalised !== raw) throw new ApiError(ErrorCode.INVALID_PARAMS, 400);
  return raw.replace(/\/+$/, '');
}

/**
 * Whose `loginAccount` bucket a password sign-in spends: its email or its username, trimmed and
 * in lower case (how Better Auth looks them up). Null for anything else (a social sign-in, a
 * sign-up, a malformed body): those only spend the per-IP one.
 */
function loginAccountOf(path: string, body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  const field =
    path === '/api/auth/sign-in/email'
      ? 'email'
      : path === '/api/auth/sign-in/username'
        ? 'username'
        : null;
  if (field === null) return null;
  const value = (body as Record<string, unknown>)[field];
  if (typeof value !== 'string') return null;
  const normalised = value.trim().toLowerCase();
  // Capped: the key is ours, whatever someone sends.
  return normalised === '' ? null : `${field}:${normalised.slice(0, 320)}`;
}

/**
 * Signing in right empties the account's bucket: only failures in a row count, so whoever
 * knows the password isn't kept out by someone else's attempts while there's a try left.
 */
function registerLoginReset(app: FastifyInstance): void {
  app.addHook('onResponse', async (request, reply) => {
    if (request.method !== 'POST' || reply.statusCode !== 200) return;
    const route = routePath(request);
    if (route !== AUTH_ROUTE) return;
    const account = loginAccountOf(authPath(request), request.body);
    if (account !== null) await forget(BUCKETS.loginAccount, account).catch(() => undefined);
  });
}

/**
 * Rate limit (limits in docs/01-arquitectura.md).
 *
 * The login bucket goes by IP because nobody is identified yet; the global one goes by
 * user, which is what the document says, and for that the session is resolved in the
 * hook and reused in the route.
 */
function registerRateLimits(app: FastifyInstance): void {
  app.addHook('preHandler', async (request, reply) => {
    // The preflight carries no credentials and doesn't count as a user request: asking it
    // for a session turns it into a 401 and the browser blocks the real request.
    if (request.method === 'OPTIONS') return;

    const route = routePath(request);
    const path = route === AUTH_ROUTE ? authPath(request) : route;

    if (path === '/api/auth/sign-in/anonymous') {
      await enforce(BUCKETS.anonymous, ipSubject(request), reply);
      return;
    }

    if (path.startsWith('/api/auth/sign-up')) {
      await enforce(BUCKETS.signup, ipSubject(request), reply);
      return;
    }

    if (path.startsWith('/api/auth/sign-in')) {
      const ip = ipSubject(request);
      const account = loginAccountOf(path, request.body);
      if (account === null) {
        await enforce(BUCKETS.login, ip, reply);
        return;
      }
      // Per IP and account, so behind a CGNAT someone else's failures don't count for you;
      // per IP, a higher cap for any account; and per account, whatever the IP (0.0.26,
      // rate-limit.ts).
      await enforce(BUCKETS.login, `${ip}:${account}`, reply);
      await enforce(BUCKETS.loginIp, ip, reply);
      await enforce(BUCKETS.loginAccount, account, reply);
      return;
    }

    if (CODE_ROUTES.has(path)) {
      await enforce(BUCKETS.twoFactor, ipSubject(request), reply);
      return;
    }

    if (ACCOUNT_ROUTES.has(path)) {
      await enforce(BUCKETS.account, ipSubject(request), reply);
      return;
    }

    // Discovery is visible without a session: its route sets its own limit (by IP or by user).
    if (path === DISCOVERY_ROUTE && request.method === 'GET') return;

    // The public bits of /api/v1 (whether the beta is closed): no session, capped by IP.
    if (PUBLIC_ROUTES.has(path)) {
      await enforce(BUCKETS.public, ipSubject(request), reply);
      return;
    }
    if (request.method === 'GET' && path === PUBLIC_INVITE) {
      await enforce(BUCKETS.invitePreviewPublic, ipSubject(request), reply);
      return;
    }

    if (path.startsWith('/api/admin/v1/')) {
      const session = await requireSession(request);
      await enforce(BUCKETS.admin, session.userId.toString(), reply);
      return;
    }

    if (path.startsWith('/api/v1/')) {
      await phase('session', async () => {
        const session = await requireSession(request);
        await enforce(BUCKETS.global, session.userId.toString(), reply);
      });
    }
  });
}

/**
 * The session cookie, up to date on every response (session.ts, `cookiesPendientes`): if
 * Better Auth extended it while resolving the session, the browser gets the new expiry.
 * If the response already carries its own `set-cookie` (Better Auth's routes: sign in,
 * sign out), that one wins: a sign-out is never overwritten with the old cookie.
 */
function registerSessionCookies(app: FastifyInstance): void {
  app.addHook('onSend', async (request, reply, payload) => {
    const cookies = sessionCookies(request);
    if (cookies.length > 0 && !reply.hasHeader('set-cookie')) reply.header('set-cookie', cookies);
    return payload;
  });
}

/**
 * Only for the tests: where the request log goes (and from which level), to check what it
 * writes, the token of a webhook's URL included (webhooks.test.ts). Without it, stdout.
 */
export interface ServerOptions {
  readonly logStream?: { write(line: string): void } | undefined;
  readonly logLevel?: string | undefined;
  /**
   * The keys that sign GitHub's secret scanning notices: GitHub's (fetched) unless a test
   * passes its own, so the tests never call GitHub.
   */
  readonly secretScanningKeys?: SecretScanningKeys | undefined;
}

export function buildServer(options: ServerOptions = {}): FastifyInstance {
  const app = Fastify({
    // The config is passed, not the pino instance: with its own instance Fastify narrows
    // its type and `FastifyInstance` no longer fits the functions that register routes.
    // Each request's URL is logged without its one-time tokens (`redactUrlTokens`): the
    // password reset and email verification links used to go in whole.
    logger: {
      level: options.logLevel ?? env.LOG_LEVEL,
      ...(options.logStream === undefined ? {} : { stream: options.logStream }),
      serializers: {
        req: (request: FastifyRequest) => ({
          method: request.method,
          url: redactUrlTokens(request.url),
          host: request.host,
          remoteAddress: request.ip,
        }),
      },
    },
    // The API sits behind Cloudflare: the real IP arrives in `X-Forwarded-For`. We trust
    // the proxies that really are there and not all of them: with `true`, Fastify kept
    // the first entry, which the client writes, and sending a different one on each attempt
    // was enough to get around the per-IP password limit (docs/09).
    // (It's what `trustProxy: n` does, which Fastify's types don't accept: hop i counting
    // from the socket is trusted if i < n.)
    trustProxy: (_address: string, hop: number) => hop < env.TRUST_PROXY_HOPS,
    genReqId: () => randomUUID(),
  });

  acceptEmptyJsonBody(app);
  registerSecurityHeaders(app);
  registerCors(app);
  registerErrorHandler(app);
  registerRequestLocale(app);

  app.get('/health', () => ({ status: 'ok' }));

  // Whether the beta is closed (phase 9): the web asks before showing the sign-in, to ask
  // for the code. Public: whoever asks doesn't have an account yet. Since 0.0.30, with what the
  // sign-in and sign-up screens need to know about the instance (docs/14: the edition, the
  // operator's terms): the request they already made, not one more.
  app.get('/api/v1/beta', (): BetaStatus => ({ closed: env.BETA_CLOSED, instance }));

  // Before the limits, which is where the session is resolved: it counts too.
  registerTiming(app);
  registerRateLimits(app);
  registerLoginReset(app);
  registerSessionCookies(app);

  registerAuthRoutes(app);
  registerUserRoutes(app);
  registerModifiedClientRoutes(app);
  registerAccountRoutes(app);
  registerRelationshipRoutes(app);
  registerChannelRoutes(app);
  registerMuteRoutes(app);
  registerNotificationLevelRoutes(app);
  registerPushDeviceRoutes(app);
  registerDmPrivacyRoutes(app);
  registerConversationPinRoutes(app);
  registerSearchRoutes(app);
  registerServerRoutes(app);
  registerGuildProfileRoutes(app);
  registerEmojiRoutes(app);
  registerStickerRoutes(app);
  registerAutomodRoutes(app);
  registerRolePanelRoutes(app);
  registerTicketRoutes(app);
  registerDiscordRoutes(app);
  registerStatsRoutes(app);
  // Discovery, optional in a self install (docs/14): off, its routes don't exist (404).
  if (discoveryOn) registerDiscoveryRoutes(app);
  registerVoiceRoutes(app);
  registerVoiceStatusRoutes(app);
  registerGifRoutes(app);
  registerSavedMessageRoutes(app);
  registerNoteRoutes(app);
  registerGameRoutes(app);
  registerThemeRoutes(app);
  registerLivekitRoutes(app);
  registerReportRoutes(app);
  registerDecisionRoutes(app);
  registerNotificationRoutes(app);
  registerAdminRoutes(app);
  registerAdminDecisionRoutes(app);
  registerAdminDeleteAllRoutes(app);
  registerAdminAccountRoutes(app);
  registerAdminBannerRoutes(app);
  // Only Klang Cloud sells (docs/14): in a self install, buying, managing, Stripe's webhooks, the
  // Overture Pass, its gift codes and the panel's business screens don't exist (404).
  if (sellsPlans) {
    registerBillingRoutes(app);
    registerOvertureRoutes(app);
    registerAdminBillingRoutes(app);
    registerAdminOvertureRoutes(app);
  }
  registerAdminBetaRoutes(app);
  registerAdminGameRoutes(app);
  if (discoveryOn) registerAdminDiscoveryRoutes(app);
  registerAdminModifiedClientRoutes(app);
  registerAdminSignupBlockRoutes(app);
  registerWebhookRoutes(app);
  registerSecretScanningRoutes(app, options.secretScanningKeys ?? githubKeys);
  registerApplicationRoutes(app);
  registerAdminApplicationRoutes(app);
  registerThreadRoutes(app);
  registerInteractionRoutes(app);
  // The bots' REST API (0.0.25): its own plugin, with its own errors, body parser and limits.
  registerBotApi(app);
  // A self-hosted install has no Cloudflare: the API serves the image proxy and the bots' CDN
  // that are Workers in Klang Cloud (0.0.30, docs/14).
  if (selfHosted) registerSelfMediaRoutes(app);

  return app;
}
