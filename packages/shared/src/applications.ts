/**
 * Applications and bots (Klang 0.0.25; docs/02, "Bots y aplicaciones"; docs/12, sections 3,
 * 12.5 and 13; docs/09, bots and the public API): **the contract** of the internal API the web and
 * the staff panel use.
 *
 * - The developer portal (`/api/v1/applications…`): list, create (with the developer terms),
 *   read, edit (name, description, the bot's username, the privileged intents, removing the
 *   icon), delete (typing its name), the icon's signed upload and resetting the token, which is
 *   shown **once**.
 * - Installing a bot (`/api/v1/oauth2/authorize`): what the screen shows and the install itself.
 *   The link speaks Discord's parameters and **Discord's permission bits** (`permissions=`), so
 *   the links of always work; the server translates them (`fromDiscordPermissions`) and never
 *   grants what the installer doesn't have.
 * - A server's bots (Settings › Integrations › Bots): the list and removing one.
 * - The closed beta (`bot_developers`): whether the account is in, and accepting the developer
 *   terms (their version and when are stored).
 * - The staff panel's minimum: the beta's list, an account's applications, suspending and
 *   reactivating one.
 *
 * Ids are **internal** snowflakes, as everywhere in `/api/v1`. The application's id is also its
 * bot's user id. `compatId` is the one the developer copies and the install link carries
 * (`client_id`): the internal one plus `COMPAT_ID_OFFSET` (snowflake.ts). Where an id comes from
 * a link (`client_id`), both are accepted (`fromAnyId`, server side).
 */
import { z } from 'zod';

import { twoFactorConfirmationSchema } from './account.js';
import {
  applicationVerificationStatusSchema,
  verificationRequestSchema,
  VERIFICATION_REJECTION_REASONS,
  type VerificationRequest,
} from './app-verification.js';
import {
  DISCORD_PERMISSION_MAP,
  DiscordPermission,
  type DiscordPermissionName,
} from './discord.js';
import { ALL_PERMISSIONS, Permission, has } from './permissions.js';
import { contentDecisionSchema } from './platform-decisions.js';
import { toCompatId } from './snowflake.js';
import { publicUserSchema, snowflakeSchema } from './user.js';
import { usernameSchema } from './username.js';
import { webhookNameProblem } from './webhooks.js';

// --- Caps (docs/01 and docs/06: the same in every plan) ---

/** Live applications per person in the beta (`APPLICATION_LIMIT_REACHED`, 6130). */
export const MAX_APPLICATIONS_PER_DEVELOPER = 10;
/** Bots per server (`GUILD_BOT_LIMIT_REACHED`, 6131). */
export const MAX_BOTS_PER_GUILD = 25;
/** Servers per unverified bot (`applications.guild_limit`; `BOT_GUILD_LIMIT_REACHED`, 6132). */
export const DEFAULT_BOT_GUILD_LIMIT = 100;
/**
 * Up to this many servers the privileged intents are free (their `_LIMITED` bit). From the next
 * one on, only the reviewed ones stay: the install that takes a bot past it clears the
 * `_LIMITED` bits (Klang 0.0.30, `flagsAboveFreeGuilds`), and the portal can't turn one on
 * without the staff's review (`APPLICATION_INTENT_REVIEW_REQUIRED`, 4114).
 */
export const PRIVILEGED_INTENTS_FREE_GUILDS = 100;

export const APPLICATION_NAME_MIN_LENGTH = 2;
export const APPLICATION_NAME_MAX_LENGTH = 32;
export const APPLICATION_DESCRIPTION_MAX_LENGTH = 400;
/** The staff's note on someone in the beta. */
export const BOT_DEVELOPER_NOTE_MAX_LENGTH = 500;

/**
 * The version of the developer terms (docs/legal/terminos-desarrolladores.md, `/legal/developers`)
 * an account has to have accepted to create applications: the date of the text. A major change
 * raises it, and the next application asks to accept them again (`bot_developers.terms_version`).
 */
export const DEVELOPER_TERMS_VERSION = '2026-11-14';

/**
 * `applications.suspension_reason` when the owner left the beta (not one of the catalog's codes):
 * coming back lifts only these. The staff's suspensions carry the catalog's code.
 */
export const BETA_REMOVED_REASON = 'beta_removed';

/**
 * `applications.suspension_reason` while the owner's own account is stopped (docs/02, the
 * owner's decisions and their bots; U20): a ban, a suspension in force, or the deletion of the
 * account requested. Lifting that lifts only these, and the bot works again (or stays
 * `beta_removed` if its owner left the beta meanwhile). Not one of the catalog's codes either.
 */
export const OWNER_BLOCKED_REASON = 'owner_blocked';

// --- The application's flags: the privileged intents ---

/**
 * Discord's application flag bits for the privileged intents (checked against
 * `discord-api-types`, `ApplicationFlags`). Klang turns on the `_LIMITED` ones (free below 100
 * servers); the plain ones come with the staff's review, after 0.0.25. discord.js reads them
 * from `READY`. `GATEWAY_PRESENCE*` isn't offered yet ("Later").
 */
