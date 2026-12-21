/**
 * Better Auth.
 *
 * Three things that aren't the default configuration and are worth understanding:
 *
 * 1. **Ids are snowflakes.** `generateId` issues them for every model, so `sessions`,
 *    `accounts` and `verifications` use the same type as the rest of the domain
 *    (never UUID, never autoincrement).
 *
 * 2. **Promoting anonymous to registered doesn't go through here.** The plugin's default
 *    flow creates a new user and deletes the anonymous one, and that would change the
 *    `id`. `promoteAnonymousUser` does it on the same row, and
 *    `disableDeleteAnonymousUser` stays on as a safety net so no path deletes an
 *    anonymous row.
 *
 * 3. **Anonymous accounts carry placeholder email and username.** The `email` column is
 *    NOT NULL because Better Auth requires it; the placeholder goes in the reserved
 *    `.invalid` domain (RFC 2606), which is never deliverable. The source of truth for
 *    whether the account is claimed is `is_anonymous`.
 */
import { randomBytes } from 'node:crypto';

import { eq, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  GUEST_DISPLAY_NAMES,
  displayNameSchema,
  generate,
  generateAnonymousUsername,
  accountLanguage,
} from '@klang/shared';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError } from 'better-auth/api';
import { anonymous, bearer, twoFactor, username } from 'better-auth/plugins';

import { withWebCallback } from './back-to-web.js';
import { requireBetaCode } from './beta.js';
import { db } from './db.js';
import type { EmailKind } from './emails.js';
import { env } from './env.js';
import { invalidateAccess, publishToUser, revokeGatewayTickets } from './gateway.js';
import { REAL_IP_HEADER } from './http.js';
import { acceptLanguageOf, currentAcceptLanguage, localeOf } from './locale.js';
import { mailer } from './mail.js';
import { nativeTwoFactor } from './native-session.js';
import { betterAuthRateLimitStorage } from './rate-limit.js';
import { toOwnUser } from './serializers.js';
import {
  blockOnReturn,
  deviceOf,
  assertCanCreateAccount,
  flagNewAccount,
  type IpMatch,
} from './signup-blocks.js';

const ANONYMOUS_EMAIL_DOMAIN = 'anonymous.invalid';

/**
 * The IP block a sign-up matched, from `user.create.before` to `user.create.after` (Better Auth
 * passes both the same endpoint context): the account doesn't exist until in between.
 */
const flagAfterCreate = new WeakMap<object, IpMatch>();

/**
 * Where a session is born having passed the two-factor code: the second step of signing
 * in, and confirming the code when turning 2FA on (Better Auth replaces the session then).
 * Only these mark it (`twoFactorVerifiedAt`); a trusted device's sign-in doesn't.
 */
const TWO_FACTOR_VERIFY_PATHS: ReadonlySet<string> = new Set([
  '/two-factor/verify-totp',
  '/two-factor/verify-backup-code',
  '/two-factor/verify-otp',
]);
const ANONYMOUS_USERNAME_BYTES = 10;

/**
 * Links by email: Resend if there's a key; otherwise, the log (mailer.ts). It returns as
 * soon as it knows the language, without waiting for Resend.
 */
async function deliverLink(
  kind: EmailKind,
  user: { readonly id: string; readonly email: string },
  url: string,
  request: Request | undefined,
): Promise<void> {
  // In the account's language; if it follows the device, in the requester's (locale.ts).
  const locale = await localeOf(
    BigInt(user.id),
    request?.headers.get('accept-language') ?? currentAcceptLanguage(),
  );
  mailer.deliver({ type: kind, to: user.email, locale, url });
}

