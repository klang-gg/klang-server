/**
 * Applications and bots, the internal side (Klang 0.0.25, U5; docs/02 "Bots y aplicaciones",
 * docs/12 sections 3, 12.5 and 13, docs/09 bots and the public API). The routes are in
 * `routes/applications.ts` (the portal, installing, Integrations) and
 * `routes/admin-applications.ts` (the staff panel); the contract, in `@klang/shared`
 * (applications.ts).
 *
 * - **An application is a bot user.** Creating one writes, in one transaction, a `users` row with
 *   `bot = true` and the application's id (a `<id>@bots.invalid` filler email, no `accounts` or
 *   `sessions`), the `applications` row and its token's hash. The token is returned once.
 * - **The closed beta** (`bot_developers`, N3): only the list creates applications and installs
 *   bots. Leaving it suspends the person's applications (`suspension_reason = beta_removed`, so
 *   coming back lifts exactly those).
 * - **Installing** puts the bot in the server as a member with its **managed role**, which carries
 *   the approved permissions, translated from Discord's bits, never more than the installer has
 *   (`assertNoEscalation`). It isn't a join by invite: no raid protection, no verification level.
 * - **Revoking a token** (resetting it, suspending, deleting, leaving the beta) drops its Valkey
 *   cache and publishes `bot:token-revoked`: `/api/v10` stops taking it and the bot gateway
 *   closes with `4004`, at once.
 *
 * Indexes: `applications (owner_id)` for an owner's list and the cap; `application_installations`
 * by its PK `(application_id, guild_id)` for a bot's servers and cap, and `(guild_id)` for a
 * server's bots and cap; `application_tokens` by its PK; `bot_developers` by its PK.
 */
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNull,
  lt,
  or,
  ownerKeepsBotsStopped,
  schema,
  serverFor,
  sql,
} from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  BETA_REMOVED_REASON,
  OWNER_BLOCKED_REASON,
  DEFAULT_BOT_GUILD_LIMIT,
  DEVELOPER_TERMS_VERSION,
  ErrorCode,
  LIMITED_INTENT_FLAGS,
  MAX_APPLICATIONS_PER_DEVELOPER,
  MAX_BOTS_PER_GUILD,
  MAX_ROLES_PER_GUILD,
  MAX_SERVERS_PER_USER,
  PRIVILEGED_INTENTS_FREE_GUILDS,
  Permission,
  botGuildCapRefusal,
  computePermissions,
  flagsAboveFreeGuilds,
  flagsWithIntents,
  fromAnyId,
  fromDiscordPermissions,
  generate,
  grantableDiscordPermissions,
  has,
  intentsLostAboveFreeGuilds,
  intentsOfFlags,
  normalizeUsername,
  toCompatId,
  unreviewedIntentsTurnedOn,
  untranslatedDiscordPermissions,
  type PrivilegedIntentName,
  type AdminApplication,
  type AdminBotDeveloper,
  type Application,
  type AuthorizeGuild,
  type AuthorizeInfo,
  type DeveloperStatus,
  type GuildBot,
  type PublicUser,
  type StaffRole,
  type UpdateApplicationInput,
} from '@klang/shared';
import { generateBotToken, hashBotToken } from '@klang/shared/server-only';

import { ensureVerifyKeys } from './app-signing-keys.js';
import {
  forgetCachedIntents,
  latestRejections,
  tellIntentsOff,
  type StoredRejection,
} from './app-verification.js';
import { latestBetaRequestOf } from './bot-beta-requests.js';
import { announceRevoked, resumeBotsOfOwner, tokenHashesOf } from './bot-revocation.js';
import {
  announceApplicationCommandsChanged,
  announceGuildCommandsChanged,
} from './command-catalogue.js';
import { publishCommandsChanged } from './command-changes.js';
import { db } from './db.js';
import { decide, revokeDecision, type DecisionInput, type DecisionRow } from './decisions.js';
import { botsBetaOn, developerTermsRequired } from './edition.js';
import { env } from './env.js';
import { ApiError } from './errors.js';
import { invalidatePermissions, publishToGuild, publishToUser } from './gateway.js';
import { invalidateOnlineCount } from './online-count.js';
import { announceProfile } from './profile.js';
import { toPublicUser } from './serializers.js';
import { audit, memberOf } from './servers.js';
import { adminUsers } from './staff.js';
import { deleteObject, publicUrlFor } from './storage.js';
import { translateUniqueViolation } from './users.js';
import { SUSPENDED_GUILDS } from './validity.js';
import { valkey } from './valkey.js';

type ApplicationRow = typeof schema.applications.$inferSelect;
type UserRow = typeof schema.users.$inferSelect;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// --- The beta ---

async function developerOf(userId: bigint) {
  const [row] = await db
    .select()
    .from(schema.botDevelopers)
    .where(eq(schema.botDevelopers.userId, userId))
    .limit(1);
  return row ?? null;
}

/**
 * A self install without the bots' beta (docs/14, `BOTS_BETA`): any registered account is a
 * developer, so its row is written the first time it uses the portal. The row is still what
 * the rest reads (creating applications locks it; the bots' REST and gateway look their owner up
 * in it), so nothing else changes.
 */
async function joinOpenBeta(userId: bigint) {
  await db
    .insert(schema.botDevelopers)
    .values({ userId, note: 'open to every account (BOTS_BETA off)' })
    .onConflictDoNothing();
  return developerOf(userId);
}

/**
 * That this account can use the portal and install bots: bots on (`BOTS_ENABLED`), a registered
 * account (not a guest) and on the beta's list (in a self install without the beta, any
 * registered account). Otherwise 403 `4090`, the same for all three.
 */
export async function requireDeveloper(session: {
  readonly userId: bigint;
  readonly isAnonymous: boolean;
}) {
  if (!env.BOTS_ENABLED || session.isAnonymous) {
    throw new ApiError(ErrorCode.NOT_A_BOT_DEVELOPER, 403);
  }
  const row =
    (await developerOf(session.userId)) ?? (botsBetaOn ? null : await joinOpenBeta(session.userId));
  if (!row) throw new ApiError(ErrorCode.NOT_A_BOT_DEVELOPER, 403);
  return row;
}

async function liveApplicationCount(ownerId: bigint, executor: Transaction | typeof db = db) {
  const [row] = await executor
    .select({ total: count() })
    .from(schema.applications)
    .where(and(eq(schema.applications.ownerId, ownerId), isNull(schema.applications.deletedAt)));
  return row?.total ?? 0;
}

export async function developerStatus(userId: bigint): Promise<DeveloperStatus> {
  const [row, request] = await Promise.all([developerOf(userId), latestBetaRequestOf(userId)]);
  return {
    // Without the beta (a self install, docs/14), every registered account; the route already
    // turned guests away.
    developer: row !== null || !botsBetaOn,
    request,
    botsEnabled: env.BOTS_ENABLED,
    termsVersion: DEVELOPER_TERMS_VERSION,
    acceptedTermsVersion: row?.termsVersion ?? null,
    termsAcceptedAt: row?.termsAcceptedAt?.toISOString() ?? null,
    // Klang Cloud's developer terms don't exist in a self install: nothing to accept.
    termsAccepted: !developerTermsRequired || row?.termsVersion === DEVELOPER_TERMS_VERSION,
    applicationCount: row === null ? 0 : await liveApplicationCount(userId),
    applicationLimit: MAX_APPLICATIONS_PER_DEVELOPER,
  };
}

function assertCurrentTerms(version: string): void {
  if (version !== DEVELOPER_TERMS_VERSION) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      version: `The developer terms in force are ${DEVELOPER_TERMS_VERSION}.`,
      termsVersion: DEVELOPER_TERMS_VERSION,
    });
  }
}

/** Accepting the developer terms: the version and when, in `bot_developers`. */
export async function acceptDeveloperTerms(
  userId: bigint,
  version: string,
  executor: Transaction | typeof db = db,
): Promise<void> {
  assertCurrentTerms(version);
  await executor
    .update(schema.botDevelopers)
    .set({ termsVersion: version, termsAcceptedAt: new Date() })
    .where(eq(schema.botDevelopers.userId, userId));
}

// --- Reading ---