export const ApplicationFlag = {
  GATEWAY_PRESENCE: 1 << 12,
  GATEWAY_PRESENCE_LIMITED: 1 << 13,
  GATEWAY_GUILD_MEMBERS: 1 << 14,
  GATEWAY_GUILD_MEMBERS_LIMITED: 1 << 15,
  GATEWAY_MESSAGE_CONTENT: 1 << 18,
  GATEWAY_MESSAGE_CONTENT_LIMITED: 1 << 19,
} as const;

/** The privileged intents a developer turns on in the portal. Presences: not yet. */
export interface PrivilegedIntents {
  /** `GUILD_MEMBERS` (bit 1): the member events and the full member list. */
  readonly guildMembers: boolean;
  /** `MESSAGE_CONTENT` (bit 15): without it, messages arrive with their content empty. */
  readonly messageContent: boolean;
}

const GUILD_MEMBERS_FLAGS =
  ApplicationFlag.GATEWAY_GUILD_MEMBERS | ApplicationFlag.GATEWAY_GUILD_MEMBERS_LIMITED;
const MESSAGE_CONTENT_FLAGS =
  ApplicationFlag.GATEWAY_MESSAGE_CONTENT | ApplicationFlag.GATEWAY_MESSAGE_CONTENT_LIMITED;

/** Which privileged intents an application's `flags` turn on (the reviewed or the limited bit). */
export function intentsOfFlags(flags: number): PrivilegedIntents {
  return {
    guildMembers: (flags & GUILD_MEMBERS_FLAGS) !== 0,
    messageContent: (flags & MESSAGE_CONTENT_FLAGS) !== 0,
  };
}

/** The privileged intents by name, in the order the portal and the panel show them. */
export const PRIVILEGED_INTENT_NAMES = ['guildMembers', 'messageContent'] as const;
export type PrivilegedIntentName = (typeof PRIVILEGED_INTENT_NAMES)[number];

/** Each intent's two bits: the free one (`_LIMITED`) and the reviewed one. */
const INTENT_BITS: Readonly<
  Record<PrivilegedIntentName, { readonly limited: number; readonly reviewed: number }>
> = {
  guildMembers: {
    limited: ApplicationFlag.GATEWAY_GUILD_MEMBERS_LIMITED,
    reviewed: ApplicationFlag.GATEWAY_GUILD_MEMBERS,
  },
  messageContent: {
    limited: ApplicationFlag.GATEWAY_MESSAGE_CONTENT_LIMITED,
    reviewed: ApplicationFlag.GATEWAY_MESSAGE_CONTENT,
  },
};

/** Every `_LIMITED` bit: what an application loses past `PRIVILEGED_INTENTS_FREE_GUILDS`. */
export const LIMITED_INTENT_FLAGS: number =
  ApplicationFlag.GATEWAY_PRESENCE_LIMITED |
  ApplicationFlag.GATEWAY_GUILD_MEMBERS_LIMITED |
  ApplicationFlag.GATEWAY_MESSAGE_CONTENT_LIMITED;

/** Which privileged intents the staff reviewed (their plain bit): these stay on past 100. */
export function reviewedIntentsOfFlags(flags: number): PrivilegedIntents {
  return {
    guildMembers: (flags & ApplicationFlag.GATEWAY_GUILD_MEMBERS) !== 0,
    messageContent: (flags & ApplicationFlag.GATEWAY_MESSAGE_CONTENT) !== 0,
  };
}

/**
 * The flags of an application in more than `PRIVILEGED_INTENTS_FREE_GUILDS` servers (Klang
 * 0.0.30, as in Discord): only the reviewed intents stay, every `_LIMITED` bit goes. They don't
 * come back by themselves if it drops to 100 again: there the owner can turn them on in the
 * portal, free, as before.
 */
export function flagsAboveFreeGuilds(flags: number): number {
  return flags & ~LIMITED_INTENT_FLAGS;
}

/** The intents an application loses past the free servers: on only by their `_LIMITED` bit. */
export function intentsLostAboveFreeGuilds(flags: number): PrivilegedIntentName[] {
  return PRIVILEGED_INTENT_NAMES.filter((name) => {
    const bits = INTENT_BITS[name];
    return (flags & bits.limited) !== 0 && (flags & bits.reviewed) === 0;
  });
}

/**
 * The intents a portal change would turn on without the staff's review: off now and not
 * reviewed. Past the free servers they're refused (`APPLICATION_INTENT_REVIEW_REQUIRED`).
 */
export function unreviewedIntentsTurnedOn(
  flags: number,
  intents: {
    readonly guildMembers?: boolean | undefined;
    readonly messageContent?: boolean | undefined;
  },
): PrivilegedIntentName[] {
  const on = intentsOfFlags(flags);
  return PRIVILEGED_INTENT_NAMES.filter(
    (name) => intents[name] === true && !on[name] && (flags & INTENT_BITS[name].reviewed) === 0,
  );
}

/**
 * The flags after turning intents on or off in the portal. Turning one on sets its `_LIMITED`
 * bit, unless it's reviewed (then it's already on); turning it off clears both (the reviewed
 * one too: past 100 servers, it takes a new review to turn it on again). What isn't mentioned
 * stays.
 */