export const auth = betterAuth({
  baseURL: env.BETTER_AUTH_URL,
  secret: env.BETTER_AUTH_SECRET,
  trustedOrigins: [env.WEB_ORIGIN, env.ADMIN_ORIGIN],

  database: drizzleAdapter(db, {
    provider: 'pg',
    schema: {
      users: schema.users,
      sessions: schema.sessions,
      accounts: schema.accounts,
      verifications: schema.verifications,
      twoFactors: schema.twoFactors,
    },
  }),

  advanced: {
    database: {
      generateId: () => generate().toString(),
    },
    // The API decides the IP (ip.ts) and it arrives in its own header, which the client
    // can't set: toWebHeaders always overwrites it (http.ts).
    // Its own limits group an IPv6 by its /64, like ours (`ipSubject`, ip.ts): it's Better
    // Auth's default (1.7), written here so an upgrade can't change it (docs/09).
    ipAddress: { ipAddressHeaders: [REAL_IP_HEADER], ipv6Subnet: 64 },
  },

  // The names point to Drizzle's properties, not to the SQL columns.
  user: {
    modelName: 'users',
    fields: {
      name: 'displayName',
      image: 'avatarUrl',
    },
    // It travels with the session, without another query: with the deletion requested
    // (GDPR, phase 9), the API only lets one see and cancel the deletion
    // (`requireSession`). Nobody writes it through here (`input: false`): the account
    // routes set it.
    additionalFields: {
      deletionScheduledFor: { type: 'date', required: false, input: false },
    },
    // Changing the email (credentials.ts): always with a link to the **new** email, and
    // the change happens when it's opened. Never right away, not even if the current one
    // is unverified: that way nobody ends up with someone else's email, and a typo doesn't
    // leave you without a way to recover the account. The link goes out through
    // `deliverLink`, like the password recovery one.
    changeEmail: { enabled: true, updateEmailWithoutVerification: false },
  },

  // Closed over HTTP: they don't ask for the 2FA code, and `update-user` let one set the
  // username without its rules or any address as avatar, skipping the validated upload.
  // The password, the email and the username are changed through our routes
  // (credentials.ts), which do ask for it; the profile, through `PATCH /users/@me`.
  // From the server (`auth.api.*`) they still work.
  // The same with turning 2FA off and new backup codes (and reading the TOTP secret again),
  // which asked for the password alone: our routes ask for the code too (credentials.ts).
  // And `/verify-password`, which nothing uses: it only served to try passwords, at the
  // price of a hash each (docs/09, the 0.0.22 review).
  disabledPaths: [
    '/update-user',
    '/change-password',
    '/change-email',
    '/two-factor/disable',
    '/two-factor/get-totp-uri',
    '/two-factor/generate-backup-codes',
    '/verify-password',
  ],
  // Its own limits (on in production, Better Auth's default) in Valkey, shared by every
  // API, instead of each process's memory (rate-limit.ts, `betterAuthRateLimitStorage`).
  rateLimit: { customStorage: betterAuthRateLimitStorage },
  session: {
    modelName: 'sessions',
    // The device mark (docs/02, sessions): the hook below sets it from the header,
    // never the client in the body (`input: false`).
    additionalFields: {
      deviceId: { type: 'string', required: false, input: false },
      // When it passed the two-factor code (docs/09, 2FA): set by the hook below, never by
      // the client.
      twoFactorVerifiedAt: { type: 'date', required: false, input: false },
    },
  },
  account: { modelName: 'accounts' },
  verification: { modelName: 'verifications' },

  emailAndPassword: {
    enabled: true,
    requireEmailVerification: false,
    sendResetPassword: ({ user, url }, request) =>
      deliverLink('reset-password', user, url, request),
    // Resetting the password with the email link closes **all** sessions: if someone had
    // got into the account, that's exactly what's wanted. Better Auth deletes them after
    // `onPasswordReset`; here they're deleted before, so the gateway cuts the connections
    // (4012, docs/03) once they're no longer valid and they can't ask for another ticket
    // in between.
    revokeSessionsOnPasswordReset: true,
    onPasswordReset: async ({ user }) => {
      const id = BigInt(user.id);
      await db.delete(schema.sessions).where(eq(schema.sessions.userId, id));
      await revokeGatewayTickets(id);
      await publishToUser(id, GatewayEvent.SESSIONS_REVOKED, { keepSessionId: null });
    },
  },

  emailVerification: {
    sendOnSignUp: true,
    // Opening the link doesn't sign in: a session born from it skipped the two-factor code,
    // and with it the staff got into the panel with only the email (docs/09, the 0.0.22
    // review). Whoever is signed in in that browser carries on; whoever isn't, signs in.
    autoSignInAfterVerification: false,
    sendVerificationEmail: ({ user, url }, request) =>
      deliverLink('verify-email', user, withWebCallback(url, env.WEB_ORIGIN), request),
  },

  databaseHooks: {
    session: {
      create: {
        // The device mark of whoever signs in or creates the account, if it's well formed;
        // and, if the session is born from the two-factor code, when (`twoFactorVerifiedAt`).
        before: async (session, context) => {
          // A bot's user (0.0.25, docs/02 "Bots y aplicaciones") never signs in: it has no
          // credentials, and this is the defence if one ever appeared. Bots use their token.
          const [account] = await db
            .select({ bot: schema.users.bot })
            .from(schema.users)
            .where(eq(schema.users.id, BigInt(session.userId)))
            .limit(1);
          if (account?.bot === true) {
            throw new APIError('FORBIDDEN', { code: 'BOT_ACCOUNT', message: 'Bots use a token.' });
          }
          const deviceId = deviceOf(context?.headers);
          const passedTwoFactor = TWO_FACTOR_VERIFY_PATHS.has(context?.path ?? '');
          if (deviceId === null && !passedTwoFactor) return undefined;
          return {
            data: {
              ...session,
              ...(deviceId === null ? {} : { deviceId }),
              ...(passedTwoFactor ? { twoFactorVerifiedAt: new Date() } : {}),
            },
          };
        },
        // If whoever signs in has a sanction in force (they can sign in to see and appeal
        // it), their IP and device are added to that sanction's signup blocks. And their other
        // sessions are told the list changed: an open Settings › Security fetches it again
        // (`SESSIONS_UPDATE`, docs/03; 0.0.23).
        after: async (session) => {
          await blockOnReturn(session);
          await publishToUser(BigInt(session.userId), GatewayEvent.SESSIONS_UPDATE, {});
        },
      },
      // A session Better Auth deletes (signing out, revoking it): its gateway connections are
      // cut and its unredeemed tickets revoked, as when closing it from Settings › Security
      // (sessions.ts). Before, a plain sign-out left the WebSocket open (docs/09, the 0.0.22
      // review). Not when it's **replaced** by a new one of the same person (turning 2FA on
      // or off): that tab carries on with the new cookie, and cutting it would throw them out
      // mid-setup. The ones we delete ourselves with Drizzle announce it where they're deleted.
      delete: {
        after: async (session, context) => {
          if (context?.context.newSession?.session.userId === session.userId) return;
          const userId = BigInt(session.userId);
          await revokeGatewayTickets(userId, { sessionIds: [session.id] });
          await publishToUser(userId, GatewayEvent.SESSIONS_REVOKED, { sessionIds: [session.id] });
        },
      },
    },
    user: {
      create: {
        before: async (user, context) => {
          // Coming back with another account (docs/02, signup_blocks): no accounts are
          // created from the device of someone with a ban or a suspension while the block
          // lasts; from their IP, yes, but flagged for the staff (0.0.26, CGNAT). Before the
          // beta, so as not to waste a use of the code.
          const ipMatch = await assertCanCreateAccount(
            context?.headers,
            user.email.endsWith(`@${ANONYMOUS_EMAIL_DOMAIN}`) ? null : user.email,
          );
          if (ipMatch !== null && context) flagAfterCreate.set(context, ipMatch);
          // Closed beta (phase 9): without a valid code no account is created, neither
          // registered nor anonymous. Registering an anonymous one doesn't go through
          // here: it already exists.
          if (env.BETA_CLOSED) await requireBetaCode(context?.headers);
          // What `sign-up/email` brings in its body is stored as is: the name with the rules
          // of `PATCH /users/@me` (a megabyte of name used to go in), and never an avatar
          // (any address went in: a tracking pixel, an animated one without a plan). The
          // avatar is uploaded afterwards, through its route (docs/09, the 0.0.22 review).
          const name = displayNameSchema.safeParse(user.name);
          if (!name.success) {
            throw new APIError('BAD_REQUEST', {
              code: 'INVALID_DISPLAY_NAME',
              message: name.error.issues[0]?.message ?? 'Invalid name.',
            });
          }
          return {
            data: {
              ...user,
              name: name.data,
              image: null,
              // `username` is NOT NULL and anonymous accounts don't bring one.
              ...(typeof user['username'] === 'string'
                ? {}
                : { username: generateAnonymousUsername(randomBytes(ANONYMOUS_USERNAME_BYTES)) }),
            },
          };
        },
        // Every user has their settings row from minute zero, so reading them never has
        // to write nor return a gap. And, if it came from the IP of someone sanctioned, its
        // flag for the staff (`before` found it).
        after: async (user, context) => {
          await db
            .insert(schema.userSettings)
            .values({ userId: BigInt(user.id) })
            .onConflictDoNothing();
          const ipMatch = context ? flagAfterCreate.get(context) : undefined;
          if (ipMatch !== undefined) await flagNewAccount(BigInt(user.id), ipMatch);
        },
      },
      // What Better Auth changes without going through our routes (the email when the
      // link is opened, which is verified, the 2FA) also has to show in their open tabs,
      // without reloading: like any other change to their user.
      update: {
        after: async (user) => {
          const id = BigInt(user.id);
          // Verifying the email changes what a server's verification level allows them
          // (docs/04): their stored access is dropped, and the next message already knows.
          await invalidateAccess({ userId: id.toString() });
          const [row] = await db
            .select()
            .from(schema.users)
            .where(eq(schema.users.id, id))
            .limit(1);
          if (row) await publishToUser(id, GatewayEvent.USER_UPDATE, toOwnUser(row));
        },
      },
    },
  },

  plugins: [
    username({ displayUsername: false }),
    // 2FA (TOTP): mandatory for the platform staff (phase 6); for everyone else, in
    // phase 9. With it on, signing in also asks for the code.
    twoFactor({
      issuer: 'Klang',
      schema: { twoFactor: { modelName: 'twoFactors' } },
    }),
    anonymous({
      disableDeleteAnonymousUser: true,
      // In the language of the creator's device (it has no settings yet); if it isn't one
      // of ours, in English.
      generateName: (context) =>
        GUEST_DISPLAY_NAMES[
          accountLanguage(null, acceptLanguageOf(context.headers) ?? currentAcceptLanguage())
        ],
      generateRandomEmail: () =>
        `${generateAnonymousUsername(randomBytes(ANONYMOUS_USERNAME_BYTES))}@${ANONYMOUS_EMAIL_DOMAIN}`,
    }),
    // The mobile app's session (docs/19 §5, native-session.ts): `Authorization: Bearer <token>`
    // instead of the cookie; the web doesn't send it and carries on with its cookie.
    // `requireSignature`: only the token **with its signature** (`<token>.<signature>`, the
    // cookie's value, which the app gets in `set-auth-token`) is taken. Without it, the plugin
    // also took the bare token and signed it itself, and the bare token isn't a secret kept
    // from the web: it comes in the JSON of signing in and of `get-session`, readable by any
    // script on the page, so an XSS could have walked off with a session that outlives the tab.
    // After `twoFactor`: its after hook deletes the session a 2FA sign-in opened, and this
    // one must see that, so no token of a session that no longer exists goes out.
    bearer({ requireSignature: true }),
    nativeTwoFactor(),
  ],
});
