/**
 * Verifying a bot (Klang 0.0.28, D.10; docs/02, "Perfil y privacidad", `applications`
 * `verification_*`; docs/12, 14.4).
 *
 * Unverified, a bot stays in `DEFAULT_BOT_GUILD_LIMIT` (100) servers, its `applications.guild_limit`
 * (applications.ts): the next one is refused with `BOT_VERIFICATION_REQUIRED`. Its owner asks from
 * the portal with what Q3 decided, and the staff reviews it from the panel (approve, or reject
 * with a catalog reason, docs/18).
 *
 * Past 100 servers (Klang 0.0.30), only the privileged intents the staff reviewed keep working
 * (applications.ts, `flagsAboveFreeGuilds`); a verified bot asks for the review of the others
 * with the intents alone (`intentReviewRequestSchema`).
 */
import { z } from 'zod';

/** `applications.verification_status`. */
export const APPLICATION_VERIFICATION_STATUSES = [
  'none',
  'pending',
  'verified',
  'rejected',
] as const;
export const applicationVerificationStatusSchema = z.enum(APPLICATION_VERIFICATION_STATUSES);
export type ApplicationVerificationStatus = z.infer<typeof applicationVerificationStatusSchema>;

export const VERIFICATION_URL_MAX_LENGTH = 256;
/** What each privileged intent is used for: a short paragraph. */
export const VERIFICATION_INTENT_REASON_MIN_LENGTH = 20;
export const VERIFICATION_INTENT_REASON_MAX_LENGTH = 1000;

/** A public `https` page with a real domain: the staff opens it. */
const verificationUrlSchema = z
  .string()
  .trim()
  .max(VERIFICATION_URL_MAX_LENGTH)
  .pipe(z.url({ protocol: /^https$/, hostname: z.regexes.domain }));

const intentReasonSchema = z
  .string()
  .trim()
  .min(VERIFICATION_INTENT_REASON_MIN_LENGTH)
  .max(VERIFICATION_INTENT_REASON_MAX_LENGTH);

/**
 * What the owner sends (Q3), stored as is in `applications.verification_request`: the URL of the
 * bot's privacy policy and of its terms, and, for each privileged intent it asks to keep above
 * 100 servers (`guildMembers`, `messageContent`, the names of `privilegedIntentsSchema`), what
 * it uses it for. No identity document.
 */
const verificationIntentsSchema = z.strictObject({
  guildMembers: intentReasonSchema.optional(),
  messageContent: intentReasonSchema.optional(),
});

export const verificationRequestSchema = z.strictObject({
  privacyPolicyUrl: verificationUrlSchema,
  termsOfServiceUrl: verificationUrlSchema,
  intents: verificationIntentsSchema,
});
export type VerificationRequest = z.infer<typeof verificationRequestSchema>;

/**
 * What the owner of a bot that's **already verified** sends to have more privileged intents
 * reviewed (Klang 0.0.30): only the intents, at least one, each with what it's for. Past 100
 * servers an intent the staff hasn't reviewed is off (docs/12, 12.5);
 * this is how it comes back. The pages stay the ones of the first request (`mergeIntentReview`).
 */
export const intentReviewRequestSchema = z.strictObject({
  intents: verificationIntentsSchema.refine(
    (intents) => intents.guildMembers !== undefined || intents.messageContent !== undefined,
    { message: 'Explain at least one privileged intent.' },
  ),
});
export type IntentReviewRequest = z.infer<typeof intentReviewRequestSchema>;

/**
 * The body of `POST /api/v1/applications/:applicationId/verification`: the whole request, or,
 * for a verified bot, only the intents to review (the API refuses that one to an unverified bot).
 */
export const verificationRequestBodySchema = z.union([
  verificationRequestSchema,
  intentReviewRequestSchema,
]);
export type VerificationRequestBody = z.infer<typeof verificationRequestBodySchema>;

/** Whether a body is a whole request (with the two pages) or only intents. */
export function isWholeVerificationRequest(
  body: VerificationRequestBody,
): body is VerificationRequest {
  return 'privacyPolicyUrl' in body;
}

/**
 * The request kept after a verified bot asks for an intent review (Klang 0.0.30): the pages of
 * the body if it brings them, the old ones otherwise; the reasons already approved, with the new
 * ones over them. The staff sees it whole and approving reviews every intent it explains.
 */
export function mergeIntentReview(
  previous: VerificationRequest,
  body: VerificationRequestBody,
): VerificationRequest {
  const pages = isWholeVerificationRequest(body) ? body : previous;
  return {
    privacyPolicyUrl: pages.privacyPolicyUrl,
    termsOfServiceUrl: pages.termsOfServiceUrl,
    intents: { ...previous.intents, ...body.intents },
  };
}

/** What the owner or the application still lacks to ask (Q3). */
export type VerificationMissing = 'email_verified' | 'two_factor' | 'description';

/**
 * What's missing before asking, in this order, or an empty list: the owner's account with a
 * confirmed email and 2FA, and an application with a description. The API refuses a request
 * with `APPLICATION_VERIFICATION_NOT_ELIGIBLE` and `details.missing` (this list).
 */
export function verificationMissing(ctx: {
  readonly ownerEmailVerified: boolean;
  readonly ownerTwoFactor: boolean;
  readonly description: string;
}): VerificationMissing[] {
  const missing: VerificationMissing[] = [];
  if (!ctx.ownerEmailVerified) missing.push('email_verified');
  if (!ctx.ownerTwoFactor) missing.push('two_factor');
  if (ctx.description.trim() === '') missing.push('description');
  return missing;
}

