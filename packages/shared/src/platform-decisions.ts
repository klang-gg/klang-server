/**
 * The staff's decisions in 0.0.22 (docs/18; docs/02, staff decisions and the 0.0.22 panel):
 * the reason catalog, the decision types, the feature limits and the durations, and the shapes
 * the panel and the app read. Pure data: the API checks the same rules (a code only with the
 * types it allows), and the panel uses them to offer only what the API would accept.
 *
 * The codes are in English, like the rest of technical data. How each one reads is in each
 * app's translations (the panel's `decisions:reasons.<code>`); the notice uses the rule's
 * title, not the code's.
 */

import { z } from 'zod';

import { snowflakeSchema } from './user.js';

// --- Types of decision ---

/**
 * Every decision is a row of `platform_sanctions`: the sanctions of always and, from 0.0.22,
 * removing content and limiting features. `SANCTION_TYPES` stays as the API's enum until the
 * migration adds the two new values.
 */
export const DECISION_TYPES = [
  'warning',
  'content_removal',
  'feature_limit',
  'suspension',
  'ban',
  'guild_suspension',
  /**
   * From 0.0.25 (migration 0072): suspending a bot's application. The decision is about the bot
   * (`userId` = the application's id) and its notice goes to the application's owner.
   */
  'application_suspension',
] as const;
export type DecisionType = (typeof DECISION_TYPES)[number];

/** Who or what a decision is about: a person, a server or (0.0.25) a bot's application. */
export type DecisionTargetKind = 'user' | 'server' | 'application';

export const DECISION_TREATMENTS = ['standard', 'protected', 'restricted'] as const;
export type DecisionTreatment = (typeof DECISION_TREATMENTS)[number];

export const DECISION_SOURCES = ['report', 'staff_review', 'appeal'] as const;
export type DecisionSource = (typeof DECISION_SOURCES)[number];

/** What a `feature_limit` takes away (docs/02, limiting features). */
export const FEATURE_LIMIT_KINDS = [
  'direct_messages',
  'friend_requests',
  'reports',
  'purchases',
] as const;
export type FeatureLimitKind = (typeof FEATURE_LIMIT_KINDS)[number];

/** Durations, in hours (docs/02, `DECISION_DURATIONS`): 365 days at most. */
export const DECISION_DURATIONS = {
  suspension: [1, 12, 24, 72, 24 * 7, 24 * 30],
  feature_limit: [24, 24 * 7, 24 * 30, 24 * 90, 24 * 365],
} as const satisfies Record<'suspension' | 'feature_limit', readonly number[]>;

// --- The reason catalog ---

/** The anchors of the rules in `/legal/terms` (docs/18, the rule titles). */
export const RULE_ANCHORS = [
  'rules-child-safety',
  'rules-illegal',
  'rules-harassment',
  'rules-privacy',
  'rules-self-harm',
  'rules-spam',
  'rules-recording',
  'rules-ip',
  'rules-platform',
  'account-names',
  'edad',
  'rules-report-abuse',
  'rules-sanction-evasion',
  'rules-sexual-content',
  'rules-graphic-violence',
] as const;
export type RuleAnchor = (typeof RULE_ANCHORS)[number];

export interface ReasonEntry {
  readonly rule: RuleAnchor;
  readonly treatment: DecisionTreatment;
  /** The decision types it allows. A server's are `content_removal` and `guild_suspension`. */
  readonly allows: readonly DecisionType[];
  /** In a `feature_limit`, which limits it allows. */
  readonly limits?: readonly FeatureLimitKind[];
  /**
   * The terms don't have its rule yet (docs/18, point 9): the panel doesn't offer it until
   * they're published.
   */
  readonly needsRule?: true;
}

const A = 'warning';
const Q = 'content_removal';
const L = 'feature_limit';
const S = 'suspension';
const E = 'ban';
const SS = 'guild_suspension';
/** 0.0.25: suspending a bot's application, with every code a bot can break (not `underage`…). */
const SA = 'application_suspension';