/**
 * Applications stopped by their owner's account (`owner_blocked`, U20) whose owner is free
 * again, as a suspension that ran out: lifted as they're read (no job notices the expiry; the
 * bots' REST and gateway do the same when they authenticate). Returns the rows as they are now.
 */
async function refreshOwnerBlocks(rows: readonly ApplicationRow[]): Promise<ApplicationRow[]> {
  const owners = [
    ...new Set(
      rows
        .filter((row) => row.suspensionReason === OWNER_BLOCKED_REASON && row.deletedAt === null)
        .map((row) => row.ownerId),
    ),
  ];
  if (owners.length === 0) return [...rows];
  for (const owner of owners) await resumeBotsOfOwner(owner);
  const ids = rows.map((row) => row.id);
  const now = await db
    .select()
    .from(schema.applications)
    .where(inArray(schema.applications.id, ids))
    .limit(ids.length);
  const byId = new Map(now.map((row) => [row.id, row]));
  return rows.map((row) => byId.get(row.id) ?? row);
}

/** An application by id, not deleted; with `ownerId`, only that owner's. Else 404 `5080`. */
export async function requireApplication(
  applicationId: bigint,
  ownerId?: bigint,
): Promise<ApplicationRow> {
  const [row] = await db
    .select()
    .from(schema.applications)
    .where(and(eq(schema.applications.id, applicationId), isNull(schema.applications.deletedAt)))
    .limit(1);
  if (!row || (ownerId !== undefined && row.ownerId !== ownerId)) {
    throw new ApiError(ErrorCode.UNKNOWN_APPLICATION, 404);
  }
  return row;
}

async function botUsers(ids: readonly bigint[]): Promise<Map<bigint, UserRow>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select()
    .from(schema.users)
    .where(inArray(schema.users.id, unique))
    .limit(unique.length);
  return new Map(rows.map((row) => [row.id, row]));
}

async function guildCounts(applicationIds: readonly bigint[]): Promise<Map<bigint, number>> {
  if (applicationIds.length === 0) return new Map();
  const rows = await db
    .select({ applicationId: schema.applicationInstallations.applicationId, total: count() })
    .from(schema.applicationInstallations)
    .where(inArray(schema.applicationInstallations.applicationId, [...applicationIds]))
    .groupBy(schema.applicationInstallations.applicationId)
    .limit(applicationIds.length);
  return new Map(rows.map((row) => [row.applicationId, row.total]));
}

async function tokenInfos(applicationIds: readonly bigint[]) {
  if (applicationIds.length === 0) return new Map<bigint, Application['token']>();
  const rows = await db
    .select({
      applicationId: schema.applicationTokens.applicationId,
      createdAt: schema.applicationTokens.createdAt,
      lastUsedAt: schema.applicationTokens.lastUsedAt,
    })
    .from(schema.applicationTokens)
    .where(inArray(schema.applicationTokens.applicationId, [...applicationIds]))
    .limit(applicationIds.length);
  return new Map(
    rows.map((row) => [
      row.applicationId,
      {
        createdAt: row.createdAt.toISOString(),
        lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
      },
    ]),
  );
}

/** A person as anyone sees them, or `null` if they're gone (a deleted account). */
function livePublicUser(row: UserRow | undefined): PublicUser | null {
  return row?.deletedAt !== null ? null : toPublicUser(row);
}

function iconUrlOf(row: ApplicationRow): string | null {
  return row.iconKey === null ? null : publicUrlFor(row.iconKey);
}

function suspensionOf(row: ApplicationRow): Application['suspension'] {
  return row.suspendedAt === null
    ? null
    : { at: row.suspendedAt.toISOString(), reason: row.suspensionReason };
}

/** Applications as their owner sees them, in a few queries whatever their number. */
export async function serializeApplications(
  given: readonly ApplicationRow[],
): Promise<Application[]> {
  const rows = await refreshOwnerBlocks(given);
  const ids = rows.map((row) => row.id);
  const [bots, counts, tokens, verifyKeys] = await Promise.all([
    botUsers(ids),
    guildCounts(ids),
    tokenInfos(ids),
    // The public key, made the first time the portal shows it (0.0.26, app-signing-keys.ts).
    ensureVerifyKeys(rows),
  ]);
  return rows.flatMap((row) => {
    const bot = bots.get(row.id);
    if (!bot) return [];
    return [
      {
        id: row.id.toString(),
        compatId: toCompatId(row.id).toString(),
        name: row.name,
        description: row.description,
        iconUrl: iconUrlOf(row),
        bot: toPublicUser(bot),
        flags: row.flags,
        intents: intentsOfFlags(row.flags),
        guildCount: counts.get(row.id) ?? 0,
        guildLimit: row.guildLimit,
        verified: row.verifiedAt !== null,
        verificationStatus: row.verificationStatus,
        suspension: suspensionOf(row),
        token: tokens.get(row.id) ?? null,
        createdAt: row.createdAt.toISOString(),
        verifyKey: verifyKeys.get(row.id) ?? '',
        interactionsEndpointUrl: row.interactionsEndpointUrl,
      },
    ];
  });
}

export async function serializeApplication(row: ApplicationRow): Promise<Application> {
  const [application] = await serializeApplications([row]);
  if (!application) throw new ApiError(ErrorCode.UNKNOWN_APPLICATION, 404);
  return application;
}

/** An owner's live applications, oldest first (10 at most in the beta). */
export async function applicationsOf(ownerId: bigint): Promise<Application[]> {
  const rows = await db
    .select()
    .from(schema.applications)
    .where(and(eq(schema.applications.ownerId, ownerId), isNull(schema.applications.deletedAt)))
    .orderBy(asc(schema.applications.id))
    .limit(MAX_APPLICATIONS_PER_DEVELOPER);
  return serializeApplications(rows);
}

/** What a bot's profile shows of its application: public, to anyone. 404 if it isn't a bot. */
export async function publicApplicationOf(botId: bigint) {
  const row = await requireApplication(botId);
  return {
    id: row.id.toString(),
    compatId: toCompatId(row.id).toString(),
    name: row.name,
    description: row.description,
    iconUrl: iconUrlOf(row),
    verified: row.verifiedAt !== null,
  };
}

// --- Creating ---

/**
 * The bot's username, from the application's name: `[a-z0-9._-]`, 2 to 32 characters, the
 * first of a few candidates that's free (the name, then with a number). The developer can change
 * it afterwards, with the same rules as a person's.
 */
async function freeUsername(name: string): Promise<string> {
  const base =
    normalizeUsername(name)
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .replace(/\s+/g, '_')
      .replace(/[^a-z0-9._-]/g, '')
      .slice(0, 26) || 'bot';
  const stem = base.length < 2 ? `${base}_bot` : base;
  const candidates = [stem];
  for (let i = 0; i < 8; i++) {
    candidates.push(`${stem.slice(0, 26)}_${String(1000 + Math.floor(Math.random() * 9000))}`);
  }
  const taken = await db
    .select({ username: schema.users.username })
    .from(schema.users)
    .where(inArray(schema.users.username, candidates))
    .limit(candidates.length);
  const used = new Set(taken.map((row) => row.username.toLowerCase()));
  const free = candidates.find((candidate) => !used.has(candidate));
  if (free === undefined) throw new ApiError(ErrorCode.USERNAME_TAKEN, 409);
  return free;
}

/**
 * Creates an application with its bot user and its token, in one transaction. The developer's
 * row is locked: two creations at once can't go past the cap of 10. The first one needs the
 * current developer terms, accepted before or in this same request.
 */
