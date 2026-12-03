/**
 * Platform moderation (phase 6, docs/07): reports, sanctions, investigations and the staff.
 * Shared by the app (reporting), the admin panel (\`apps/admin\`) and the API.
 */
import { z } from 'zod';

import type { MessageComponent } from './components.js';
import type { AdminDiscovery } from './discovery.js';
import { instanceInfoSchema } from './edition.js';
import type { AdminModifiedClient } from './modified-client.js';
import {
  REPORT_OUTCOMES,
  type AdminRelationshipCounts,
  type AdminSharedCounts,
  type AdminStaffNote,
  type DecisionFacts,
  type DecisionNoticeContent,
  type DecisionSource,
  type DecisionTreatment,
  type DecisionType,
  type FeatureLimitKind,
  type ReasonCode,
  type ReportOutcome,
} from './platform-decisions.js';
import type { PollEndSummary } from './polls.js';
import type { RichEmbed } from './rich-embeds.js';
import type { AdminSignupBlock, AdminSignupFlag } from './signup-blocks.js';
import { publicUserSchema, snowflakeSchema } from './user.js';

// --- Reports ---

export const REPORT_REASONS = [
  'child_safety',
  'illegal',
  'self_harm',
  'harassment',
  'spam',
  'other',
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

/**
 * How urgent each reason is: 0 goes first in the queue. How each one is said is in each app's
 * translations (the web's `moderation`, the panel's `reports:reasons`).
 */
export const REPORT_REASON_PRIORITIES: Record<ReportReason, number> = {
  child_safety: 0,
  illegal: 1,
  self_harm: 1,
  harassment: 2,
  spam: 3,
  other: 4,
};

const reportBase = {
  reason: z.enum(REPORT_REASONS),
  comment: z.string().trim().max(1000).default(''),
  /** Also block the author (or the reported person) when reporting. */
  block: z.boolean().default(false),
};

export const createReportSchema = z.discriminatedUnion('targetType', [
  z.object({ targetType: z.literal('message'), messageId: snowflakeSchema, ...reportBase }),
  z.object({ targetType: z.literal('user'), userId: snowflakeSchema, ...reportBase }),
  z.object({ targetType: z.literal('guild'), guildId: snowflakeSchema, ...reportBase }),
  /**
   * A bot's application (Klang 0.0.28, D.10): the bot, not its user. Its id is its bot's user id
   * (the internal one). The staff sees the application and its owner.
   */
  z.object({
    targetType: z.literal('application'),
    applicationId: snowflakeSchema,
    ...reportBase,
  }),
]);
export type CreateReport = z.input<typeof createReportSchema>;

export const reportStatusSchema = z.enum(['open', 'resolved', 'dismissed']);
export type ReportStatus = z.infer<typeof reportStatusSchema>;

/** A report, as seen by whoever made it: how it ended. */
export const myReportSchema = z.object({
  id: snowflakeSchema,
  targetType: z.enum(['message', 'user', 'guild', 'appeal', 'application']),
  reason: z.enum(REPORT_REASONS),
  status: reportStatusSchema,
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
  /** From 0.0.22: how it ended, and the staff's comment for whoever reported. Optional to read. */
  outcome: z.enum(REPORT_OUTCOMES).nullable().optional(),
  publicComment: z.string().nullable().optional(),
});
export type MyReport = z.infer<typeof myReportSchema>;

/** Context of a reported message, copied when reporting (\`reports.snapshot\`). */
export interface SnapshotMessage {
  readonly id: string;
  readonly authorId: string | null;
  readonly authorName: string;
  readonly content: string;
  readonly createdAt: string;
  readonly attachments: readonly { filename: string; url: string; contentType: string }[];
  /** The reported message (the others are the surrounding context). */
  readonly reported: boolean;
  /**
   * An incoming webhook's message (0.0.23): which webhook, with the name it was published with
   * (also in `authorName`). Older snapshots don't carry it.
   */
  readonly webhook?: { readonly id: string; readonly name: string };
  /** Its rich embeds, as they were: they're part of what was said. */
  readonly richEmbeds?: readonly RichEmbed[];
  /**
   * A bot's components (0.0.27), as they were: a v2 message says everything in them (its
   * `content` is empty). Older snapshots and every other message don't carry them.
   */
  readonly components?: readonly MessageComponent[];
}

export interface ReportSnapshot {
  /** The channel's name; for a message in a thread, its channel's (the thread goes in `thread`). */
  readonly channelName: string | null;
  /**
   * A message in a thread (Klang 0.0.24, docs/02, threads): which one, with the name it had
   * when reported. Older snapshots and every other message don't carry it.
   */
  readonly thread?: { readonly id: string; readonly name: string };
  readonly guildName: string | null;
  /** The reported one and a few before and after, in order. */
  readonly messages: readonly SnapshotMessage[];
  /** If what was reported is a person or a server: what it looked like when reported. */
  readonly user?: {
    readonly displayName: string;
    readonly username: string;
    readonly bio: string | null;
    readonly avatarUrl: string | null;
    /** Since October 2026: older reports don't carry it. */
    readonly bannerUrl?: string | null;
  };
  /**
   * A reported application (Klang 0.0.28): what its page and its install screen showed. Its
   * bot's profile goes in `user`, as a reported person's.
   */
  readonly application?: {
    readonly id: string;
    readonly name: string;
    readonly description: string;
    readonly iconUrl: string | null;
    readonly verified: boolean;
    readonly ownerId: string | null;
  };
  readonly server?: {
    readonly name: string;
    readonly memberCount: number;
    /** Since October 2026: older reports don't carry them. */
    readonly iconUrl?: string | null;
    readonly bannerUrl?: string | null;
    /** What it showed in Discovery, if it was listed (since October 2026). */
    readonly discovery?: {
      readonly description: string | null;
      readonly category: string | null;
      readonly tags: readonly string[];
    };
  };
}

/**
 * Closing a report (docs/02, reports: the outcome). From 0.0.22 with `outcome`; a panel before
 * 0.0.22 still sends `status`, read as the outcome it meant (`outcomeFromStatus`).
 */
export const resolveReportSchema = z
  .object({
    outcome: z.enum(REPORT_OUTCOMES).optional(),
    status: z.enum(['resolved', 'dismissed']).optional(),
    /** The original, in a duplicate (not itself). */
    duplicateOf: snowflakeSchema.optional(),
    /** For whoever reported (art. 16.5 DSA), without the other person's data. */
    publicComment: z.string().trim().min(1).max(1000).optional(),
    /** The internal note of the closing: what was done and why. Never for the reporter. */
    resolution: z.string().trim().min(3).max(2000),
  })
  .refine((body) => body.outcome !== undefined || body.status !== undefined, {
    message: 'Say how it ended (`outcome`).',
    path: ['outcome'],
  })
  .refine((body) => (body.outcome === 'duplicate') === (body.duplicateOf !== undefined), {
    message: 'A duplicate says of which report, and only a duplicate.',
    path: ['duplicateOf'],
  });

/** The `status` a report gets from its outcome (docs/02): what "My reports" and older webs read. */
export function statusFromOutcome(
  outcome: Exclude<ReportOutcome, 'duplicate'>,
): 'resolved' | 'dismissed' {
  return outcome === 'no_violation' || outcome === 'decision_upheld' ? 'dismissed' : 'resolved';
}

/** What a panel before 0.0.22 meant with `status`. */
export function outcomeFromStatus(
  status: 'resolved' | 'dismissed',
  appeal: boolean,
): ReportOutcome {
  if (appeal) return status === 'dismissed' ? 'decision_upheld' : 'decision_reversed';
  return status === 'dismissed' ? 'no_violation' : 'other_action';
}

// --- Platform sanctions ---

export const SANCTION_TYPES = ['warning', 'suspension', 'ban', 'guild_suspension'] as const;
export type SanctionType = (typeof SANCTION_TYPES)[number];

export const createSanctionSchema = z
  .object({
    userId: snowflakeSchema.optional(),
    guildId: snowflakeSchema.optional(),
    type: z.enum(SANCTION_TYPES),
    /** What the affected person is shown. */
    reason: z.string().trim().min(5).max(2000),
    /** For a suspension: how many hours. */
    durationHours: z
      .number()
      .int()
      .min(1)
      .max(24 * 365)
      .optional(),
    reportId: snowflakeSchema.optional(),
  })
  .refine(
    (s) => (s.type === 'guild_suspension' ? s.guildId !== undefined : s.userId !== undefined),
    {
      message: 'A server can only be suspended; the other actions are for people.',
    },
  )
  .refine((s) => s.type !== 'suspension' || s.durationHours !== undefined, {
    message: 'A suspension needs a duration.',
  });
export type CreateSanction = z.input<typeof createSanctionSchema>;

/** What someone with an active sanction sees: why, until when, and whether they can appeal. */
export const sanctionNoticeSchema = z.object({
  id: snowflakeSchema,
  type: z.enum(SANCTION_TYPES),
  reason: z.string(),
  expiresAt: z.string().nullable(),
  createdAt: z.string(),
  /** Whether they already appealed (it can be done once). */
  appealed: z.boolean(),
});
export type SanctionNotice = z.infer<typeof sanctionNoticeSchema>;

export const appealSchema = z.object({ text: z.string().trim().min(10).max(2000) });

/**
 * Whether a sanction prevents using the app now: a ban, or an unexpired suspension; never if
 * it was revoked. A warning prevents nothing.
 */
export function preventsAccess(
  sanction: { type: SanctionType | DecisionType; expiresAt: Date | null; revokedAt: Date | null },
  now = new Date(),
): boolean {
  if (sanction.revokedAt !== null) return false;
  if (sanction.type === 'ban') return true;
  if (sanction.type === 'suspension')
    return sanction.expiresAt !== null && sanction.expiresAt > now;
  return false;
}

// --- Investigations ---

/** On a conversation (its content) or, from 0.0.22, on an account (its named relationships). */
export const createInvestigationSchema = z
  .object({
    channelId: snowflakeSchema.optional(),
    userId: snowflakeSchema.optional(),
    reason: z.string().trim().min(10).max(1000),
  })
  .refine((body) => (body.channelId === undefined) !== (body.userId === undefined), {
    message: 'On a conversation (`channelId`) or on an account (`userId`).',
  });

/** How long access to a conversation opened with an investigation lasts. */
export const INVESTIGATION_HOURS = 24;

// --- The staff ---

/** The panel's user list filters: everyone, or only who's online, in voice or sanctioned. */
export const ADMIN_USER_FILTERS = ['all', 'online', 'voice', 'sanctioned'] as const;
export type AdminUserFilter = (typeof ADMIN_USER_FILTERS)[number];

export const staffRoleSchema = z.enum(['moderator', 'admin']);
export type StaffRole = z.infer<typeof staffRoleSchema>;

export const staffMeSchema = z.object({
  user: publicUserSchema,
  role: staffRoleSchema,
  twoFactorEnabled: z.boolean(),
  /**
   * Which instance the panel runs on (0.0.30, docs/14): without billing (a self-hosted install)
   * it has no business, subscriptions or Overture Pass screens; without Discovery, nothing of it.
   * Missing from an older API: Klang Cloud.
   */
  instance: instanceInfoSchema.optional(),
});
export type StaffMe = z.infer<typeof staffMeSchema>;

// --- What the admin panel API returns (`/api/admin/v1`) ---

/** A page of an admin panel list; `next` is the cursor of the next one, or null. */
export interface AdminPage<T> {
  readonly items: readonly T[];
  readonly next: string | null;
  /**
   * How many there are in all, where the list comes capped instead of paginated: the open
   * report queue brings the 200 most urgent, and this is the real count (the summary's).
   */
  readonly total?: number;
}

export interface AdminPerson {
  readonly id: string;
  readonly username: string;
  readonly displayName: string;
  readonly avatarUrl: string | null;
  /** 0.0.25: a bot's user (only sent when true). Its application has the same id. */
  readonly bot?: true;
}

export interface AdminSummary {
  readonly users: {
    readonly total: number;
    readonly registered: number;
    readonly new24h: number;
  };
  readonly online: number;
  readonly inVoice: number;
  readonly messages24h: number;
  readonly servers: number;
  readonly openReports: number;
  readonly activeSanctions: number;
}

/**
 * The business metrics (docs/06), for the last 30 days. Admins only. The costs are estimates
 * with the unit prices of `UNIT_COSTS`.
 */
export interface AdminMetrics {
  /**
   * In cents of `CURRENCY` per month: yearly counts as its twelfth. Only adds up the
   * subscriptions in `CURRENCY`; those in another one go apart, in `mrrInOtherCurrencies`.
   * What's charged: since 0.0.31, without what discount codes take off (`mrrDiscount`).
   */
  readonly mrr: number;
  /**
   * What discount codes take off `mrr` (0.0.31), already subtracted: the list prices would add
   * up to `mrr + mrrDiscount`. Optional: an API from before 0.0.31 doesn't send it.
   */
  readonly mrrDiscount?: number;
  /**
   * True if Stripe couldn't be read (0.0.31): `mrr` is then at list prices, without
   * subtracting the discounts.
   */
  readonly discountsUnavailable?: boolean;
  /**
   * What's charged per month in other currencies (euros, since 0.0.29), each one separately and
   * unconverted: amounts in different currencies are not added up. Empty if everything is in
   * `CURRENCY`. The currency in lowercase, as Stripe writes it.
   */
  readonly mrrInOtherCurrencies: readonly {
    readonly currency: string;
    readonly mrr: number;
    readonly subscriptions: number;
    /** What discount codes take off `mrr` in this currency (0.0.31), already subtracted. */
    readonly discount?: number;
  }[];
  /** MRR / active users, in cents of `MONEDA`. */
  readonly arpu: number;
  readonly subscriptions: {
    readonly plus: number;
    readonly pro: number;
    readonly tier1: number;
    readonly tier2: number;
    /** Unpaid ones in their grace period (included in the ones above). */
    readonly inGrace: number;
    /** Ended in the last 30 days. */
    readonly churned30d: number;
  };
  /** With a session used in the last 30 days. */
  readonly activeUsers30d: number;
  /** People who pay for something / registered accounts. Between 0 and 1. */
  readonly paidConversion: number;
  /** Registered accounts / all of them (anonymous included). Between 0 and 1. */
  readonly signupConversion: number;
  readonly cost: {
    /** Participant minutes in LiveKit over 30 days. */
    readonly voiceMinutes: number;
    /** The size of all attachments, in bytes. */
    readonly attachmentBytes: number;
    /** In US cents, over 30 days. */
    readonly voice: number;
    readonly storage: number;
    readonly total: number;
    /** Total cost / active users, in US cents. If it goes over the ARPU, the business doesn't add up. */
    readonly perActiveUser: number;
  };
  /** The servers that spend the most voice (30 days), from most to least. */
  readonly minutesPerServer: readonly {
    readonly guildId: string;
    readonly name: string | null;
    readonly tier: number;
    readonly minutes: number;
  }[];
}

/**
 * Unit prices the cost is estimated with (docs/06), in US cents. They come from the public
 * rates of October 2026: they're reviewed against the real invoices.
 */
export const UNIT_COSTS = {
  /** LiveKit Cloud, per connected participant minute. */
  livekitPerMinute: 0.05,
  /** Cloudflare R2, per GB stored per month (egress is free). */
  r2PerGbMonth: 1.5,
} as const;

export interface AdminSanction {
  readonly id: string;
  /** From 0.0.22 also `content_removal` and `feature_limit` (docs/02, the decision). */
  readonly type: SanctionType | DecisionType;
  readonly reason: string;
  readonly userId: string | null;
  readonly guildId: string | null;
  readonly createdBy: AdminPerson | null;
  readonly createdAt: string;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
  /** In a warning: when they confirmed they had read it (null: not yet). */
  readonly acknowledgedAt: string | null;
  readonly inForce: boolean;
  // From 0.0.22 (docs/02, staff decisions): optional while the API doesn't send them, and null
  // in the decisions from before 0.0.22, which show their free text (`reason`).
  readonly reasonCode?: ReasonCode | null;
  readonly treatment?: DecisionTreatment;
  readonly source?: DecisionSource;
  readonly automatedDetection?: boolean;
  readonly limits?: readonly FeatureLimitKind[] | null;
  readonly facts?: DecisionFacts | null;
  /** The notice as it was given, in the person's language. */
  readonly notice?: DecisionNoticeContent | null;
  /** Whether the person appealed it (once). */
  readonly appealed?: boolean;
  /** Who the notice went to (the person, or the server's owner), and when. */
  readonly noticeRecipientId?: string | null;
  readonly noticeSentAt?: string | null;
  /** Only restricted: what the staff confirmed. */
  readonly evidencePreserved?: boolean | null;
  readonly authorityNotice?: 'sent' | 'not_required' | null;
  readonly authorityReference?: string | null;
  readonly reportId?: string | null;
  readonly revokedBy?: AdminPerson | null;
}

/** `GET /sanctions/:id`: the decision with its internal notes and its appeal, if any. */
export interface AdminDecisionDetail extends AdminSanction {
  readonly notes: readonly AdminStaffNote[];
  readonly appeal: AdminReportRow | null;
}

export interface AdminReportRow {
  readonly id: string;
  /** `application` from Klang 0.0.28 (D.10): the bot's application, not its user. */
  readonly targetType: 'message' | 'user' | 'guild' | 'appeal' | 'application';
  readonly reason: ReportReason;
  readonly status: ReportStatus;
  readonly priority: number;
  readonly comment: string;
  readonly createdAt: string;
  readonly reporter: AdminPerson | null;
  readonly target: AdminPerson | null;
  readonly guildId: string | null;
  readonly channelId: string | null;
  readonly messageId: string | null;
  readonly assignedTo: AdminPerson | null;
}

/**
 * The incoming webhook a reported message came from (0.0.23, docs/02): its name, its server and
 * channel, who created it, and whether it still exists (the panel can remove it).
 */
export interface AdminReportWebhook {
  readonly id: string;
  readonly name: string;
  readonly avatarUrl: string | null;
  /** False if it was deleted since: the name is the one the message was published with. */
  readonly exists: boolean;
  readonly guild: { readonly id: string; readonly name: string };
  readonly channel: { readonly id: string; readonly name: string } | null;
  /** Who created it; null if unknown (deleted, or the account is gone): the owner is told. */
  readonly creator: AdminPerson | null;
  /** The server's owner, who's told when there's no creator. */
  readonly owner: AdminPerson | null;
}

export interface AdminReport extends AdminReportRow {
  readonly snapshot: ReportSnapshot | null;
  /** In a report about a webhook's message (0.0.23). Optional: an older API doesn't send it. */
  readonly webhook?: AdminReportWebhook | null;
  readonly resolution: string | null;
  readonly resolvedAt: string | null;
  /** In an appeal: the appealed sanction. */
  readonly sanction: AdminSanction | null;
  /**
   * The sanctions issued from this report (`platform_sanctions.report_id`). The panel says
   * their type in its own language next to the resolution, which is the staff's free text.
   * Optional: an API older than 0.0.21 doesn't send it.
   */
  readonly sanctionsIssued?: readonly AdminSanction[];
  /** How many more reports the same person has. */
  readonly othersFromSame: number;
  /** How many sanctions they have already had (warnings included; not the removals). */
  readonly previousSanctions: number;
  /** From 0.0.22: how many times content of theirs was removed (light decisions). */
  readonly previousRemovals?: number;
  /**
   * In a report of a profile or a server: what the things that can be removed from the panel
   * look like **now** (the snapshot is from when it was reported). Null in the rest.
   */
  readonly profileNow: AdminPublicProfile | null;
  readonly serverNow: AdminPublicServer | null;
  // From 0.0.22 (docs/02, reports: the outcome, duplicates, the comment and the legal hold).
  readonly outcome?: ReportOutcome | null;
  readonly duplicateOf?: string | null;
  /** The comment for whoever reported (art. 16.5 DSA). */
  readonly publicComment?: string | null;
  readonly legalHold?: {
    readonly until: string;
    readonly reason: string;
    readonly by: AdminPerson | null;
  } | null;
}

/** What someone shows about themselves and the staff can remove (docs/09, moderating public content). */
export interface AdminPublicProfile {
  readonly displayName: string;
  readonly username: string;
  readonly avatarUrl: string | null;
  readonly bannerUrl: string | null;
  readonly bio: string | null;
  /** Klang 0.0.28 (P2, P5): optional to read, a panel before 0.0.28 doesn't ask for them. */
  readonly pronouns?: string | null;
  readonly profileLinks?: readonly AdminProfileLink[];
  /** Klang 0.0.28 (P3): the servers where they have their own avatar, banner or bio. */
  readonly guildProfiles?: readonly AdminGuildProfile[];
}

/** A link of a profile (P5), as the panel shows it. */
export interface AdminProfileLink {
  readonly url: string;
  readonly label: string | null;
}

/**
 * Someone's profile in one server (Klang 0.0.28, P3), when they have something of their own
 * there: what the staff can remove (`POST /guilds/:gid/members/:uid/{avatar,banner,bio}/remove`).
 */
export interface AdminGuildProfile {
  readonly guildId: string;
  readonly guildName: string;
  readonly avatarUrl: string | null;
  readonly bannerUrl: string | null;
  readonly bio: string | null;
}

/** The same for a server: its icon and its banner. */
export interface AdminPublicServer {
  readonly id: string;
  readonly name: string;
  readonly iconUrl: string | null;
  readonly bannerUrl: string | null;
}

export interface AdminUserRow extends AdminPerson {
  readonly email: string | null;
  readonly isAnonymous: boolean;
  readonly createdAt: string;
  readonly status: string;
  readonly staffRole: StaffRole | null;
  readonly sanctioned: boolean;
  /** Right now in a voice channel or a call. */
  readonly inVoiceNow: boolean;
}

export interface AdminConversation {
  readonly channelId: string;
  readonly guildId: string;
  readonly type: 'dm' | 'group';
  readonly name: string;
  readonly members: readonly AdminPerson[];
  readonly lastMessageAt: string | null;
  /**
   * Since when this person has it closed in their list (ISO), or `null` (docs/02,
   * closing a DM). Only in DMs; closing deletes nothing and it reads like the rest.
   */
  readonly closedAt: string | null;
}

/**
 * What a conversation is (`GET /channels/:id`): only metadata, like a user's detail page.
 * The content still requires an open investigation.
 */
export interface AdminChannel {
  readonly id: string;
  readonly guildId: string;
  readonly type: 'dm' | 'group' | 'server';
  /** In a server, the channel name; in a group, its own if it has one; in a DM, null. */
  readonly name: string | null;
  /** The icon of the group or the server. */
  readonly iconUrl: string | null;
  /** Only in a server channel. */
  readonly server: { readonly id: string; readonly name: string } | null;
  /** Who is in a DM or a group. In a server, empty: they're its members. */
  readonly participants: readonly AdminPerson[];
  readonly lastMessageAt: string | null;
}

export interface AdminUserDetail extends AdminUserRow {
  readonly bio: string | null;
  readonly bannerUrl: string | null;
  /**
   * Klang 0.0.28: the pronouns (P2), the links (P5) and the per-server profiles (P3), which the
   * staff can remove like the rest. Optional to read: an API before 0.0.28 doesn't send them.
   */
  readonly pronouns?: string | null;
  readonly profileLinks?: readonly AdminProfileLink[];
  readonly guildProfiles?: readonly AdminGuildProfile[];
  readonly twoFactorEnabled: boolean;
  /** The plan in effect now (paid or gifted). The billing detail is for admins. */
  readonly plan: 'free' | 'plus' | 'pro';
  readonly sessions: readonly {
    readonly id: string;
    readonly ipAddress: string | null;
    readonly userAgent: string | null;
    readonly createdAt: string;
    readonly expiresAt: string;
    /** From 0.0.22: how many other accounts share its IP or its device now. */
    readonly sharedCounts?: AdminSharedCounts;
  }[];
  readonly servers: readonly {
    readonly id: string;
    readonly name: string;
    readonly isOwner: boolean;
  }[];
  readonly conversations: readonly AdminConversation[];
  readonly inVoice: { readonly guildId: string; readonly channelId: string } | null;
  readonly sanctions: readonly AdminSanction[];
  readonly reportsReceived: readonly AdminReportRow[];
  readonly reportsMade: number;
  /** Whether their app has been seen modified (docs/02, modified clients), or null. */
  readonly modifiedClient: AdminModifiedClient | null;
  /**
   * The signup blocks that came from their sanctions (docs/02, signup_blocks), newest
   * first.
   */
  readonly signupBlocks: readonly AdminSignupBlock[];
  /**
   * 0.0.26: whether this account was created from the IP of someone sanctioned (docs/02,
   * `signup_flags`), reviewed or not; null if not.
   */
  readonly signupFlag?: AdminSignupFlag | null;
  /** From 0.0.22 (docs/02, the relationships of an account): the counts, for all the staff. */
  readonly relationshipCounts?: AdminRelationshipCounts;
  /** From 0.0.22: an open report about this account, which opens the named relationships. */
  readonly openReportId?: string | null;
  /**
   * 0.0.25 (U9): whether it's on the bots beta's list, and how many applications it owns
   * (deleted ones too): the page shows its Applications tab. A bot's own is `bot` (above).
   */
  readonly botDeveloper?: boolean;
  readonly applicationCount?: number;
}

export interface AdminServerRow {
  readonly id: string;
  readonly name: string;
  readonly iconUrl: string | null;
  readonly memberCount: number;
  readonly owner: AdminPerson | null;
  readonly createdAt: string;
  readonly suspended: boolean;
  readonly inVoice: number;
  /** How it is in Discovery (docs/02): whether it shows, whether the staff features or has hidden it. */
  readonly discovery: {
    readonly enabled: boolean;
    readonly featured: boolean;
    readonly hidden: boolean;
  };
}

export interface AdminServerDetail extends Omit<AdminServerRow, 'discovery'> {
  /** What it shows in Discovery and why it doesn't show, if it doesn't. */
  readonly discovery: AdminDiscovery;
  /** Stored even if the server has no tier (and then it isn't shown: docs/06). */
  readonly bannerUrl: string | null;
  /** The tier in effect now and until when. The billing detail is for admins. */
  readonly tier: number;
  readonly tierExpiresAt: string | null;
  readonly channels: readonly {
    readonly id: string;
    readonly name: string;
    readonly type: string;
  }[];
  readonly roles: readonly {
    readonly id: string;
    readonly name: string;
    readonly color: number | null;
  }[];
  readonly auditLog: readonly {
    readonly id: string;
    readonly action: string;
    readonly actor: AdminPerson | null;
    readonly targetId: string | null;
    readonly createdAt: string;
  }[];
  readonly sanctions: readonly AdminSanction[];
  readonly reports: readonly AdminReportRow[];
  /**
   * From 0.0.22: the joins pause (the owner's, the raid alert's or the staff's), or null. With
   * `staff`, only the staff can resume them (docs/02, pausing joins from the panel).
   */
  readonly joinsPause?: {
    readonly until: string | null;
    readonly automatic: boolean;
    readonly staff: boolean;
  } | null;
}

export interface AdminMessage {
  readonly id: string;
  readonly author: AdminPerson | null;
  readonly content: string;
  readonly createdAt: string;
  readonly deletedAt: string | null;
  readonly attachments: readonly {
    readonly filename: string;
    readonly url: string;
    readonly contentType: string;
  }[];
  /**
   * From 0.0.24, only on a live `poll_result` notice (docs/02, polls): the poll that ended and
   * who won. Its `content` is empty.
   */
  readonly pollEnd?: PollEndSummary;
}

export interface AdminInvestigation {
  readonly id: string;
  /** Null in an investigation on an account. */
  readonly channelId: string | null;
  readonly reason: string;
  readonly expiresAt: string;
  /** From 0.0.22: an investigation on an account (docs/02, `investigations.user_id`). */
  readonly userId?: string | null;
}

export interface AdminLogRow {
  readonly id: string;
  readonly staff: AdminPerson | null;
  readonly action: string;
  readonly targetType: string | null;
  readonly targetId: string | null;
  readonly reason: string | null;
  readonly details: Record<string, unknown> | null;
  readonly createdAt: string;
}

export interface AdminStaffMember {
  readonly user: AdminPerson;
  readonly role: StaffRole;
  readonly twoFactorEnabled: boolean;
  readonly createdAt: string;
}

export const updateStaffSchema = z.object({
  /** null: stops being staff. */
  role: staffRoleSchema.nullable(),
});

export const revokeSanctionSchema = z.object({ reason: z.string().trim().min(3).max(1000) });

export const removeContentSchema = z.object({
  reason: z.string().trim().min(3).max(1000),
  reportId: snowflakeSchema.optional(),
});