/** docs/18, the reason catalog: 29 codes, 3 restricted, 6 protected and 20 standard. */
export const REASON_CATALOG = {
  child_sexual_content: {
    rule: 'rules-child-safety',
    treatment: 'restricted',
    allows: [Q, E, SS, SA],
  },
  child_sexualization: {
    rule: 'rules-child-safety',
    treatment: 'restricted',
    allows: [Q, E, SS, SA],
  },
  terrorist_content: { rule: 'rules-illegal', treatment: 'restricted', allows: [Q, S, E, SS, SA] },
  illegal_goods: { rule: 'rules-illegal', treatment: 'standard', allows: [A, Q, S, E, SS, SA] },
  illegal_other: { rule: 'rules-illegal', treatment: 'standard', allows: [A, Q, S, E, SS, SA] },
  harassment: {
    rule: 'rules-harassment',
    treatment: 'protected',
    allows: [A, Q, L, S, E, SA],
    limits: ['direct_messages', 'friend_requests'],
  },
  threats: { rule: 'rules-harassment', treatment: 'protected', allows: [A, Q, S, E, SA] },
  coordinated_harassment: {
    rule: 'rules-harassment',
    treatment: 'protected',
    allows: [A, Q, S, E, SS, SA],
  },
  hate_speech: { rule: 'rules-harassment', treatment: 'standard', allows: [A, Q, S, E, SS, SA] },
  violence_incitement: {
    rule: 'rules-harassment',
    treatment: 'standard',
    allows: [A, Q, S, E, SS, SA],
  },
  doxxing: { rule: 'rules-privacy', treatment: 'protected', allows: [A, Q, S, E, SA] },
  intimate_imagery: { rule: 'rules-privacy', treatment: 'protected', allows: [Q, S, E, SA] },
  self_harm_promotion: {
    rule: 'rules-self-harm',
    treatment: 'standard',
    allows: [A, Q, S, E, SS, SA],
  },
  spam: {
    rule: 'rules-spam',
    treatment: 'standard',
    allows: [A, Q, L, S, E, SA],
    limits: ['direct_messages', 'friend_requests'],
  },
  scam: {
    rule: 'rules-spam',
    treatment: 'standard',
    allows: [A, Q, L, S, E, SS, SA],
    limits: ['direct_messages', 'friend_requests'],
  },
  impersonation: { rule: 'rules-spam', treatment: 'standard', allows: [A, Q, S, E, SS, SA] },
  malware: { rule: 'rules-spam', treatment: 'standard', allows: [Q, S, E, SS, SA] },
  payment_abuse: {
    rule: 'rules-spam',
    treatment: 'standard',
    allows: [A, L, S, E],
    limits: ['purchases'],
  },
  covert_recording: { rule: 'rules-recording', treatment: 'protected', allows: [A, Q, S, E] },
  intellectual_property: { rule: 'rules-ip', treatment: 'standard', allows: [A, Q, S, E, SS, SA] },
  service_attack: { rule: 'rules-platform', treatment: 'standard', allows: [A, S, E, SA] },
  limit_circumvention: { rule: 'rules-platform', treatment: 'standard', allows: [A, S, E, SA] },
  automation: {
    rule: 'rules-platform',
    treatment: 'standard',
    allows: [A, L, S, E, SA],
    limits: ['direct_messages', 'friend_requests'],
  },
  offensive_name: { rule: 'account-names', treatment: 'standard', allows: [A, Q, S, E, SA] },
  underage: { rule: 'edad', treatment: 'standard', allows: [E] },
  report_abuse: {
    rule: 'rules-report-abuse',
    treatment: 'standard',
    allows: [A, L, S],
    limits: ['reports'],
    needsRule: true,
  },
  sanction_evasion: {
    rule: 'rules-sanction-evasion',
    treatment: 'standard',
    allows: [S, E, SA],
    needsRule: true,
  },
  sexual_content_public: {
    rule: 'rules-sexual-content',
    treatment: 'standard',
    allows: [A, Q, S, SA],
    needsRule: true,
  },
  graphic_violence: {
    rule: 'rules-graphic-violence',
    treatment: 'standard',
    allows: [A, Q, S, SA],
    needsRule: true,
  },
} as const satisfies Record<string, ReasonEntry>;