export async function createApplication(
  ownerId: bigint,
  input: { readonly name: string; readonly acceptTermsVersion?: string | undefined },
): Promise<{ row: ApplicationRow; token: string }> {
  const username = await freeUsername(input.name);
  const id = generate();
  const token = generateBotToken(toCompatId(id));

  const row = await db
    .transaction(async (tx) => {
      const [developer] = await tx
        .select()
        .from(schema.botDevelopers)
        .where(eq(schema.botDevelopers.userId, ownerId))
        .for('update');
      if (!developer) throw new ApiError(ErrorCode.NOT_A_BOT_DEVELOPER, 403);

      if (input.acceptTermsVersion !== undefined) {
        await acceptDeveloperTerms(ownerId, input.acceptTermsVersion, tx);
      } else if (developerTermsRequired && developer.termsVersion !== DEVELOPER_TERMS_VERSION) {
        throw new ApiError(ErrorCode.DEVELOPER_TERMS_REQUIRED, 403, {
          termsVersion: DEVELOPER_TERMS_VERSION,
        });
      }

      if ((await liveApplicationCount(ownerId, tx)) >= MAX_APPLICATIONS_PER_DEVELOPER) {
        throw new ApiError(ErrorCode.APPLICATION_LIMIT_REACHED, 403, {
          max: MAX_APPLICATIONS_PER_DEVELOPER,
        });
      }

      await tx.insert(schema.users).values({
        id,
        username,
        displayName: input.name,
        email: `${id.toString()}@bots.invalid`,
        bot: true,
      });
      const [created] = await tx
        .insert(schema.applications)
        .values({ id, ownerId, name: input.name, guildLimit: DEFAULT_BOT_GUILD_LIMIT })
        .returning();
      await tx
        .insert(schema.applicationTokens)
        .values({ applicationId: id, tokenHash: hashBotToken(token) });
      if (!created) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
      return created;
    })
    .catch((error: unknown) => {
      throw translateUniqueViolation(error);
    });

  return { row, token };
}

// --- Editing ---

/** The bot user changed (name, username, icon): its tabs and everyone who shares with it. */
async function announceBot(botId: bigint): Promise<void> {
  const [bot] = await db.select().from(schema.users).where(eq(schema.users.id, botId)).limit(1);
  if (bot) await announceProfile(bot);
}

export async function updateApplication(
  row: ApplicationRow,
  input: UpdateApplicationInput & { readonly username?: string | undefined },
): Promise<ApplicationRow> {
  const flags =
    input.intents === undefined ? row.flags : flagsWithIntents(row.flags, input.intents);
  if (input.intents !== undefined) await assertIntentsFree(row, input.intents);
  const touchesBot =
    input.name !== undefined || input.username !== undefined || input.icon === null;

  const updated = await db
    .transaction(async (tx) => {
      const [next] = await tx
        .update(schema.applications)
        .set({
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(input.icon === null ? { iconKey: null } : {}),
          flags,
        })
        .where(eq(schema.applications.id, row.id))
        .returning();
      if (touchesBot) {
        await tx
          .update(schema.users)
          .set({
            ...(input.name === undefined ? {} : { displayName: input.name }),
            ...(input.username === undefined ? {} : { username: input.username }),
            ...(input.icon === null ? { avatarUrl: null } : {}),
            updatedAt: new Date(),
          })
          .where(eq(schema.users.id, row.id));
      }
      return next ?? row;
    })
    .catch((error: unknown) => {
      throw translateUniqueViolation(error);
    });

  if (input.icon === null && row.iconKey !== null) {
    // If deleting fails nothing happens: the object is no longer referenced.
    await deleteObject(row.iconKey).catch(() => undefined);
  }
  if (touchesBot) await announceBot(row.id);
  // The intents changed: `/api/v10` keeps them with the token in Valkey (`bot-token:{hash}`), so
  // that copy goes; each API's memory forgets it within a minute (bot-rest/auth.ts). The token
  // keeps working: it isn't a revocation, and the bot gateway reads them at `IDENTIFY`.
  if (flags !== row.flags) await forgetCachedIntents(row.id);
  return updated;
}

/**
 * Past `PRIVILEGED_INTENTS_FREE_GUILDS` servers (Klang 0.0.30, as in Discord), a privileged
 * intent the staff hasn't reviewed can't be turned on: 403 `APPLICATION_INTENT_REVIEW_REQUIRED`
 * with the intents, and the owner asks for the review from the Verification tab. The servers are
 * only counted when the change turns one on without review (the portal isn't a hot path).
 */
async function assertIntentsFree(
  row: ApplicationRow,
  intents: Parameters<typeof unreviewedIntentsTurnedOn>[1],
): Promise<void> {
  const unreviewed = unreviewedIntentsTurnedOn(row.flags, intents);
  if (unreviewed.length === 0) return;
  const counts = await guildCounts([row.id]);
  if ((counts.get(row.id) ?? 0) <= PRIVILEGED_INTENTS_FREE_GUILDS) return;
  throw new ApiError(ErrorCode.APPLICATION_INTENT_REVIEW_REQUIRED, 403, {
    intents: unreviewed,
    max: PRIVILEGED_INTENTS_FREE_GUILDS,
  });
}

/** The new icon (already checked and in its place): also the bot's avatar. */
export async function setApplicationIcon(
  row: ApplicationRow,
  key: string,
): Promise<ApplicationRow> {
  const updated = await db.transaction(async (tx) => {
    const [next] = await tx
      .update(schema.applications)
      .set({ iconKey: key })
      .where(eq(schema.applications.id, row.id))
      .returning();
    await tx
      .update(schema.users)
      .set({ avatarUrl: publicUrlFor(key), updatedAt: new Date() })
      .where(eq(schema.users.id, row.id));
    return next ?? row;
  });
  if (row.iconKey !== null && row.iconKey !== key) {
    await deleteObject(row.iconKey).catch(() => undefined);
  }
  await announceBot(row.id);
  return updated;
}

// --- The token ---

/**
 * A new token: the hash changes in a transaction (one live token per application), the old one
 * stops working at once. Returns the new token, which is shown once.
 */
export async function resetApplicationToken(row: ApplicationRow): Promise<string> {
  const old = await tokenHashesOf([row.id]);
  const token = generateBotToken(toCompatId(row.id));
  await db.transaction(async (tx) => {
    await tx
      .insert(schema.applicationTokens)
      .values({ applicationId: row.id, tokenHash: hashBotToken(token) })
      .onConflictDoUpdate({
        target: schema.applicationTokens.applicationId,
        set: { tokenHash: hashBotToken(token), createdAt: new Date(), lastUsedAt: null },
      });
  });
  await announceRevoked(row.id, [...old.values()]);
  return token;
}

/**
 * Revokes the live tokens with these hashes, without new ones: a leak GitHub's secret scanning
 * reported (docs/12, 12.5; `secret-scanning.ts`). The token row goes, as when the application is
 * deleted (the portal then says the bot has no token and offers "Reset token"), and then the
 * same as resetting: the epoch, the cache and `bot:token-revoked`, so `/api/v10` stops taking it
 * and the bot gateway closes with `4004` at once. Suspended applications too: their token would
 * work again when lifted. Only what this call deleted comes back: of two reports of the same
 * token at once, one revokes it (and tells the owner). By `application_tokens_token_hash_key`.
 */
export async function revokeTokensByHash(
  hashes: readonly Buffer[],
): Promise<{ readonly application: ApplicationRow; readonly hash: Buffer }[]> {
  if (hashes.length === 0) return [];
  const deleted = await db
    .delete(schema.applicationTokens)
    .where(inArray(schema.applicationTokens.tokenHash, [...hashes]))
    .returning({
      applicationId: schema.applicationTokens.applicationId,
      tokenHash: schema.applicationTokens.tokenHash,
    });
  if (deleted.length === 0) return [];
  for (const row of deleted) await announceRevoked(row.applicationId, [row.tokenHash]);
  const rows = await db
    .select()
    .from(schema.applications)
    .where(
      inArray(
        schema.applications.id,
        deleted.map((row) => row.applicationId),
      ),
    )
    .limit(deleted.length);
  const byId = new Map(rows.map((row) => [row.id, row]));
  return deleted.flatMap((row) => {
    const application = byId.get(row.applicationId);
    return application === undefined ? [] : [{ application, hash: row.tokenHash }];
  });
}

// --- Installing and removing ---

/** That the guild is a live server (not a DM, a group, or suspended by the staff), or 404. */
export async function requireLiveServer(guildId: bigint, executor: Transaction | typeof db = db) {
  const [guild] = await executor
    .select({ id: schema.guilds.id, type: schema.guilds.type })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .limit(1);
  if (guild?.type !== 'server') throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  if ((await valkey.sismember(SUSPENDED_GUILDS, guildId.toString())) === 1) {
    throw new ApiError(ErrorCode.UNKNOWN_GUILD, 404);
  }
}