export function flagsWithIntents(
  flags: number,
  intents: {
    readonly guildMembers?: boolean | undefined;
    readonly messageContent?: boolean | undefined;
  },
): number {
  let next = flags;
  for (const name of PRIVILEGED_INTENT_NAMES) {
    const { limited, reviewed } = INTENT_BITS[name];
    if (intents[name] === true && (next & reviewed) === 0) next |= limited;
    if (intents[name] === false) next &= ~(limited | reviewed);
  }
  return next;
}

/**
 * What the staff's approval changes in the flags (D.10), as two masks so the API applies them
 * in one `UPDATE` (`(flags & ~clear) | set`) over whatever the row holds then: each privileged
 * intent the request explains gets its reviewed bit instead of the `_LIMITED` one.
 */
export function verificationFlagMasks(request: VerificationRequest): {
  readonly clear: number;
  readonly set: number;
} {
  let clear = 0;
  let set = 0;
  for (const name of PRIVILEGED_INTENT_NAMES) {
    if (request.intents[name] === undefined) continue;
    clear |= INTENT_BITS[name].limited;
    set |= INTENT_BITS[name].reviewed;
  }
  return { clear, set };
}

/**
 * The flags after the staff verifies the application (D.10): each privileged intent the request
 * explains gets its reviewed bit (`GATEWAY_GUILD_MEMBERS`, `GATEWAY_MESSAGE_CONTENT`) instead of
 * the `_LIMITED` one, so it stays on above 100 servers; asking for it was asking to keep it, so
 * it's on afterwards. The ones it doesn't explain stay as they were.
 */
export function flagsAfterVerification(flags: number, request: VerificationRequest): number {
  const { clear, set } = verificationFlagMasks(request);
  return (flags & ~clear) | set;
}

// --- The name and the description ---

export type ApplicationNameProblem =
  'empty' | 'too_short' | 'too_long' | 'reserved' | 'impersonation';

/**
 * Why an application's name isn't valid, or `null` if it is: 2 to 32 characters once trimmed,
 * and the webhook name rules (`webhookNameProblem`): never `everyone` or `here`, and never
 * "klang" in any casing or with look-alike letters. A bot can't pass for the team.
 */
export function applicationNameProblem(raw: string): ApplicationNameProblem | null {
  const name = raw.trim();
  if (name.length === 0) return 'empty';
  if (name.length < APPLICATION_NAME_MIN_LENGTH) return 'too_short';
  if (name.length > APPLICATION_NAME_MAX_LENGTH) return 'too_long';
  const problem = webhookNameProblem(name);
  return problem === 'empty' || problem === 'too_long' ? null : problem;
}

export const applicationNameSchema = z
  .string()
  .trim()
  .min(APPLICATION_NAME_MIN_LENGTH)
  .max(APPLICATION_NAME_MAX_LENGTH)
  .refine((name) => applicationNameProblem(name) === null, {
    message: 'That name can’t be used for an application.',
  });

export const applicationDescriptionSchema = z
  .string()
  .trim()
  .max(APPLICATION_DESCRIPTION_MAX_LENGTH);

// --- Ids and Discord's permission bits, as a link carries them ---

/**
 * An id that comes from a link (`client_id`, `guild_id`): digits, the internal id or the
 * compatible one. The server reads it with `fromAnyId`; one that can't be ours is a 404.
 */
export const anyIdSchema = z.string().regex(/^\d{1,20}$/, { message: 'Invalid ID.' });

/** The largest bitfield a link can carry: 64 bits. */
const MAX_DISCORD_BITS = (1n << 64n) - 1n;

/**
 * Discord's permission bits in decimal (`permissions=` of the link, and what the install
 * screen sends back): what the bot asks for, which the installer can untick.
 */
export const discordPermissionsSchema = z
  .string()
  .regex(/^\d{1,20}$/, { message: 'Invalid permissions.' })
  .refine((bits) => /^\d{1,20}$/.test(bits) && BigInt(bits) <= MAX_DISCORD_BITS, {
    message: 'Invalid permissions.',
  });

const DISCORD_NAMES = Object.keys(DiscordPermission) as DiscordPermissionName[];

/** Every Discord bit Klang knows, together. */
export const ALL_DISCORD_PERMISSIONS: bigint = DISCORD_NAMES.reduce(
  (all, name) => all | DiscordPermission[name],
  0n,
);

/**
 * The Discord bits someone with these Klang permissions can give a bot when installing it (docs/04,
 * "Instalar no escala"): a bit whose Klang permissions they all have; one without a Klang
 * equivalent grants nothing, so it's always grantable. `ADMINISTRATOR` (and the owner, whose
 * permissions are all of them) can give any. The install screen shows the rest unticked and
 * disabled; the API rejects them with `4001`.
 */