export type ReasonCode = keyof typeof REASON_CATALOG;
export const REASON_CODES = Object.keys(REASON_CATALOG) as ReasonCode[];

export function reasonEntry(code: ReasonCode): ReasonEntry {
  return REASON_CATALOG[code];
}

/** Whether a code can be used for that type of decision (the API answers 400 if not). */
export function reasonAllows(code: ReasonCode, type: DecisionType): boolean {
  return reasonEntry(code).allows.includes(type);
}

/** The codes the panel offers now: those whose rule is already in the terms. */
export function offeredReasons(): ReasonCode[] {
  return REASON_CODES.filter((code) => reasonEntry(code).needsRule !== true);
}

/** Whether the decision is about a person, a server or an application: what types each one can have. */
export const DECISION_TYPES_FOR = {
  user: ['warning', 'content_removal', 'feature_limit', 'suspension', 'ban'],
  server: ['content_removal', 'guild_suspension'],
  // Removing a bot's messages, icon or name (U20): about its application, so the notice goes to
  // its owner, who can appeal it.
  application: ['application_suspension', 'content_removal'],
} as const satisfies Record<DecisionTargetKind, readonly DecisionType[]>;

// --- The facts, the notice and the decision as read by the panel and the app ---

/** A place where the messages a decision is based on were (docs/02, the facts). */
export interface DecisionPlace {
  readonly type: 'server' | 'dm' | 'group';
  readonly server?: string;
  readonly channel?: string;
}

/** docs/02, `facts`: what the server knows and the notice tells, in data and not in text. */
export type DecisionFacts =
  | {
      readonly kind: 'messages';
      readonly count: number;
      readonly first: string;
      readonly last: string;
      readonly places: readonly DecisionPlace[];
      readonly morePlaces?: number;
      /**
       * A bot's messages (U20): its application's name when it was decided. The notice goes to
       * its owner and says "its bot", not "you".
       */
      readonly application?: string;
    }
  | {
      /**
       * An incoming webhook's messages (0.0.23, docs/02): like `messages`, with the webhook's
       * name. The notice goes to whoever created it, or to the server's owner.
       */
      readonly kind: 'webhook_message';
      readonly webhook: string;
      readonly count: number;
      readonly first: string;
      readonly last: string;
      readonly places: readonly DecisionPlace[];
      readonly morePlaces?: number;
    }
  | {
      /** `pronouns` and `links` from Klang 0.0.28 (P2, P5). */
      readonly kind: 'avatar' | 'banner' | 'bio' | 'display_name' | 'pronouns' | 'links';
      readonly at: string;
      /** A bot's (U20): its application's name; its avatar is the application's icon. */
      readonly application?: string;
      /**
       * Klang 0.0.28 (P3): the avatar, banner or bio of their profile **in this server**, with
       * the server's name then. Without it, the global one.
       */
      readonly server?: string;
    }
  | {
      readonly kind: 'guild_icon' | 'guild_banner' | 'discovery_listing';
      readonly server: string;
      readonly at: string;
    }
  | {
      /** A bot's application suspended (0.0.25): its name when it was decided. */
      readonly kind: 'application';
      readonly application: string;
      readonly at: string;
    };

export const NOTICE_SECTIONS = [
  'lifted',
  'effects',
  'rule',
  'facts',
  'statement',
  'process',
  'appeal',
  'redress',
  'reference',
] as const;
export type NoticeSectionKey = (typeof NOTICE_SECTIONS)[number];

/**
 * The notice as it was given, already composed by the API in the person's language
 * (`platform_sanctions.notice`). The apps paint it as it is: escaped text, and only the links
 * the template puts in (`/legal/terms#…`).
 */
export interface DecisionNoticeContent {
  readonly version: 1;
  readonly locale: string;
  readonly title: string;
  readonly sections: readonly {
    readonly key: NoticeSectionKey;
    readonly text: string;
    readonly url?: string;
  }[];
}