/** The application behind an install link's `client_id` (either id): live, else 404 `5080`. */
export async function applicationForLink(clientId: string): Promise<ApplicationRow> {
  const id = fromAnyId(BigInt(clientId));
  if (id === null) throw new ApiError(ErrorCode.UNKNOWN_APPLICATION, 404);
  const [row] = await refreshOwnerBlocks([await requireApplication(id)]);
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_APPLICATION, 404);
  return row;
}

function assertInstallable(row: ApplicationRow): void {
  if (row.suspendedAt !== null) throw new ApiError(ErrorCode.APPLICATION_SUSPENDED, 403);
}

/**
 * The servers where someone has `MANAGE_GUILD`, with what they can grant there, for the install
 * screen. Three queries for all their servers (100 at most): the memberships, their roles and
 * `@everyone`, and the bots already in them. Permissions are computed here, with the same
 * function as everywhere (`computePermissions`), timeouts included.
 */
async function installableGuilds(userId: bigint, applicationId: bigint): Promise<AuthorizeGuild[]> {
  const memberships = await db
    .select({
      id: schema.guilds.id,
      name: schema.guilds.name,
      iconUrl: schema.guilds.iconUrl,
      ownerId: schema.guilds.ownerId,
      timedOutUntil: schema.guildMembers.communicationDisabledUntil,
    })
    .from(schema.guildMembers)
    .innerJoin(schema.guilds, eq(schema.guilds.id, schema.guildMembers.guildId))
    .where(and(eq(schema.guildMembers.userId, userId), eq(schema.guilds.type, 'server')))
    .orderBy(asc(schema.guilds.id))
    .limit(MAX_SERVERS_PER_USER);
  if (memberships.length === 0) return [];
  const ids = memberships.map((row) => row.id);

  const ownRoles = db
    .select({ roleId: schema.memberRoles.roleId })
    .from(schema.memberRoles)
    .where(and(eq(schema.memberRoles.userId, userId), inArray(schema.memberRoles.guildId, ids)));
  const [roles, installed, suspended] = await Promise.all([
    db
      .select({
        id: schema.roles.id,
        guildId: schema.roles.guildId,
        permissions: schema.roles.permissions,
        position: schema.roles.position,
        isEveryone: schema.roles.isEveryone,
      })
      .from(schema.roles)
      .where(
        and(
          inArray(schema.roles.guildId, ids),
          or(eq(schema.roles.isEveryone, true), inArray(schema.roles.id, ownRoles)),
        ),
      )
      .limit(ids.length * (MAX_ROLES_PER_GUILD + 1)),
    db
      .select({
        guildId: schema.applicationInstallations.guildId,
        total: count(),
        mine: sql<boolean>`bool_or(${schema.applicationInstallations.applicationId} = ${applicationId})`,
      })
      .from(schema.applicationInstallations)
      .where(inArray(schema.applicationInstallations.guildId, ids))
      .groupBy(schema.applicationInstallations.guildId)
      .limit(ids.length),
    valkey.smismember(SUSPENDED_GUILDS, ...ids.map(String)),
  ]);

  const bots = new Map(installed.map((row) => [row.guildId, row]));
  return memberships.flatMap((guild, index): AuthorizeGuild[] => {
    if (suspended[index] === 1) return [];
    const guildRoles = roles.filter((role) => role.guildId === guild.id);
    const everyone = guildRoles.find((role) => role.isEveryone);
    if (!everyone) return [];
    const toRole = (role: (typeof guildRoles)[number]) => ({
      id: role.id.toString(),
      permissions: role.permissions,
      position: role.position,
    });
    const permissions = computePermissions({
      member: {
        userId: userId.toString(),
        roles: guildRoles.filter((role) => !role.isEveryone).map(toRole),
        timedOutUntil: guild.timedOutUntil?.getTime() ?? null,
      },
      guild: {
        type: 'server',
        ownerId: guild.ownerId?.toString() ?? null,
        everyoneRole: toRole(everyone),
      },
    });
    if (!has(permissions, Permission.MANAGE_GUILD)) return [];
    const bot = bots.get(guild.id);
    return [
      {
        id: guild.id.toString(),
        name: guild.name ?? '',
        iconUrl: guild.iconUrl,
        grantablePermissions: grantableDiscordPermissions(permissions).toString(),
        alreadyInstalled: bot?.mine ?? false,
        botLimitReached: (bot?.total ?? 0) >= MAX_BOTS_PER_GUILD,
      },
    ];
  });
}

/** Everything the install screen needs, in one trip. */
export async function authorizeInfo(
  userId: bigint,
  query: {
    readonly client_id: string;
    readonly scope: readonly string[];
    readonly permissions: string;
    readonly guild_id?: string | undefined;
    readonly disable_guild_select: boolean;
  },
): Promise<AuthorizeInfo> {
  const row = await applicationForLink(query.client_id);
  assertInstallable(row);

  const [bots, guilds, counts] = await Promise.all([
    botUsers([row.id, row.ownerId]),
    installableGuilds(userId, row.id),
    guildCounts([row.id]),
  ]);
  const bot = bots.get(row.id);
  if (!bot) throw new ApiError(ErrorCode.UNKNOWN_APPLICATION, 404);
  const owner = bots.get(row.ownerId);
  // The cap (D.10): unverified, 100 servers; verified, its own `guild_limit`.
  const cap = botGuildCapRefusal({
    guildCount: counts.get(row.id) ?? 0,
    guildLimit: row.guildLimit,
    verified: row.verifiedAt !== null,
  });

  const wanted = query.guild_id === undefined ? null : fromAnyId(BigInt(query.guild_id));
  const guildId =
    wanted !== null && guilds.some((guild) => guild.id === wanted.toString())
      ? wanted.toString()
      : null;

  return {
    application: {
      id: row.id.toString(),
      compatId: toCompatId(row.id).toString(),
      name: row.name,
      description: row.description,
      iconUrl: iconUrlOf(row),
      bot: toPublicUser(bot),
      owner: livePublicUser(owner),
      verified: row.verifiedAt !== null,
      guildLimitReached: cap !== null,
      verificationRequired: cap?.reason === 'verification',
    },
    scopes: [...query.scope],
    permissions: query.permissions,
    guilds,
    guildId,
    disableGuildSelect: guildId !== null && query.disable_guild_select,
  };
}

async function guildBotsWhere(where: ReturnType<typeof and>, limit: number): Promise<GuildBot[]> {
  const rows = await db
    .select({
      installation: schema.applicationInstallations,
      application: schema.applications,
      permissions: schema.roles.permissions,
    })
    .from(schema.applicationInstallations)
    .innerJoin(
      schema.applications,
      eq(schema.applications.id, schema.applicationInstallations.applicationId),
    )
    .leftJoin(schema.roles, eq(schema.roles.id, schema.applicationInstallations.managedRoleId))
    .where(where)
    .orderBy(asc(schema.applicationInstallations.createdAt))
    .limit(limit);
  const people = await botUsers(
    rows.flatMap((row) => [
      row.application.id,
      ...(row.installation.installerId === null ? [] : [row.installation.installerId]),
    ]),
  );
  return rows.flatMap((row): GuildBot[] => {
    const bot = people.get(row.application.id);
    if (!bot) return [];
    const installer =
      row.installation.installerId === null ? undefined : people.get(row.installation.installerId);
    return [
      {
        applicationId: row.application.id.toString(),
        name: row.application.name,
        description: row.application.description,
        bot: toPublicUser(bot),
        installer: livePublicUser(installer),
        installedAt: row.installation.createdAt.toISOString(),
        roleId: row.installation.managedRoleId?.toString() ?? null,
        permissions: (row.permissions ?? 0n).toString(),
        suspended: row.application.suspendedAt !== null,
      },
    ];
  });
}

/** A server's bots, for Settings › Integrations (25 at most). */
export function guildBots(guildId: bigint): Promise<GuildBot[]> {
  return guildBotsWhere(eq(schema.applicationInstallations.guildId, guildId), MAX_BOTS_PER_GUILD);
}

/** The guild's row, locked: installs and role positions in a server go one at a time. */
async function lockGuild(tx: Transaction, guildId: bigint): Promise<void> {
  await tx
    .select({ id: schema.guilds.id })
    .from(schema.guilds)
    .where(eq(schema.guilds.id, guildId))
    .for('update');
}