export function grantableDiscordPermissions(klangPermissions: bigint): bigint {
  const all = has(klangPermissions, Permission.ADMINISTRATOR) ? ALL_PERMISSIONS : klangPermissions;
  let grantable = 0n;
  for (const name of DISCORD_NAMES) {
    const targets = DISCORD_PERMISSION_MAP[name];
    if (targets.every((target) => has(all, Permission[target]))) {
      grantable |= DiscordPermission[name];
    }
  }
  return grantable;
}

/**
 * The Discord bits without a Klang equivalent, as they came: they go to the managed role's
 * `compat_permissions` and **grant nothing** (docs/04, "Bots: traducir los permisos"); a bot
 * that reads its role back sees the same number it asked for.
 */
export function untranslatedDiscordPermissions(discord: bigint): bigint {
  let leftover = 0n;
  for (const name of DISCORD_NAMES) {
    if ((discord & DiscordPermission[name]) === 0n) continue;
    if (DISCORD_PERMISSION_MAP[name].length === 0) leftover |= DiscordPermission[name];
  }
  return leftover;
}

// --- The application, as its owner sees it ---

export const privilegedIntentsSchema = z.object({
  guildMembers: z.boolean(),
  messageContent: z.boolean(),
});

/** When the token was created and last used. Never the token itself: it's shown only once. */
export const applicationTokenInfoSchema = z.object({
  createdAt: z.string(),
  /** Written at most once an hour; `null`: never used. */
  lastUsedAt: z.string().nullable(),
});
export type ApplicationTokenInfo = z.infer<typeof applicationTokenInfoSchema>;

export const applicationSchema = z.object({
  /** Internal: what `/api/v1` takes. Also the bot's user id. */
  id: snowflakeSchema,
  /** The compatible id: the "Application ID" the portal copies and `client_id` in the link. */
  compatId: z.string(),
  name: z.string(),
  description: z.string(),
  /** Its icon, also the bot's avatar; `null`: the default one. */
  iconUrl: z.string().nullable(),
  /** Its bot: the username, the avatar and `bot: true`. */
  bot: publicUserSchema,
  /** Discord's application flags (`ApplicationFlag`): the privileged intents turned on. */
  flags: z.number().int(),
  intents: privilegedIntentsSchema,
  /** How many servers it's in, and how many it can be in (100 unverified). */
  guildCount: z.number().int(),
  guildLimit: z.number().int(),
  verified: z.boolean(),
  /**
   * The staff's verification (Klang 0.0.28, D.10): `none`, `pending`, `verified` or `rejected`.
   * Its details, in `GET …/verification`. Optional to read: an API before 0.0.28 doesn't send it.
   */
  verificationStatus: applicationVerificationStatusSchema.optional(),
  /**
   * Suspended by the staff: the token doesn't work and the bot stays in its servers, silent.
   * `reason` is a code of the staff's catalog (`ReasonCode`), shown to the owner.
   */
  suspension: z.object({ at: z.string(), reason: z.string().nullable() }).nullable(),
  /** `null` only in an application whose token row was lost: resetting it makes one. */
  token: applicationTokenInfoSchema.nullable(),
  createdAt: z.string(),
  /**
   * The public key (0.0.26, docs/12, 6.2): Ed25519, 64 hex characters, the "Public key" the
   * portal shows. A bot with an interactions URL checks every request with it. Made the first
   * time it's needed (an application of 0.0.25 has none until then).
   */
  verifyKey: z.string(),
  /** Where interactions go by HTTP (0.0.26); `null`: through the bot gateway. */
  interactionsEndpointUrl: z.string().nullable(),
});
export type Application = z.infer<typeof applicationSchema>;

// --- The interactions URL (0.0.26, docs/12, 6.2 and 12.4) ---

/** The longest interactions URL: plenty for a Worker, a Lambda function URL or an API path. */
export const INTERACTIONS_ENDPOINT_URL_MAX_LENGTH = 512;

/**
 * `PUT /api/v1/applications/:applicationId/interactions-endpoint`: the URL, or `null` (or `''`)
 * to go back to the bot gateway. Saved only if it passes the check (`INTERACTIONS_URL_INVALID`,
 * 2120, with `details.check` saying which part failed: `InteractionsUrlCheck`).
 */
export const setInteractionsEndpointSchema = z.strictObject({
  url: z
    .string()
    .trim()
    .max(INTERACTIONS_ENDPOINT_URL_MAX_LENGTH)
    .nullable()
    .transform((url) => (url === null || url === '' ? null : url)),
});
export type SetInteractionsEndpointInput = z.input<typeof setInteractionsEndpointSchema>;

/**
 * Which part of the URL's check failed (`details.check` of `INTERACTIONS_URL_INVALID`), in order:
 * - `invalid_url`: not a URL Klang sends to (https only, no user or password, the usual port);
 * - `closed_address`: its name points to an address that isn't on the Internet (private,
 *   loopback, link-local, cloud metadata…);
 * - `unreachable`: the name didn't resolve, or the connection failed;
 * - `timeout`: it didn't answer in time;
 * - `ping`: a correctly signed `PING` didn't get `200` with `{"type":1}` (`details.status` is
 *   what it answered);
 * - `bad_signature`: a `PING` with a bad signature didn't get `401` (`details.status`).
 */