/** docs/03, `DecisionNotice`: what the person receives (never the internal note nor who). */
export interface DecisionNotice {
  readonly id: string;
  readonly type: DecisionType;
  /** The team's note for the person (empty in the restricted ones). */
  readonly reason: string;
  readonly expiresAt: string | null;
  readonly createdAt: string;
  readonly appealed: boolean;
  readonly reasonCode: ReasonCode | null;
  readonly treatment: DecisionTreatment;
  readonly limits: readonly FeatureLimitKind[] | null;
  readonly notice: DecisionNoticeContent | null;
  readonly revokedAt: string | null;
}

/** A feature limit in force, as the app knows it (`READY.featureLimits`). */
export interface FeatureLimit {
  readonly kind: FeatureLimitKind;
  readonly until: string;
  readonly decision: string;
}

/** The global banner (docs/02, `platform_banners`), as the app and the panel read it. */
export interface PlatformBanner {
  readonly id: string;
  /** By language; `en` always there, the rest optional. */
  readonly text: Readonly<Record<string, string>>;
  readonly linkUrl: string | null;
  readonly startsAt: string;
  readonly endsAt: string;
}

// --- Reports ---

export const REPORT_OUTCOMES = [
  'content_removed',
  'warning',
  'restriction',
  'other_action',
  'no_violation',
  'duplicate',
  'decision_upheld',
  'decision_reversed',
] as const;
export type ReportOutcome = (typeof REPORT_OUTCOMES)[number];

// --- What only the panel reads ---

/** An internal note (docs/02, `staff_notes`): only appended, it expires after a year. */
export interface AdminStaffNote {
  readonly id: string;
  readonly staff: {
    readonly id: string;
    readonly username: string;
    readonly displayName: string;
    readonly avatarUrl: string | null;
  } | null;
  readonly body: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

/** docs/02, the relationships of an account: the counts, for all the staff. */
export interface AdminRelationshipCounts {
  readonly friends: number;
  readonly incoming: number;
  readonly outgoing: number;
  readonly blocked: number;
  /** By how many people they are blocked; never who. */
  readonly blockedBy: number;
  /** A count reached the cap (10 000): "more than 10 000". */
  readonly capped?: boolean;
}

export const RELATIONSHIP_LIST_TYPES = [
  'friend',
  'pending_incoming',
  'pending_outgoing',
  'blocked',
] as const;
export type RelationshipListType = (typeof RELATIONSHIP_LIST_TYPES)[number];

/** A row of the named list (only with an open report or an investigation on the account). */
export interface AdminRelationship {
  readonly user: {
    readonly id: string;
    readonly username: string;
    readonly displayName: string;
    readonly avatarUrl: string | null;
  };
  readonly type: RelationshipListType;
  readonly since: string;
}

/** Why the named list is open, or why not (`basis` in the audit log). */
export type RelationshipsAccess =
  | { readonly open: true; readonly basis: 'report'; readonly reportId: string }
  | { readonly open: true; readonly basis: 'investigation'; readonly until: string }
  | { readonly open: false; readonly openReportId: null };

/** Next to each live session: how many other accounts share its IP or device right now. */
export interface AdminSharedCounts {
  readonly ip: number;
  readonly device: number;
  readonly signupBlocks: number;
}

/** "N messages in M channels", before deleting them all (capped at 50 000 and 500). */
export interface AdminMessagesSummary {
  readonly messages: number;
  readonly channels: number;
  readonly servers: number;
  readonly conversations: number;
  readonly capped: boolean;
}

// --- On the wire (0.0.22): what the API validates at the edge and the gateway carries ---

// The shared one: twenty digits that don't fit in a bigint are a 400, not a 500 from Postgres.
const idString = snowflakeSchema;

export const reasonCodeSchema = z.enum(REASON_CODES as [ReasonCode, ...ReasonCode[]]);
export const featureLimitKindSchema = z.enum(FEATURE_LIMIT_KINDS);

const placeSchema = z.object({
  type: z.enum(['server', 'dm', 'group']),
  server: z.string().max(200).optional(),
  channel: z.string().max(200).optional(),
});

/** docs/02, the facts: validated when stored and when read. */
export const decisionFactsSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('messages'),
    count: z.number().int().min(1),
    first: z.string(),
    last: z.string(),
    places: z.array(placeSchema).max(5),
    morePlaces: z.number().int().min(1).optional(),
    application: z.string().max(200).optional(),
  }),
  z.object({
    kind: z.literal('webhook_message'),
    webhook: z.string().max(200),
    count: z.number().int().min(1),
    first: z.string(),
    last: z.string(),
    places: z.array(placeSchema).max(5),
    morePlaces: z.number().int().min(1).optional(),
  }),
  z.object({
    kind: z.enum(['avatar', 'banner', 'bio', 'display_name', 'pronouns', 'links']),
    at: z.string(),
    application: z.string().max(200).optional(),
    server: z.string().max(200).optional(),
  }),
  z.object({
    kind: z.enum(['guild_icon', 'guild_banner', 'discovery_listing']),
    server: z.string().max(200),
    at: z.string(),
  }),
  z.object({ kind: z.literal('application'), application: z.string().max(200), at: z.string() }),
]);