/**
 * Installs a bot in a server (or, if it's already there, sets its role's permissions to the
 * approved ones). The caller has checked the beta, `MANAGE_GUILD` and that nothing escalates
 * (`assertNoEscalation` with `klang`). All in one transaction, with the server's row locked:
 * the caps (25 bots per server, the bot's `guild_limit`), the managed role at the bottom
 * (`position = 1`, like any new role), the member, its role and the installation.
 */
export async function installBot(input: {
  readonly row: ApplicationRow;
  readonly guildId: bigint;
  readonly installerId: bigint;
  readonly discordPermissions: bigint;
}): Promise<{ readonly created: boolean }> {
  const { row, guildId } = input;
  assertInstallable(row);
  const klang = fromDiscordPermissions(input.discordPermissions);
  const compat = untranslatedDiscordPermissions(input.discordPermissions);

  /** The privileged intents this install turned off (past the free servers). */
  let lost: PrivilegedIntentName[] = [];
  const created = await db.transaction(async (tx) => {
    await lockGuild(tx, guildId);
    await requireLiveServer(guildId, tx);

    const [existing] = await tx
      .select()
      .from(schema.applicationInstallations)
      .where(
        and(
          eq(schema.applicationInstallations.applicationId, row.id),
          eq(schema.applicationInstallations.guildId, guildId),
        ),
      )
      .limit(1);
    if (existing) {
      if (existing.managedRoleId !== null) {
        await tx
          .update(schema.roles)
          .set({ permissions: klang, compatPermissions: compat })
          .where(eq(schema.roles.id, existing.managedRoleId));
      }
      return false;
    }

    const [inGuild] = await tx
      .select({ total: count() })
      .from(schema.applicationInstallations)
      .where(eq(schema.applicationInstallations.guildId, guildId));
    if ((inGuild?.total ?? 0) >= MAX_BOTS_PER_GUILD) {
      throw new ApiError(ErrorCode.GUILD_BOT_LIMIT_REACHED, 403, { max: MAX_BOTS_PER_GUILD });
    }
    // The bot's cap (D.10), from the row as it is now: a verification approved after the
    // caller read it counts. The count goes by the primary key (`application_id` first). Two
    // installs at once in two servers can both see 99 (the lock is the server's), as with
    // `guild_limit` (docs/09, note 10 of the 0.0.25 review): one over at most.
    const [[ofBot], [current]] = await Promise.all([
      tx
        .select({ total: count() })
        .from(schema.applicationInstallations)
        .where(eq(schema.applicationInstallations.applicationId, row.id)),
      tx
        .select({
          guildLimit: schema.applications.guildLimit,
          verifiedAt: schema.applications.verifiedAt,
          flags: schema.applications.flags,
        })
        .from(schema.applications)
        .where(eq(schema.applications.id, row.id))
        .limit(1),
    ]);
    const cap = botGuildCapRefusal({
      guildCount: ofBot?.total ?? 0,
      guildLimit: current?.guildLimit ?? row.guildLimit,
      verified: (current?.verifiedAt ?? row.verifiedAt) !== null,
    });
    if (cap?.reason === 'verification') {
      throw new ApiError(ErrorCode.BOT_VERIFICATION_REQUIRED, 403, { max: cap.max });
    }
    if (cap !== null) throw new ApiError(ErrorCode.BOT_GUILD_LIMIT_REACHED, 403, { max: cap.max });
    // A bot banned from the server doesn't come back by being installed: it's unbanned first.
    const [banned] = await tx
      .select({ userId: schema.bans.userId })
      .from(schema.bans)
      .where(and(eq(schema.bans.guildId, guildId), eq(schema.bans.userId, row.id)))
      .limit(1);
    if (banned) throw new ApiError(ErrorCode.MISSING_ACCESS, 403, { banned: true });

    const [roles] = await tx
      .select({ total: count() })
      .from(schema.roles)
      .where(eq(schema.roles.guildId, guildId));
    if ((roles?.total ?? 0) >= MAX_ROLES_PER_GUILD) {
      throw new ApiError(ErrorCode.PLAN_LIMIT_REACHED, 400, {
        roles: `A server can’t have more than ${String(MAX_ROLES_PER_GUILD)} roles.`,
      });
    }
    await tx
      .update(schema.roles)
      .set({ position: sql`${schema.roles.position} + 1` })
      .where(and(eq(schema.roles.guildId, guildId), eq(schema.roles.isEveryone, false)));
    const roleId = generate();
    await tx.insert(schema.roles).values({
      id: roleId,
      guildId,
      name: row.name,
      permissions: klang,
      compatPermissions: compat,
      position: 1,
      applicationId: row.id,
    });
    await tx.insert(schema.guildMembers).values({ guildId, userId: row.id }).onConflictDoNothing();
    await tx
      .insert(schema.memberRoles)
      .values({ guildId, userId: row.id, roleId })
      .onConflictDoNothing();
    await tx.insert(schema.applicationInstallations).values({
      applicationId: row.id,
      guildId,
      installerId: input.installerId,
      managedRoleId: roleId,
    });
    // Past the free servers (Klang 0.0.30, as in Discord), only the reviewed privileged intents
    // stay: the `_LIMITED` bits go, in the same transaction and over what the row holds then.
    // The flags came with the cap's read, so a bot with none to lose costs nothing more.
    const flags = current?.flags ?? row.flags;
    const pastFree = (ofBot?.total ?? 0) + 1 > PRIVILEGED_INTENTS_FREE_GUILDS;
    if (pastFree && flagsAboveFreeGuilds(flags) !== flags) {
      await tx
        .update(schema.applications)
        .set({ flags: sql`${schema.applications.flags} & ${~LIMITED_INTENT_FLAGS}::int` })
        .where(eq(schema.applications.id, row.id));
      lost = intentsLostAboveFreeGuilds(flags);
    }
    return true;
  });

  await audit({
    guildId,
    actorId: input.installerId,
    action: created ? 'bot_add' : 'role_update',
    targetId: row.id,
    // Stored keys (`audit_log.changes`): see the notes.
    changes: { permissions: { before: null, after: klang.toString() } },
  });
  // The new role and the new member: everyone's view is rebuilt (the role list), then the
  // member arrives; the bot's own channel gets the server (the bot gateway listens there).
  await invalidatePermissions(guildId);
  if (created) {
    const member = await memberOf(guildId, row.id);
    if (member) await publishToGuild(guildId, GatewayEvent.GUILD_MEMBER_ADD, member);
    const view = await serverFor(db, guildId, row.id);
    if (view) await publishToUser(row.id, GatewayEvent.GUILD_CREATE, view);
    await invalidateOnlineCount(guildId);
    // Its commands are usable there now (0.0.26).
    await announceGuildCommandsChanged(guildId);
  }
  if (lost.length > 0) {
    // `/api/v10` reads the flags again; the bot gateway reads them at the next `IDENTIFY` or
    // `RESUME` (4014 if the bot still asks for them); the owner hears it in the bell.
    await forgetCachedIntents(row.id);
    await tellIntentsOff(row, lost);
  }
  return { created };
}

/** One bot of a server, as Integrations shows it. */
export async function guildBot(guildId: bigint, applicationId: bigint): Promise<GuildBot> {
  const [bot] = await guildBotsWhere(
    and(
      eq(schema.applicationInstallations.guildId, guildId),
      eq(schema.applicationInstallations.applicationId, applicationId),
    ),
    1,
  );
  if (!bot) throw new ApiError(ErrorCode.UNKNOWN_APPLICATION, 404);
  return bot;
}

/**
 * Takes a bot out of a server: the installation, the member, its roles there and its managed
 * role, in one transaction; then `bot_remove` (if `actorId` isn't `undefined`), the rebuilt view
 * and `GUILD_MEMBER_REMOVE`. Returns whether it was installed. It's the path of every way out:
 * Integrations › Remove, deleting the application, leaving from `/api/v10`, and a kick or a ban
 * (which have removed the member already).
 */