export const INTERACTIONS_URL_CHECKS = [
  'invalid_url',
  'closed_address',
  'unreachable',
  'timeout',
  'ping',
  'bad_signature',
] as const;
export type InteractionsUrlCheck = (typeof INTERACTIONS_URL_CHECKS)[number];

/** `GET /api/v1/applications`: yours, not deleted, oldest first (10 at most in the beta). */
export const applicationListSchema = z.array(applicationSchema);

/**
 * `POST /api/v1/applications`. Only the name; the bot's username comes from it (and can be
 * changed afterwards). The first application asks to accept the developer terms: either before
 * (`PUT /api/v1/users/@me/developer/terms`) or here, with the current version
 * (`DEVELOPER_TERMS_VERSION`), in the same request. Without them, `4092`.
 */
export const createApplicationSchema = z.object({
  name: applicationNameSchema,
  acceptTermsVersion: z.string().max(32).optional(),
});
export type CreateApplicationInput = z.input<typeof createApplicationSchema>;

/**
 * The answer of creating it (201) and of resetting the token: the token **once**. It's never
 * shown again: the portal says so next to "Copy".
 */
export const createdApplicationSchema = z.object({
  application: applicationSchema,
  token: z.string(),
});
export type CreatedApplication = z.infer<typeof createdApplicationSchema>;

/**
 * `PATCH /api/v1/applications/:applicationId`, closed (unknown keys are a 400): the name, the
 * description, the bot's username (the same rules as a person's, reserved names too: N5), the
 * privileged intents (presences: not offered) and `icon: null` to remove the icon. Setting an
 * icon goes through the upload.
 */
export const updateApplicationSchema = z
  .strictObject({
    name: applicationNameSchema.optional(),
    description: applicationDescriptionSchema.optional(),
    username: usernameSchema.optional(),
    intents: z
      .strictObject({
        guildMembers: z.boolean().optional(),
        messageContent: z.boolean().optional(),
      })
      .optional(),
    icon: z.null().optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'Nothing to change.',
  });
export type UpdateApplicationInput = z.input<typeof updateApplicationSchema>;

/**
 * `DELETE /api/v1/applications/:applicationId`: typing its name to confirm (as it is, case
 * aside). The bot leaves every server with its roles and its token stops working.
 */
export const deleteApplicationSchema = z.object({ name: z.string().max(100) });
export type DeleteApplicationInput = z.infer<typeof deleteApplicationSchema>;

/**
 * `POST /api/v1/applications/:applicationId/bot/reset-token`: the password and, with 2FA on, the
 * app's code (the same check as other sensitive actions). Answers `createdApplicationSchema`:
 * the new token once; the old one stops working at once (REST and gateway).
 */
export const resetApplicationTokenSchema = twoFactorConfirmationSchema;
export type ResetApplicationTokenInput = z.input<typeof resetApplicationTokenSchema>;

/**
 * The icon: `POST …/icon` with `createAvatarUploadSchema` answers this (a signed URL with the
 * size in it); `PUT …/icon` with `confirmAvatarUploadSchema` checks the file (magic bytes,
 * dimensions, never animated) and answers the `Application`.
 */
export const imageUploadSchema = z.object({
  uploadUrl: z.string(),
  key: z.string(),
  maxBytes: z.number().int(),
});
export type ImageUploadTicket = z.infer<typeof imageUploadSchema>;

// --- Asking to join the beta (U15) ---

export const BOT_BETA_REQUEST_TEXT_MIN_LENGTH = 20;
export const BOT_BETA_REQUEST_TEXT_MAX_LENGTH = 1000;
export const BOT_BETA_REQUEST_LINK_MAX_LENGTH = 300;
export const BOT_BETA_REQUEST_REASON_MAX_LENGTH = 500;
/** After a rejection, the account asks again this many days after the decision. */
export const BOT_BETA_RETRY_DAYS = 30;

export const BOT_BETA_REQUEST_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type BotBetaRequestStatus = (typeof BOT_BETA_REQUEST_STATUSES)[number];

/**
 * The request's link: a website, a repository or a server. Only `http` and `https`, with a real
 * domain (never `javascript:` or a bare `localhost`): the staff opens it.
 */
export const botBetaRequestLinkSchema = z
  .string()
  .trim()
  .max(BOT_BETA_REQUEST_LINK_MAX_LENGTH)
  .pipe(z.url({ protocol: /^https?$/, hostname: z.regexes.domain }));

/**
 * `POST /api/v1/users/@me/developer/requests`: what you want to build (20-1000), an optional link
 * and, required, accepting that Klang writes to the account's email about it. Only a registered
 * account with a confirmed email, outside the beta and without another one waiting.
 */
export const createBotBetaRequestSchema = z.object({
  text: z
    .string()
    .trim()
    .min(BOT_BETA_REQUEST_TEXT_MIN_LENGTH)
    .max(BOT_BETA_REQUEST_TEXT_MAX_LENGTH),
  /** Empty or missing: no link. */
  link: z
    .union([z.literal(''), botBetaRequestLinkSchema])
    .nullish()
    .transform((link) => (link === '' || link == null ? null : link)),
  contactConsent: z.literal(true),
});
export type CreateBotBetaRequestInput = z.input<typeof createBotBetaRequestSchema>;