// --- The cap (D.10) ---

/**
 * The servers a verified bot can be in: one shard's worth (Discord closes a shard with more than
 * 2500, `4011`). The bot gateway only takes `shard: [0, 1]` until sharding comes (docs/12, D.6),
 * so a verified bot gets this many and no more. Approving raises `applications.guild_limit` to
 * it (never lowers one the staff raised by hand).
 */
export const VERIFIED_BOT_GUILD_LIMIT = 2500;

/** The unverified cap. The same number as `DEFAULT_BOT_GUILD_LIMIT` (applications.ts). */
export const UNVERIFIED_BOT_GUILD_LIMIT = 100;

/**
 * Why a bot can't go into one more server, or `null`: unverified and already in
 * `DEFAULT_BOT_GUILD_LIMIT` (100) servers, `verification` (`BOT_VERIFICATION_REQUIRED`, 6133);
 * at its own `guild_limit`, `limit` (`BOT_GUILD_LIMIT_REACHED`, 6132), verified or not. `max` is
 * the cap that stops it, for `details.max`.
 */
export function botGuildCapRefusal(ctx: {
  readonly guildCount: number;
  readonly guildLimit: number;
  readonly verified: boolean;
}): { readonly reason: 'verification' | 'limit'; readonly max: number } | null {
  if (!ctx.verified && ctx.guildCount >= UNVERIFIED_BOT_GUILD_LIMIT) {
    return { reason: 'verification', max: UNVERIFIED_BOT_GUILD_LIMIT };
  }
  if (ctx.guildCount >= ctx.guildLimit) return { reason: 'limit', max: ctx.guildLimit };
  return null;
}

// --- Deciding (the staff panel) ---

/**
 * Why the staff rejects a request (D.10, Q3). Not the catalog of docs/18: that one is for
 * decisions about breaking the rules (which, for a bot, is suspending its application). These
 * say what's missing in the request, and the owner can fix it and ask again. `rules`: the bot
 * itself is the problem (the staff suspends it apart, with a reason of that catalog).
 */
export const VERIFICATION_REJECTION_REASONS = [
  'privacy_policy',
  'terms_of_service',
  'intents_not_justified',
  'unclear_purpose',
  'rules',
] as const;
export type VerificationRejectionReason = (typeof VERIFICATION_REJECTION_REASONS)[number];

export const VERIFICATION_NOTE_MAX_LENGTH = 1000;

/**
 * `POST /api/admin/v1/applications/:applicationId/verification/reject`: a reason of the list
 * and, optionally, a note the owner reads as written.
 */
export const rejectVerificationSchema = z.strictObject({
  reason: z.enum(VERIFICATION_REJECTION_REASONS),
  note: z
    .string()
    .trim()
    .max(VERIFICATION_NOTE_MAX_LENGTH)
    .optional()
    .transform((note) => (note === undefined || note === '' ? null : note)),
});
export type RejectVerificationInput = z.input<typeof rejectVerificationSchema>;

// --- What the portal shows ---

/**
 * `GET /api/v1/applications/:applicationId/verification`: where the request stands and what's
 * missing before asking. `rejection` only when it's `rejected`: why, as the staff said it.
 *
 * A bot stays verified while `verifiedAt` is set (Klang 0.0.30): with it, `pending` and
 * `rejected` are about a review of its privileged intents only, and the bot keeps its mark and
 * its 2,500 servers either way.
 */
export const applicationVerificationSchema = z.object({
  status: applicationVerificationStatusSchema,
  requestedAt: z.string().nullable(),
  request: verificationRequestSchema.nullable(),
  verifiedAt: z.string().nullable(),
  rejection: z
    .object({
      reason: z.enum(VERIFICATION_REJECTION_REASONS),
      note: z.string().nullable(),
      at: z.string(),
    })
    .nullable(),
  /** What the owner or the application still lacks to ask (`verificationMissing`). */
  missing: z.array(z.enum(['email_verified', 'two_factor', 'description'])),
  guildCount: z.number().int(),
});
export type ApplicationVerification = z.infer<typeof applicationVerificationSchema>;

// --- What the staff panel shows ---

const adminVerificationPersonSchema = z.object({
  id: z.string(),
  username: z.string(),
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
});

/** A pending request, as the queue shows it (`applications_verification_pending_idx`). */
export const adminVerificationRequestSchema = z.object({
  application: z.object({
    id: z.string(),
    compatId: z.string(),
    name: z.string(),
    description: z.string(),
    iconUrl: z.string().nullable(),
  }),
  owner: adminVerificationPersonSchema.nullable(),
  guildCount: z.number().int(),
  requestedAt: z.string(),
  request: verificationRequestSchema,
  /**
   * Klang 0.0.30: the bot is already verified, so this is a review of its privileged intents
   * only; `flags` says which ones are already reviewed (the rest of the request is what's new).
   * Optional to read: an API before 0.0.30 doesn't send them.
   */
  verified: z.boolean().optional(),
  flags: z.number().int().optional(),
});
export type AdminVerificationRequest = z.infer<typeof adminVerificationRequestSchema>;

/** A page of the queue, oldest first, by cursor (`?after=<requestedAt of the last>`). */
export const adminVerificationRequestPageSchema = z.object({
  items: z.array(adminVerificationRequestSchema),
  next: z.string().nullable(),
});
export type AdminVerificationRequestPage = z.infer<typeof adminVerificationRequestPageSchema>;