export async function uninstallBot(
  guildId: bigint,
  applicationId: bigint,
  options: { readonly actorId?: bigint | null | undefined } = {},
): Promise<boolean> {
  const removed = await db.transaction(async (tx) => {
    const [installation] = await tx
      .delete(schema.applicationInstallations)
      .where(
        and(
          eq(schema.applicationInstallations.applicationId, applicationId),
          eq(schema.applicationInstallations.guildId, guildId),
        ),
      )
      .returning();
    if (!installation) return false;
    await tx
      .delete(schema.guildMembers)
      .where(
        and(
          eq(schema.guildMembers.guildId, guildId),
          eq(schema.guildMembers.userId, applicationId),
        ),
      );
    await tx
      .delete(schema.memberRoles)
      .where(
        and(eq(schema.memberRoles.guildId, guildId), eq(schema.memberRoles.userId, applicationId)),
      );
    // Its managed role, by the installation's id or, if that was lost, by the column.
    await tx
      .delete(schema.roles)
      .where(
        and(
          eq(schema.roles.guildId, guildId),
          installation.managedRoleId === null
            ? eq(schema.roles.applicationId, applicationId)
            : or(
                eq(schema.roles.id, installation.managedRoleId),
                eq(schema.roles.applicationId, applicationId),
              ),
        ),
      );
    return true;
  });
  if (!removed) return false;

  if (options.actorId !== undefined) {
    await audit({
      guildId,
      actorId: options.actorId,
      action: 'bot_remove',
      targetId: applicationId,
    });
  }
  await invalidatePermissions(guildId);
  await publishToGuild(guildId, GatewayEvent.GUILD_MEMBER_REMOVE, {
    guildId: guildId.toString(),
    userId: applicationId.toString(),
  });
  await publishToUser(applicationId, GatewayEvent.GUILD_DELETE, { id: guildId.toString() });
  await invalidateOnlineCount(guildId);
  // Its commands leave that server's lists (0.0.26).
  await announceGuildCommandsChanged(guildId);
  return true;
}

/**
 * After a member was kicked or banned (the usual routes): if it was a bot, its installation and
 * managed role go too, as when removing it from Integrations. Returns whether it was a bot's.
 * One delete by the primary key: nothing for a person.
 */
export async function afterMemberRemoved(guildId: bigint, userId: bigint): Promise<boolean> {
  const [installation] = await db
    .select({ applicationId: schema.applicationInstallations.applicationId })
    .from(schema.applicationInstallations)
    .where(
      and(
        eq(schema.applicationInstallations.applicationId, userId),
        eq(schema.applicationInstallations.guildId, guildId),
      ),
    )
    .limit(1);
  if (!installation) return false;
  // The kick or ban already wrote its own audit row.
  return uninstallBot(guildId, userId);
}

/** Whether a role is a bot's managed role whose bot is still in (it can't be deleted then). */
export async function managedRoleInUse(roleId: bigint): Promise<boolean> {
  const [row] = await db
    .select({ applicationId: schema.applicationInstallations.applicationId })
    .from(schema.applicationInstallations)
    .where(eq(schema.applicationInstallations.managedRoleId, roleId))
    .limit(1);
  return row !== undefined;
}

// --- Deleting ---

/**
 * Deletes an application: the bot leaves every server (with its roles), the token goes, the
 * application stays as a soft delete and its bot user becomes a "Deleted user", like a purged
 * account (its messages stay, as anyone's). `actorId`: who, for each server's audit log (the
 * owner; `null` from the account purge).
 */
export async function deleteApplication(
  row: ApplicationRow,
  actorId: bigint | null,
): Promise<void> {
  const hashes = await tokenHashesOf([row.id]);
  const installations = await db
    .select({ guildId: schema.applicationInstallations.guildId })
    .from(schema.applicationInstallations)
    .where(eq(schema.applicationInstallations.applicationId, row.id))
    .limit(row.guildLimit + MAX_BOTS_PER_GUILD);

  const filler = generate().toString(36);
  let deletedCommands: { id: bigint }[] = [];
  await db.transaction(async (tx) => {
    await tx
      .update(schema.applications)
      // The description goes (U15): the name stays, for the staff panel and the logs.
      .set({ deletedAt: new Date(), description: '' })
      .where(eq(schema.applications.id, row.id));
    await tx
      .delete(schema.applicationTokens)
      .where(eq(schema.applicationTokens.applicationId, row.id));
    await tx
      .update(schema.users)
      .set({
        username: `deleted-${filler}`,
        displayName: 'Deleted user',
        avatarUrl: null,
        bannerUrl: null,
        bio: null,
        status: 'invisible',
        deletedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(schema.users.id, row.id));
    // Its commands and their permissions (0.0.26): the foreign keys only cascade on a hard delete.
    await tx
      .delete(schema.applicationCommandPermissions)
      .where(eq(schema.applicationCommandPermissions.applicationId, row.id));
    deletedCommands = await tx
      .delete(schema.applicationCommands)
      .where(eq(schema.applicationCommands.applicationId, row.id))
      .returning({ id: schema.applicationCommands.id });
  });
  await announceRevoked(row.id, [...hashes.values()]);
  // Before it leaves its servers: the global change is told to the servers it's still in.
  if (deletedCommands.length > 0) await publishCommandsChanged({ applicationId: row.id });

  for (const { guildId } of installations) {
    await uninstallBot(guildId, row.id, { actorId });
  }
  if (row.iconKey !== null) await deleteObject(row.iconKey).catch(() => undefined);
}

/** Every live application of an account (the purge, docs/02 GDPR) and its place in the beta. */
export async function deleteApplicationsOf(ownerId: bigint): Promise<void> {
  const rows = await db
    .select()
    .from(schema.applications)
    .where(and(eq(schema.applications.ownerId, ownerId), isNull(schema.applications.deletedAt)))
    .limit(100);
  for (const row of rows) await deleteApplication(row, null);
  await db.delete(schema.botDevelopers).where(eq(schema.botDevelopers.userId, ownerId));
  // Their requests to join the beta (U15): what they wrote, and how it ended.
  await db.delete(schema.botBetaRequests).where(eq(schema.botBetaRequests.userId, ownerId));
}

// --- Suspending (the staff, and leaving the beta) ---

async function suspendRows(rows: readonly ApplicationRow[], reason: string): Promise<void> {
  if (rows.length === 0) return;
  const ids = rows.map((row) => row.id);
  const hashes = await tokenHashesOf(ids);
  await db
    .update(schema.applications)
    .set({ suspendedAt: new Date(), suspensionReason: reason })
    .where(inArray(schema.applications.id, ids));
  for (const id of ids) {
    const hash = hashes.get(id);
    await announceRevoked(id, hash === undefined ? [] : [hash]);
  }
}

/** The staff's suspension in force of an application (its decision), if any. */
export async function liveApplicationSuspension(applicationId: bigint): Promise<bigint | null> {
  const [row] = await db
    .select({ id: schema.platformSanctions.id })
    .from(schema.platformSanctions)
    .where(
      and(
        eq(schema.platformSanctions.userId, applicationId),
        eq(schema.platformSanctions.type, 'application_suspension'),
        isNull(schema.platformSanctions.revokedAt),
      ),
    )
    .orderBy(desc(schema.platformSanctions.id))
    .limit(1);
  return row?.id ?? null;
}

/**
 * The staff suspends an application (U9): a decision like any other (docs/18), about the bot,
 * whose notice goes to the owner (the bell and `DECISION_NOTICE`, never an email: docs/18). The
 * application is suspended in the decision's transaction, with the catalog's code; then the
 * token stops at once (its cache and `bot:token-revoked`). The bot stays in its servers, silent.
 * Already suspended by the staff, 409 `4091`; suspended for leaving the beta or because its
 * owner's account is stopped (`owner_blocked`, U20), the staff's decision takes over (coming
 * back to the beta, or the owner's account working again, no longer lifts it).
 */
export async function suspendApplication(
  row: ApplicationRow,
  input: Omit<DecisionInput, 'type' | 'target' | 'facts'>,
): Promise<DecisionRow> {
  if (
    row.suspendedAt !== null &&
    row.suspensionReason !== BETA_REMOVED_REASON &&
    row.suspensionReason !== OWNER_BLOCKED_REASON
  ) {
    throw new ApiError(ErrorCode.APPLICATION_SUSPENDED, 409);
  }
  const now = new Date();
  const { row: decision } = await decide(
    {
      ...input,
      type: 'application_suspension',
      target: { kind: 'application', applicationId: row.id },
      facts: { kind: 'application', application: row.name, at: now.toISOString() },
    },
    {
      apply: async (tx) => {
        await tx
          .update(schema.applications)
          .set({ suspendedAt: now, suspensionReason: input.reasonCode })
          .where(eq(schema.applications.id, row.id));
      },
    },
  );
  const hash = (await tokenHashesOf([row.id])).get(row.id);
  await announceRevoked(row.id, hash === undefined ? [] : [hash]);
  return decision;
}

/**
 * Reactivating an application: its decision is lifted (`revokeDecision`, which tells the owner
 * and lets the application work again). One suspended before its decisions existed is just
 * lifted. 400 if it isn't suspended, or if it only is for its owner leaving the beta (adding
 * them back is what reactivates it). Answers the decision lifted, if there was one.
 */
export async function unsuspendApplication(
  row: ApplicationRow,
  staffId: bigint,
  staffRole: StaffRole,
): Promise<bigint | null> {
  const decisionId = await liveApplicationSuspension(row.id);
  if (decisionId !== null) {
    await revokeDecision(decisionId, staffId, staffRole);
    return decisionId;
  }
  if (row.suspendedAt === null) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, { applicationId: 'It isn’t suspended.' });
  }
  if (row.suspensionReason === BETA_REMOVED_REASON) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      applicationId: 'Its owner left the beta: adding them back reactivates it.',
    });
  }
  if (row.suspensionReason === OWNER_BLOCKED_REASON) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      applicationId: 'Its owner’s account is stopped: lifting that reactivates it.',
    });
  }
  await db
    .update(schema.applications)
    .set({ suspendedAt: null, suspensionReason: null })
    .where(eq(schema.applications.id, row.id));
  await announceApplicationCommandsChanged(row.id);
  return null;
}