/** Your own request, as `/developers` shows it. */
export const botBetaRequestSchema = z.object({
  id: snowflakeSchema,
  status: z.enum(BOT_BETA_REQUEST_STATUSES),
  text: z.string(),
  link: z.string().nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
  /** Why it was rejected, if the staff said it. */
  reason: z.string().nullable(),
  /** Rejected: from when the account can ask again (`decidedAt` + 30 days). Otherwise `null`. */
  retryAt: z.string().nullable(),
});
export type BotBetaRequest = z.infer<typeof botBetaRequestSchema>;

// --- The beta and the developer terms ---

/**
 * `GET /api/v1/users/@me/developer`: whether this account is in the beta (only then the web
 * shows Settings › Developers), the terms to accept and what's used of the cap. Outside the
 * beta it still answers (`developer: false`), so the web knows to hide it.
 */
export const developerStatusSchema = z.object({
  developer: z.boolean(),
  /**
   * The account's latest request to join the beta (U15), or `null` if it never asked. Outside
   * the beta, the closed screen shows from it whether it's waiting, or when it can ask again.
   */
  request: botBetaRequestSchema.nullable(),
  /** The general switch (`BOTS_ENABLED`): off, nothing of bots works. */
  botsEnabled: z.boolean(),
  /** The current version of the developer terms (`DEVELOPER_TERMS_VERSION`). */
  termsVersion: z.string(),
  /** The version this account accepted, and when; `null`: not yet. */
  acceptedTermsVersion: z.string().nullable(),
  termsAcceptedAt: z.string().nullable(),
  /** Whether the current terms are accepted: creating an application needs it. */
  termsAccepted: z.boolean(),
  applicationCount: z.number().int(),
  applicationLimit: z.number().int(),
});
export type DeveloperStatus = z.infer<typeof developerStatusSchema>;

/**
 * `PUT /api/v1/users/@me/developer/terms`: accepting the current version (it has to be
 * `DEVELOPER_TERMS_VERSION`; an older screen gets a 400 and reloads them). Answers the status.
 */
export const acceptDeveloperTermsSchema = z.object({ version: z.string().min(1).max(32) });
export type AcceptDeveloperTermsInput = z.infer<typeof acceptDeveloperTermsSchema>;

// --- Installing: /oauth2/authorize ---

/**
 * The scopes the install link can carry. `bot` is required; `applications.commands` is
 * accepted and does nothing until 0.0.26. Anything else is a 400.
 */
export const INSTALL_SCOPES = ['bot', 'applications.commands'] as const;
export type InstallScope = (typeof INSTALL_SCOPES)[number];

/** `scope=bot applications.commands` (space or `+`, as the link carries it) as a list. */
export function parseScopes(raw: string): string[] {
  return raw
    .split(/[\s+]+/)
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);
}

const scopeSchema = z
  .string()
  .max(200)
  .transform(parseScopes)
  .refine(
    (scopes) =>
      scopes.includes('bot') &&
      scopes.every((scope) => (INSTALL_SCOPES as readonly string[]).includes(scope)),
    { message: 'Only the "bot" scope (and "applications.commands") can be installed.' },
  );

/**
 * `GET /api/v1/oauth2/authorize`: Discord's parameters, as the link carries them, so the web
 * passes its query through. Others Discord has (`response_type`, `redirect_uri`, `state`,
 * `integration_type`…) are ignored.
 */
export const authorizeQuerySchema = z.object({
  client_id: anyIdSchema,
  scope: scopeSchema.default(['bot']),
  permissions: discordPermissionsSchema.default('0'),
  guild_id: anyIdSchema.optional(),
  disable_guild_select: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
});
export type AuthorizeQuery = z.input<typeof authorizeQuerySchema>;

/** A server where the installer has `MANAGE_GUILD`, with what they can give the bot there. */
export const authorizeGuildSchema = z.object({
  id: snowflakeSchema,
  name: z.string(),
  iconUrl: z.string().nullable(),
  /** The Discord bits they can grant in it (`grantableDiscordPermissions`), in decimal. */
  grantablePermissions: z.string(),
  /** The bot is already there: installing again only refreshes its role's permissions. */
  alreadyInstalled: z.boolean(),
  /** It already has the 25 bots it can have. */
  botLimitReached: z.boolean(),
});
export type AuthorizeGuild = z.infer<typeof authorizeGuildSchema>;

/** The bot as the install screen shows it: name, BOT tag, description and owner. */
export const authorizeApplicationSchema = z.object({
  id: snowflakeSchema,
  compatId: z.string(),
  name: z.string(),
  description: z.string(),
  iconUrl: z.string().nullable(),
  bot: publicUserSchema,
  /** Its owner, public view; `null` if their account was deleted. */
  owner: publicUserSchema.nullable(),
  verified: z.boolean(),
  /** It's already in as many servers as it can be. */
  guildLimitReached: z.boolean(),
  /**
   * Klang 0.0.28 (D.10): what stops it is the verification (100 servers, unverified), not its
   * limit. Optional to read: an API before 0.0.28 doesn't send it.
   */
  verificationRequired: z.boolean().optional(),
});