export const decisionNoticeContentSchema = z.object({
  version: z.literal(1),
  locale: z.string(),
  title: z.string(),
  sections: z.array(
    z.object({ key: z.enum(NOTICE_SECTIONS), text: z.string(), url: z.string().optional() }),
  ),
});

/**
 * docs/03, `DecisionNotice`. The fields from 0.0.22 are optional to read: a web before 0.0.22
 * reads `SanctionNotice` and ignores the rest.
 */
export const decisionNoticeSchema = z.object({
  id: z.string(),
  type: z.enum(DECISION_TYPES),
  reason: z.string(),
  expiresAt: z.string().nullable(),
  createdAt: z.string(),
  appealed: z.boolean(),
  reasonCode: reasonCodeSchema.nullable().optional(),
  treatment: z.enum(DECISION_TREATMENTS).optional(),
  limits: z.array(featureLimitKindSchema).nullable().optional(),
  notice: decisionNoticeContentSchema.nullable().optional(),
  revokedAt: z.string().nullable().optional(),
});

export const featureLimitSchema = z.object({
  kind: featureLimitKindSchema,
  until: z.string(),
  decision: z.string(),
});

export const platformBannerSchema = z.object({
  id: z.string(),
  text: z.record(z.string(), z.string()),
  linkUrl: z.string().nullable(),
  startsAt: z.string(),
  endsAt: z.string(),
});

/** Text a person reads as is: without control characters (not even a newline, in a banner). */
// eslint-disable-next-line no-control-regex -- matching control characters is the point.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/;

/**
 * What every decision carries, whatever it is (docs/18, what the staff fills in): the code, the
 * note for the person (never in the restricted ones), the internal one (10-1000, the first row
 * of `staff_notes`), whether something automatic spotted it and, in the restricted ones, the
 * two confirmations. The catalog rules (a code only with what it allows) are checked by the API
 * with `decisionProblems`, which says which field fails.
 */
const decisionBase = {
  reasonCode: reasonCodeSchema,
  reportId: idString.optional(),
  automatedDetection: z.boolean().default(false),
  statement: z.string().trim().max(1000).default(''),
  internalNote: z.string().trim().min(10).max(1000),
  evidenceConfirmed: z.boolean().optional(),
  authorityNotice: z.enum(['sent', 'not_required']).optional(),
  authorityReference: z.string().trim().min(1).max(200).optional(),
};

const messageIdsSchema = z
  .array(idString)
  .min(1)
  .max(50)
  .refine((ids) => new Set(ids).size === ids.length, { message: 'Repeated messages.' });

/** What can be removed from a profile or a server: the preview needs to know which. */
export const REMOVABLE_PIECES = [
  'avatar',
  'banner',
  'bio',
  'display_name',
  'guild_icon',
  'guild_banner',
  'discovery_listing',
  // Klang 0.0.28: the pronouns and the links (P2, P5), and the profile in one server (P3), whose
  // preview also takes `guildId` (the server it's in).
  'pronouns',
  'links',
  'member_avatar',
  'member_banner',
  'member_bio',
] as const;
export type RemovablePiece = (typeof REMOVABLE_PIECES)[number];