// --- The staff panel: the beta's list ---

const DEVELOPER_PAGE = 50;

async function toAdminDevelopers(
  rows: readonly (typeof schema.botDevelopers.$inferSelect)[],
): Promise<AdminBotDeveloper[]> {
  const ids = rows.map((row) => row.userId);
  const [people, counts] = await Promise.all([
    adminUsers([...ids, ...rows.map((row) => row.grantedBy)]),
    ids.length === 0
      ? Promise.resolve([])
      : db
          .select({ ownerId: schema.applications.ownerId, total: count() })
          .from(schema.applications)
          .where(
            and(inArray(schema.applications.ownerId, ids), isNull(schema.applications.deletedAt)),
          )
          .groupBy(schema.applications.ownerId)
          .limit(ids.length),
  ]);
  const byOwner = new Map(counts.map((row) => [row.ownerId, row.total]));
  return rows.flatMap((row): AdminBotDeveloper[] => {
    const user = people.get(row.userId.toString());
    if (!user) return [];
    return [
      {
        user,
        note: row.note,
        grantedBy: row.grantedBy === null ? null : (people.get(row.grantedBy.toString()) ?? null),
        termsVersion: row.termsVersion,
        termsAcceptedAt: row.termsAcceptedAt?.toISOString() ?? null,
        applicationCount: byOwner.get(row.userId) ?? 0,
        createdAt: row.createdAt.toISOString(),
      },
    ];
  });
}

/** The beta's list, by user id descending, 50 a page (`before`: the last id of the page). */
export async function listBotDevelopers(before: bigint | undefined) {
  const rows = await db
    .select()
    .from(schema.botDevelopers)
    .where(before === undefined ? undefined : lt(schema.botDevelopers.userId, before))
    .orderBy(desc(schema.botDevelopers.userId))
    .limit(DEVELOPER_PAGE);
  const items = await toAdminDevelopers(rows);
  return {
    items,
    next: rows.length === DEVELOPER_PAGE ? (rows.at(-1)?.userId.toString() ?? null) : null,
  };
}

/** The account with that username (the panel's form adds by it), or 404. */
export async function userIdByUsername(username: string): Promise<bigint> {
  const [user] = await db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.username, normalizeUsername(username)))
    .limit(1);
  if (!user) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
  return user.id;
}

/**
 * Adds an account to the beta (or changes its note): a registered person (not a guest, not a
 * bot, not deleted). Coming back lifts the suspensions their leaving left, and only those.
 *
 * Their pending request to join (U15), if any, is closed as approved by `staffId`: approving a
 * request is this, and adding them by hand answers it too. `approvedRequestId` says which it
 * closed (`null`: none was waiting, or someone else's call closed it first), so only one
 * approval tells the person.
 */
export async function addBotDeveloper(
  userId: bigint,
  note: string,
  staffId: bigint,
): Promise<{ developer: AdminBotDeveloper; approvedRequestId: bigint | null }> {
  const [user] = await db
    .select({
      isAnonymous: schema.users.isAnonymous,
      bot: schema.users.bot,
      deletedAt: schema.users.deletedAt,
    })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  if (user?.deletedAt !== null) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
  if (user.isAnonymous || user.bot) {
    throw new ApiError(ErrorCode.INVALID_BODY, 400, {
      userId: 'Only a registered person can be on the beta’s list.',
    });
  }
  const [row] = await db
    .insert(schema.botDevelopers)
    .values({ userId, note, grantedBy: staffId })
    .onConflictDoUpdate({ target: schema.botDevelopers.userId, set: { note } })
    .returning();
  // Back on the list, but with their own account stopped (a ban, a suspension, the deletion
  // requested: U20), their bots stay stopped until that ends, as `owner_blocked`.
  const ownerStopped = await ownerKeepsBotsStopped(db, userId);
  const reactivated = await db
    .update(schema.applications)
    .set(
      ownerStopped
        ? { suspensionReason: OWNER_BLOCKED_REASON }
        : { suspendedAt: null, suspensionReason: null },
    )
    .where(
      and(
        eq(schema.applications.ownerId, userId),
        eq(schema.applications.suspensionReason, BETA_REMOVED_REASON),
      ),
    )
    .returning({ id: schema.applications.id });
  // Their commands come back to the lists (0.0.26).
  if (!ownerStopped) {
    for (const { id } of reactivated) await announceApplicationCommandsChanged(id);
  }
  if (!row) throw new ApiError(ErrorCode.INTERNAL_ERROR, 500);
  // The partial unique index (`bot_beta_requests_open_key`) finds it.
  const [approved] = await db
    .update(schema.botBetaRequests)
    .set({ status: 'approved', decidedBy: staffId, decidedAt: new Date() })
    .where(
      and(eq(schema.botBetaRequests.userId, userId), eq(schema.botBetaRequests.status, 'pending')),
    )
    .returning({ id: schema.botBetaRequests.id });
  const [developer] = await toAdminDevelopers([row]);
  if (!developer) throw new ApiError(ErrorCode.UNKNOWN_USER, 404);
  return { developer, approvedRequestId: approved?.id ?? null };
}

/** Takes an account out of the beta: their live, unsuspended applications are suspended. */
export async function removeBotDeveloper(userId: bigint): Promise<boolean> {
  const deleted = await db
    .delete(schema.botDevelopers)
    .where(eq(schema.botDevelopers.userId, userId))
    .returning({ userId: schema.botDevelopers.userId });
  if (deleted.length === 0) return false;
  const live = await db
    .select()
    .from(schema.applications)
    .where(
      and(
        eq(schema.applications.ownerId, userId),
        isNull(schema.applications.deletedAt),
        isNull(schema.applications.suspendedAt),
      ),
    )
    .limit(MAX_APPLICATIONS_PER_DEVELOPER * 10);
  await suspendRows(live, BETA_REMOVED_REASON);
  return true;
}

// --- The staff panel: applications ---

/** An application (deleted ones too) as the staff sees it, by either id. 404 if none. */
export async function adminApplication(anyId: bigint): Promise<AdminApplication> {
  const id = fromAnyId(anyId);
  if (id === null) throw new ApiError(ErrorCode.UNKNOWN_APPLICATION, 404);
  const [row] = await db
    .select()
    .from(schema.applications)
    .where(eq(schema.applications.id, id))
    .limit(1);
  if (!row) throw new ApiError(ErrorCode.UNKNOWN_APPLICATION, 404);
  const [application] = await adminApplications([row]);
  if (!application) throw new ApiError(ErrorCode.UNKNOWN_APPLICATION, 404);
  return application;
}