/** What `GET /api/v1/oauth2/authorize` answers: everything the screen needs, in one trip. */
export const authorizeInfoSchema = z.object({
  application: authorizeApplicationSchema,
  scopes: z.array(z.string()),
  /** What the link asks for, in Discord bits (decimal). The installer can untick any. */
  permissions: z.string(),
  /** The servers where the installer has `MANAGE_GUILD` (only of type server). */
  guilds: z.array(authorizeGuildSchema),
  /** The link's `guild_id` (internal id), if it's one of `guilds`. */
  guildId: snowflakeSchema.nullable(),
  /** With `guild_id`, whether the link fixes the server (`disable_guild_select=true`). */
  disableGuildSelect: z.boolean(),
});
export type AuthorizeInfo = z.infer<typeof authorizeInfoSchema>;

/**
 * `POST /api/v1/oauth2/authorize`: install it. `clientId` as the link carries it (either id),
 * the chosen server, and the permissions the installer left ticked (Discord bits). Every bit has
 * to be one they can grant (`4001`). Answers the installed bot (`GuildBot`), 201; 200 if it was
 * already there (its role's permissions are updated).
 */
export const authorizeInstallSchema = z.object({
  clientId: anyIdSchema,
  guildId: snowflakeSchema,
  permissions: discordPermissionsSchema,
  scope: scopeSchema.optional(),
});
export type AuthorizeInstallInput = z.input<typeof authorizeInstallSchema>;

// --- A server's bots: Settings › Integrations › Bots ---

export const guildBotSchema = z.object({
  /** The application's id, which is also the bot's user id. */
  applicationId: snowflakeSchema,
  name: z.string(),
  description: z.string(),
  bot: publicUserSchema,
  /** Who installed it, public view; `null` if they're gone (deleted account). */
  installer: publicUserSchema.nullable(),
  installedAt: z.string(),
  /** Its managed role; `null` if someone deleted it (it shouldn't happen while it's in). */
  roleId: snowflakeSchema.nullable(),
  /** The role's Klang permissions (the bits of `Permission`), as a string. */
  permissions: z.string(),
  suspended: z.boolean(),
});
export type GuildBot = z.infer<typeof guildBotSchema>;

/** `GET /api/v1/guilds/:guildId/bots` (`MANAGE_GUILD`): oldest first, 25 at most. */
export const guildBotListSchema = z.array(guildBotSchema);

// --- A bot's profile ---

/**
 * `GET /api/v1/users/:userId/application`: what a bot's profile shows of its application, to
 * anyone signed in (its description, docs/07 point 5). 404 `5080` if the user isn't a live bot.
 */
export const publicApplicationSchema = z.object({
  id: snowflakeSchema,
  compatId: z.string(),
  name: z.string(),
  description: z.string(),
  iconUrl: z.string().nullable(),
  verified: z.boolean(),
});
export type PublicApplication = z.infer<typeof publicApplicationSchema>;

// --- The staff panel (`/api/admin/v1`) ---

/** A person as the panel names them. */
const adminPersonSchema = z.object({
  id: z.string(),
  username: z.string(),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
});

/** Someone on the beta's list (`GET /api/admin/v1/bot-developers`). */
export const adminBotDeveloperSchema = z.object({
  user: adminPersonSchema,
  note: z.string(),
  grantedBy: adminPersonSchema.nullable(),
  termsVersion: z.string().nullable(),
  termsAcceptedAt: z.string().nullable(),
  /** Live applications (not deleted). */
  applicationCount: z.number().int(),
  createdAt: z.string(),
});
export type AdminBotDeveloper = z.infer<typeof adminBotDeveloperSchema>;

/** A page of the list, newest first, by cursor (`?before=<userId of the last>`). */
export const adminBotDeveloperPageSchema = z.object({
  items: z.array(adminBotDeveloperSchema),
  next: z.string().nullable(),
});
export type AdminBotDeveloperPage = z.infer<typeof adminBotDeveloperPageSchema>;

/**
 * `POST /api/admin/v1/bot-developers`: adding an account, by id or (U9, what the panel's form
 * takes) by username, with why. One of the two.
 */
export const addBotDeveloperSchema = z
  .object({
    userId: snowflakeSchema.optional(),
    username: z
      .string()
      .trim()
      .transform((name) => name.replace(/^@/, ''))
      .pipe(z.string().min(1).max(64))
      .optional(),
    note: z.string().trim().max(BOT_DEVELOPER_NOTE_MAX_LENGTH).default(''),
  })
  .refine((body) => (body.userId === undefined) !== (body.username === undefined), {
    message: 'Say who: their id or their username.',
    path: ['userId'],
  });
export type AddBotDeveloperInput = z.input<typeof addBotDeveloperSchema>;