/** `POST /sanctions` (docs/09, the panel in 0.0.22). */
export const createDecisionSchema = z.object({
  ...decisionBase,
  type: z.enum(DECISION_TYPES),
  userId: idString.optional(),
  guildId: idString.optional(),
  /**
   * 0.0.25: a bot's application, only in the preview: suspending it has its own route
   * (`POST /applications/:id/suspend`), which takes the same body without the type.
   */
  applicationId: idString.optional(),
  durationHours: z.number().int().positive().optional(),
  limits: z.array(featureLimitKindSchema).min(1).max(FEATURE_LIMIT_KINDS.length).optional(),
  /** The messages it's based on, or, removing content, the ones removed. */
  messageIds: messageIdsSchema.optional(),
});
export type CreateDecision = z.infer<typeof createDecisionSchema>;

/**
 * `POST /sanctions/preview`: the same, without the internal note (it never goes in the notice)
 * and, removing something of a profile or a server, which piece.
 */
export const previewDecisionSchema = createDecisionSchema.extend({
  internalNote: z.string().max(1000).default(''),
  piece: z.enum(REMOVABLE_PIECES).optional(),
});
export type PreviewDecision = z.infer<typeof previewDecisionSchema>;

/** Removing content (a message, a profile's or a server's piece): a light decision. */
export const contentDecisionSchema = z.object(decisionBase);
export type ContentDecision = z.infer<typeof contentDecisionSchema>;

/** `POST /messages/remove`: 1 to 50 messages of the same author, in one decision. */
export const removeMessagesSchema = contentDecisionSchema.extend({ messageIds: messageIdsSchema });

/** `POST /users/:id/messages/delete-all`: with the count the preview showed. */
export const deleteAllMessagesSchema = contentDecisionSchema.extend({
  expectedCount: z.number().int().min(1).max(1_000_000),
});

/** Which field of a decision fails the catalog's rules, and why (empty: none). */
export function decisionProblems(input: {
  readonly type: DecisionType;
  readonly reasonCode: ReasonCode;
  readonly target: DecisionTargetKind;
  readonly statement: string;
  readonly durationHours?: number | undefined;
  readonly limits?: readonly FeatureLimitKind[] | undefined;
  readonly evidenceConfirmed?: boolean | undefined;
  readonly authorityNotice?: 'sent' | 'not_required' | undefined;
}): Record<string, string> {
  const problems: Record<string, string> = {};
  const entry = reasonEntry(input.reasonCode);
  if (entry.needsRule === true) {
    problems['reasonCode'] = 'That rule isn’t in the terms yet: the code can’t be used.';
  } else if (!entry.allows.includes(input.type)) {
    problems['reasonCode'] = 'That reason doesn’t allow this type of decision.';
  }
  if (!(DECISION_TYPES_FOR[input.target] as readonly DecisionType[]).includes(input.type)) {
    problems['type'] = 'That type of decision isn’t for this target.';
  }
  if (input.type === 'suspension' || input.type === 'feature_limit') {
    const allowed: readonly number[] = DECISION_DURATIONS[input.type];
    if (input.durationHours === undefined || !allowed.includes(input.durationHours)) {
      problems['durationHours'] = 'Not one of the durations for this type.';
    }
  } else if (input.durationHours !== undefined) {
    problems['durationHours'] = 'This type of decision has no duration.';
  }
  if (input.type === 'feature_limit') {
    const limits = input.limits ?? [];
    if (limits.length === 0 || new Set(limits).size !== limits.length) {
      problems['limits'] = 'Say which features, each one once.';
    } else if (limits.some((limit) => !(entry.limits ?? []).includes(limit))) {
      problems['limits'] = 'That reason doesn’t allow limiting those features.';
    }
  } else if (input.limits !== undefined) {
    problems['limits'] = 'Only a feature limit has limits.';
  }
  if (entry.treatment === 'restricted') {
    if (input.statement !== '') {
      problems['statement'] = 'A restricted case carries no note for the person.';
    }
    if (input.evidenceConfirmed !== true) {
      problems['evidenceConfirmed'] = 'Confirm the evidence is kept.';
    }
    if (input.authorityNotice === undefined) {
      problems['authorityNotice'] = 'Say whether the authority was told.';
    }
  }
  return problems;
}