async function adminApplications(given: readonly ApplicationRow[]): Promise<AdminApplication[]> {
  const rows = await refreshOwnerBlocks(given);
  const ids = rows.map((row) => row.id);
  if (ids.length === 0) return [];
  const [installations, tokens] = await Promise.all([
    db
      .select({
        applicationId: schema.applicationInstallations.applicationId,
        guildId: schema.applicationInstallations.guildId,
        installerId: schema.applicationInstallations.installerId,
        createdAt: schema.applicationInstallations.createdAt,
        name: schema.guilds.name,
      })
      .from(schema.applicationInstallations)
      .innerJoin(schema.guilds, eq(schema.guilds.id, schema.applicationInstallations.guildId))
      .where(inArray(schema.applicationInstallations.applicationId, ids))
      .orderBy(asc(schema.applicationInstallations.createdAt))
      .limit(ids.length * DEFAULT_BOT_GUILD_LIMIT),
    tokenInfos(ids),
  ]);
  const owners = [...new Set(rows.map((row) => row.ownerId))];
  const rejected = rows.filter((row) => row.verificationStatus === 'rejected').map((row) => row.id);
  const [decisions, developers, counts, rejections] = await Promise.all([
    // The staff's suspensions in force (by `platform_sanctions_user_id_idx`): one per application.
    db
      .select({ id: schema.platformSanctions.id, userId: schema.platformSanctions.userId })
      .from(schema.platformSanctions)
      .where(
        and(
          inArray(schema.platformSanctions.userId, ids),
          eq(schema.platformSanctions.type, 'application_suspension'),
          isNull(schema.platformSanctions.revokedAt),
        ),
      )
      .limit(ids.length * 2),
    db
      .select({ userId: schema.botDevelopers.userId })
      .from(schema.botDevelopers)
      .where(inArray(schema.botDevelopers.userId, owners))
      .limit(owners.length),
    guildCounts(ids),
    latestRejections(rejected),
  ]);
  const decisionOf = new Map(decisions.map((d) => [d.userId, d.id.toString()]));
  const inBeta = new Set(developers.map((d) => d.userId));
  const people = await adminUsers([
    ...ids,
    ...rows.map((row) => row.ownerId),
    ...installations.map((row) => row.installerId),
    ...[...rejections.values()].map((rejection) => rejection.staffId),
  ]);
  return rows.flatMap((row): AdminApplication[] => {
    const bot = people.get(row.id.toString());
    if (!bot) return [];
    return [
      {
        id: row.id.toString(),
        compatId: toCompatId(row.id).toString(),
        name: row.name,
        description: row.description,
        iconUrl: iconUrlOf(row),
        bot,
        owner: people.get(row.ownerId.toString()) ?? null,
        flags: row.flags,
        intents: intentsOfFlags(row.flags),
        guildLimit: row.guildLimit,
        guildCount: counts.get(row.id) ?? 0,
        verified: row.verifiedAt !== null,
        verification: adminVerificationOf(row, rejections.get(row.id), people),
        suspension:
          row.suspendedAt === null
            ? null
            : {
                at: row.suspendedAt.toISOString(),
                reason: row.suspensionReason,
                decisionId: decisionOf.get(row.id) ?? null,
              },
        ownerInBeta: inBeta.has(row.ownerId),
        token: tokens.get(row.id) ?? null,
        createdAt: row.createdAt.toISOString(),
        deletedAt: row.deletedAt?.toISOString() ?? null,
        guilds: installations
          .filter((installation) => installation.applicationId === row.id)
          .map((installation) => ({
            id: installation.guildId.toString(),
            name: installation.name ?? '',
            installer:
              installation.installerId === null
                ? null
                : (people.get(installation.installerId.toString()) ?? null),
            installedAt: installation.createdAt.toISOString(),
          })),
      },
    ];
  });
}

/** An application's verification, as the panel shows it (D.10). */
function adminVerificationOf(
  row: ApplicationRow,
  rejection: StoredRejection | undefined,
  people: Map<string, AdminApplication['bot']>,
): AdminApplication['verification'] {
  return {
    status: row.verificationStatus,
    requestedAt: row.verificationRequestedAt?.toISOString() ?? null,
    request: row.verificationRequest,
    verifiedAt: row.verifiedAt?.toISOString() ?? null,
    rejection:
      row.verificationStatus !== 'rejected' || rejection === undefined
        ? null
        : {
            reason: rejection.reason,
            note: rejection.note,
            at: rejection.at.toISOString(),
            by: people.get(rejection.staffId.toString()) ?? null,
          },
  };
}

/**
 * What an account's page says about bots (U9): whether it's on the beta's list, and how many
 * applications it owns, deleted ones too (by `applications_owner_id_idx`).
 */
export async function botStandingOf(
  userId: bigint,
): Promise<{ botDeveloper: boolean; applicationCount: number }> {
  const [[developer], [owned]] = await Promise.all([
    db
      .select({ userId: schema.botDevelopers.userId })
      .from(schema.botDevelopers)
      .where(eq(schema.botDevelopers.userId, userId))
      .limit(1),
    db
      .select({ total: count() })
      .from(schema.applications)
      .where(eq(schema.applications.ownerId, userId)),
  ]);
  return { botDeveloper: developer !== undefined, applicationCount: owned?.total ?? 0 };
}

/** An account's applications, deleted ones too (newest first, 50 at most). */
export async function adminApplicationsOf(ownerId: bigint): Promise<AdminApplication[]> {
  const rows = await db
    .select()
    .from(schema.applications)
    .where(eq(schema.applications.ownerId, ownerId))
    .orderBy(desc(schema.applications.id))
    .limit(50);
  return adminApplications(rows);
}

/** The application row by either id, deleted or not (the staff's suspend and reactivate). */
export async function applicationRowForStaff(anyId: bigint): Promise<ApplicationRow> {
  const id = fromAnyId(anyId);
  if (id === null) throw new ApiError(ErrorCode.UNKNOWN_APPLICATION, 404);
  return requireApplication(id);
}

// --- GDPR: the export ---

/** What the export carries of someone's applications and their place in the beta. */
export async function applicationsForExport(userId: bigint) {
  const [developer, rows] = await Promise.all([
    developerOf(userId),
    db
      .select()
      .from(schema.applications)
      .where(eq(schema.applications.ownerId, userId))
      .orderBy(asc(schema.applications.id))
      .limit(100),
  ]);
  const counts = await guildCounts(rows.map((row) => row.id));
  return {
    developer:
      developer === null
        ? null
        : {
            termsVersion: developer.termsVersion,
            termsAcceptedAt: developer.termsAcceptedAt,
            since: developer.createdAt,
          },
    applications: rows.map((row) => ({
      id: row.id.toString(),
      compatId: toCompatId(row.id).toString(),
      name: row.name,
      description: row.description,
      intents: intentsOfFlags(row.flags),
      servers: counts.get(row.id) ?? 0,
      createdAt: row.createdAt,
      suspendedAt: row.suspendedAt,
      deletedAt: row.deletedAt,
      // The verification (Klang 0.0.28, D.10): what they asked and how it stands.
      verification: {
        status: row.verificationStatus,
        requestedAt: row.verificationRequestedAt,
        request: row.verificationRequest,
        verifiedAt: row.verifiedAt,
      },
    })),
  };
}

/** Whether a user is a bot (one primary-key read). */
/**
 * The application of a bot's user, deleted ones too (its name as it is now), or `null` if that
 * user isn't a bot. Removing a bot's content is a decision about it (U20): its owner is told.
 */
export async function applicationOfBot(
  userId: bigint,
): Promise<{ readonly id: bigint; readonly name: string } | null> {
  const [row] = await db
    .select({ id: schema.applications.id, name: schema.applications.name })
    .from(schema.applications)
    .innerJoin(schema.users, eq(schema.users.id, schema.applications.id))
    .where(and(eq(schema.applications.id, userId), eq(schema.users.bot, true)))
    .limit(1);
  return row ?? null;
}

export async function isBotUser(userId: bigint): Promise<boolean> {
  const [row] = await db
    .select({ bot: schema.users.bot })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  return row?.bot === true;
}

export type { ApplicationRow };