/** An application as the staff sees it: with its owner and where it's installed. */
export const adminApplicationSchema = z.object({
  id: z.string(),
  compatId: z.string(),
  name: z.string(),
  description: z.string(),
  iconUrl: z.string().nullable(),
  bot: adminPersonSchema,
  owner: adminPersonSchema.nullable(),
  flags: z.number().int(),
  intents: privilegedIntentsSchema,
  guildLimit: z.number().int(),
  /**
   * How many servers it's in (Klang 0.0.28): `guilds` lists 100 at most, and a verified bot can
   * be in more. Optional to read.
   */
  guildCount: z.number().int().optional(),
  verified: z.boolean(),
  /**
   * The verification (Klang 0.0.28, D.10): where it stands, what the owner sent and, once
   * decided, when and by whom; a rejection, with its reason and the note the owner read.
   */
  verification: z
    .object({
      status: applicationVerificationStatusSchema,
      requestedAt: z.string().nullable(),
      request: verificationRequestSchema.nullable(),
      verifiedAt: z.string().nullable(),
      rejection: z
        .object({
          reason: z.enum(VERIFICATION_REJECTION_REASONS),
          note: z.string().nullable(),
          at: z.string(),
          by: adminPersonSchema.nullable(),
        })
        .nullable(),
    })
    .optional(),
  /**
   * `reason`: a code of the catalog, `beta_removed` (its owner left the beta) or, from U20,
   * `owner_blocked` (its owner's account is banned, suspended or being deleted). `decisionId`
   * (U9): the staff's decision in force that suspended it, which the panel opens; `null` when
   * it was leaving the beta, or an application suspended before 0.0.25's decisions.
   */
  suspension: z
    .object({
      at: z.string(),
      reason: z.string().nullable(),
      decisionId: z.string().nullable().optional(),
    })
    .nullable(),
  token: applicationTokenInfoSchema.nullable(),
  createdAt: z.string(),
  deletedAt: z.string().nullable(),
  /** Whether its owner is on the beta's list now. */
  ownerInBeta: z.boolean().optional(),
  /** Its servers (100 at most), with who installed it and when. */
  guilds: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      installer: adminPersonSchema.nullable(),
      installedAt: z.string(),
    }),
  ),
});
export type AdminApplication = z.infer<typeof adminApplicationSchema>;

/**
 * `POST /api/admin/v1/applications/:applicationId/suspend`: a staff decision like any other
 * (docs/18, U9): a reason of the catalog that allows `application_suspension`, the note for the
 * owner, the internal note (10-1000, mandatory), whether something automatic spotted it, the
 * report it comes from and, in the restricted ones, the two confirmations. The token stops
 * working at once and the owner gets the notice.
 */
export const suspendApplicationSchema = contentDecisionSchema;
export type SuspendApplicationInput = z.input<typeof suspendApplicationSchema>;

/**
 * `POST /api/admin/v1/applications/:applicationId/unsuspend`: reactivating it lifts its
 * decision (the owner is told), with why, for the staff log.
 */
export const unsuspendApplicationSchema = z.object({ reason: z.string().trim().min(3).max(1000) });
export type UnsuspendApplicationInput = z.input<typeof unsuspendApplicationSchema>;

/** A pending request to join the beta, as the panel's queue shows it (U15). */
export const adminBotBetaRequestSchema = z.object({
  id: snowflakeSchema,
  user: adminPersonSchema,
  text: z.string(),
  link: z.string().nullable(),
  createdAt: z.string(),
});
export type AdminBotBetaRequest = z.infer<typeof adminBotBetaRequestSchema>;

/** A page of the queue, newest first, by cursor (`?before=<id of the last>`). */
export const adminBotBetaRequestPageSchema = z.object({
  items: z.array(adminBotBetaRequestSchema),
  next: z.string().nullable(),
});
export type AdminBotBetaRequestPage = z.infer<typeof adminBotBetaRequestPageSchema>;

/**
 * `POST /api/admin/v1/bot-beta-requests/:requestId/reject`: an optional reason, which the person
 * reads in their bell and on `/developers`. Approving takes no body.
 */
export const rejectBotBetaRequestSchema = z.object({
  reason: z
    .string()
    .trim()
    .max(BOT_BETA_REQUEST_REASON_MAX_LENGTH)
    .optional()
    .transform((reason) => (reason === undefined || reason === '' ? null : reason)),
});
export type RejectBotBetaRequestInput = z.input<typeof rejectBotBetaRequestSchema>;

// --- Small helpers both sides use ---

/** The compatible id of an internal one, as a string: what the portal copies. */
export function compatIdOf(id: string | bigint): string {
  return toCompatId(BigInt(id)).toString();
}

/** The install link the portal builds: `https://app.klang.gg/oauth2/authorize?client_id=…`. */
export function installLink(
  webOrigin: string,
  application: { readonly compatId: string },
  permissions: bigint,
  scopes: readonly InstallScope[] = ['bot'],
): string {
  const params = new URLSearchParams({
    client_id: application.compatId,
    scope: scopes.join(' '),
    permissions: permissions.toString(),
  });
  return `${webOrigin.replace(/\/+$/, '')}/oauth2/authorize?${params.toString()}`;
}