/** `PUT /reports/:id/legal-hold`: until (at most five years from now) and why. */
export const legalHoldSchema = z.object({
  until: z.iso.datetime({ offset: true }),
  reason: z.string().trim().min(3).max(500),
});
export const liftLegalHoldSchema = z.object({ reason: z.string().trim().min(3).max(500) });
export const LEGAL_HOLD_MAX_YEARS = 5;

export const STAFF_NOTE_TARGETS = ['report', 'decision'] as const;
export const staffNotesQuerySchema = z.object({
  targetType: z.enum(STAFF_NOTE_TARGETS),
  targetId: idString,
});
export const createStaffNoteSchema = staffNotesQuerySchema.extend({
  body: z.string().trim().min(1).max(1000),
});
/** An internal note lasts a year (docs/02, `staff_notes`). */
export const STAFF_NOTE_DAYS = 365;

/** The named list of an account's relationships: by type, by cursor `<ms>_<id>`. */
export const relationshipsQuerySchema = z.object({
  type: z.enum(RELATIONSHIP_LIST_TYPES),
  before: z
    .string()
    .regex(/^\d{1,15}_\d{1,20}$/)
    // Its id part, a snowflake that fits in a bigint (the shared check): before, twenty nines
    // reached Postgres and came back as a 500 (docs/09, the 0.0.22 review).
    .refine((cursor) => snowflakeSchema.safeParse(cursor.split('_')[1]).success, {
      message: 'Invalid cursor.',
    })
    .optional(),
});

/** Removing an account's pending requests or friendships; their blocks, never. */
export const removeRelationshipsSchema = z
  .object({
    type: z.enum(RELATIONSHIP_LIST_TYPES),
    targetIds: z.array(idString).min(1).max(100).optional(),
    all: z.literal(true).optional(),
    reason: z.string().trim().min(3).max(1000),
  })
  .refine((body) => (body.targetIds === undefined) !== (body.all === undefined), {
    message: 'Either some (`targetIds`) or all of them (`all`).',
  });
/** "All of them" goes in batches of 500, up to 10 000. */
export const RELATIONSHIPS_REMOVE_MAX = 10_000;

/** Seeing which accounts share a session's IP or device (admins, with a reason). */
export const sharedAccountsSchema = z.object({
  sessionId: idString,
  kind: z.enum(['ip', 'device']),
  reason: z.string().trim().min(10).max(1000),
});

/** A staff action that only needs why (closing sessions, resuming joins…). */
export const staffReasonSchema = z.object({ reason: z.string().trim().min(3).max(1000) });

/** The global banner (docs/02, `platform_banners`). */
export const BANNER_TEXT_MAX = 280;
export const BANNER_MAX_DAYS = 14;
const bannerTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(BANNER_TEXT_MAX)
  .refine((text) => !CONTROL.test(text), { message: 'No control characters.' });

/** Only `https://`, without credentials, at most 500. */
export const bannerLinkSchema = z
  .string()
  .trim()
  .max(500)
  .refine(
    (value) => {
      try {
        const url = new URL(value);
        return url.protocol === 'https:' && url.username === '' && url.password === '';
      } catch {
        return false;
      }
    },
    { message: 'Only an https:// link, without credentials.' },
  );

export const createBannerSchema = z
  .object({
    text: z
      .record(z.string(), bannerTextSchema)
      .refine((text) => typeof text['en'] === 'string', { message: 'English is mandatory.' }),
    linkUrl: bannerLinkSchema.nullable().default(null),
    startsAt: z.iso.datetime({ offset: true }),
    endsAt: z.iso.datetime({ offset: true }),
  })
  .refine((b) => Date.parse(b.endsAt) > Date.parse(b.startsAt), {
    message: 'It has to end after it starts.',
    path: ['endsAt'],
  })
  .refine((b) => Date.parse(b.endsAt) - Date.parse(b.startsAt) <= BANNER_MAX_DAYS * 86_400_000, {
    message: 'At most 14 days.',
    path: ['endsAt'],
  });
export type CreateBanner = z.infer<typeof createBannerSchema>;
