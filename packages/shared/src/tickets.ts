/**
 * Tickets (docs/02, tickets, docs/04): a panel with buttons in a channel; on pressing one,
 * whoever presses it answers some questions (if there are any) and a private channel opens just
 * for them and the support team. What Discord does with a bot (TicketTool), built in.
 *
 * Here live the shape of what's stored and what travels, the validation of what arrives and
 * the pure rules of who can do what. The API applies them on every action against what's in
 * Postgres at that moment.
 *
 * A ticket is a normal text channel with its overwrites: messages, attachments, unreads,
 * search and moderation work without touching anything. What makes it a ticket is its row in
 * `tickets`.
 */
import { z } from 'zod';

import {
  Permission,
  computePermissions,
  has,
  type GuildContext,
  type MemberContext,
} from './permissions.js';
import { pollAnswerEmojiSchema } from './polls.js';
import { snowflakeSchema } from './user.js';

/** Up to five ticket types (buttons) per panel: "Support", "Reports", "Appeals"… */
export const MAX_TICKET_TYPES = 5;
/** Up to five questions on opening, like a Discord form. */
export const MAX_TICKET_QUESTIONS = 5;
/** Up to ten support roles per type. */
export const MAX_SUPPORT_ROLES = 10;
/**
 * Tickets open at once in a server. Closed ones don't count (but their channels do count
 * towards the plan's channel cap, docs/06).
 */
export const MAX_OPEN_TICKETS_PER_SERVER = 50;
/** The most that can be set in `maxOpenPerUser`. */
export const MAX_OPEN_TICKETS_PER_USER = 5;
/**
 * The highest cap of panels per server (`maxTicketPanels` of Tier 2, docs/06). It's the
 * `LIMIT` of the Settings list: a server that drops a tier keeps the ones it had.
 */
export const MAX_TICKET_PANELS = 10;
export const TICKET_TITLE_MAX_LENGTH = 100;
export const TICKET_DESCRIPTION_MAX_LENGTH = 1000;
/** What a Discord button allows. */
export const TICKET_LABEL_MAX_LENGTH = 80;
/** What the label of a Discord form field allows. */
export const TICKET_QUESTION_MAX_LENGTH = 45;
export const TICKET_PLACEHOLDER_MAX_LENGTH = 100;
/** A short answer, one line. */
export const TICKET_SHORT_ANSWER_MAX_LENGTH = 200;
/** A long answer, several lines. */
export const TICKET_LONG_ANSWER_MAX_LENGTH = 1000;

/**
 * What whoever opens the ticket, whoever is added and each support role have in its channel:
 * seeing it, writing, attaching and reacting. `@everyone` has it denied (`VIEW_CHANNEL`).
 */
export const TICKET_PERMISSIONS: bigint =
  Permission.VIEW_CHANNEL |
  Permission.SEND_MESSAGES |
  Permission.ATTACH_FILES |
  Permission.ADD_REACTIONS;

/** The channel name: `ticket-0042`, with four digits or more past 9999. */
export function ticketChannelName(number: number): string {
  return `ticket-${String(number).padStart(4, '0')}`;
}

/** A line of text: no line breaks or control characters (it's painted as text). */
const NO_CONTROL = /^[^\p{Cc}]*$/u;
const singleLineText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .regex(NO_CONTROL, { message: 'That text has characters that can’t be displayed.' });

/**
 * The id of a ticket type or of a question: short, lowercase, and it doesn't change when the
 * panel is edited, so that an open ticket still knows its type even if the buttons are
 * reordered. The client sets it when creating them.
 */
export const ticketOptionIdSchema = z
  .string()
  .regex(/^[a-z0-9-]{1,16}$/, { message: 'An id is 1 to 16 lowercase letters, digits or dashes.' });

/** Short answer (one line, 200) or long (several, 1000). */
export const ticketQuestionStyleSchema = z.enum(['short', 'long']);
export type TicketQuestionStyle = z.infer<typeof ticketQuestionStyleSchema>;

/** A question as it's stored and travels. */
export const ticketQuestionSchema = z.object({
  id: ticketOptionIdSchema,
  label: z.string(),
  placeholder: z.string(),
  style: ticketQuestionStyleSchema,
  required: z.boolean(),
});
export type TicketQuestion = z.infer<typeof ticketQuestionSchema>;

/** A ticket type (a panel button) as it's stored (`ticket_panels.options`). */
export const ticketTypeSchema = z.object({
  id: ticketOptionIdSchema,
  label: z.string(),
  emoji: z.string().nullable(),
  /** The category where its channels are created, or `null` (at the top level). */
  categoryId: snowflakeSchema.nullable(),
  supportRoleIds: z.array(snowflakeSchema),
  questions: z.array(ticketQuestionSchema),
  maxOpenPerUser: z.number().int(),
});
export type TicketType = z.infer<typeof ticketTypeSchema>;
export const ticketTypesSchema = z.array(ticketTypeSchema).max(MAX_TICKET_TYPES);

/**
 * Why a panel button doesn't open tickets right now (`reason` in the message, and
 * `details.reason` of `4050`): its category has been deleted, whoever answers for the panel is
 * no longer in the server, or no longer has `MANAGE_GUILD`.
 */
export const UNAVAILABLE_TICKET_TYPE_REASONS = [
  'category_deleted',
  'no_manager',
  'manager_lacks_permission',
] as const;
export type UnavailableTicketTypeReason = (typeof UNAVAILABLE_TICKET_TYPE_REASONS)[number];
export const unavailableTicketTypeReasonSchema = z.enum(UNAVAILABLE_TICKET_TYPE_REASONS);

/**
 * The panel in its message (`Message.ticketPanel`), the same for everyone: what's needed to
 * paint the buttons and the form. Without the support roles or the category, which only
 * Settings sees. `available` is a hint for painting; on opening it's checked again.
 */
export const ticketPanelSchema = z.object({
  title: z.string(),
  description: z.string(),
  options: z.array(
    z.object({
      id: ticketOptionIdSchema,
      label: z.string(),
      emoji: z.string().nullable(),
      questions: z.array(ticketQuestionSchema),
      available: z.boolean(),
      reason: unavailableTicketTypeReasonSchema.nullable().optional(),
    }),
  ),
});
export type TicketPanel = z.infer<typeof ticketPanelSchema>;

/** A panel in Server settings › Tickets (`GET /guilds/:id/ticket-panels`), in full. */
export const storedTicketPanelSchema = z.object({
  messageId: snowflakeSchema,
  channelId: snowflakeSchema,
  /** Whoever answers for the panel: whoever published it or last edited it. */
  managedBy: snowflakeSchema.nullable(),
  title: z.string(),
  description: z.string(),
  options: z.array(
    ticketTypeSchema.extend({
      available: z.boolean(),
      reason: unavailableTicketTypeReasonSchema.nullable(),
    }),
  ),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type StoredTicketPanel = z.infer<typeof storedTicketPanelSchema>;

const inputQuestionSchema = z.strictObject({
  id: ticketOptionIdSchema,
  label: singleLineText(TICKET_QUESTION_MAX_LENGTH),
  placeholder: z
    .string()
    .trim()
    .max(TICKET_PLACEHOLDER_MAX_LENGTH)
    .regex(NO_CONTROL, { message: 'That text has characters that can’t be displayed.' })
    .default(''),
  style: ticketQuestionStyleSchema.default('short'),
  required: z.boolean().default(true),
});

const isUnique = <T>(list: readonly T[], key: (item: T) => string): boolean =>
  new Set(list.map(key)).size === list.length;

const inputTypeSchema = z.strictObject({
  id: ticketOptionIdSchema,
  label: singleLineText(TICKET_LABEL_MAX_LENGTH),
  /** Unicode or a server one (`name:id`); whether the server one can be used is decided by the API. */
  emoji: pollAnswerEmojiSchema.nullable().optional(),
  categoryId: snowflakeSchema.nullable().optional(),
  supportRoleIds: z
    .array(snowflakeSchema)
    .max(MAX_SUPPORT_ROLES)
    .refine((ids) => isUnique(ids, (id) => id), {
      message: 'Each support role can only be there once.',
    })
    .default([]),
  questions: z
    .array(inputQuestionSchema)
    .max(MAX_TICKET_QUESTIONS)
    .refine((questions) => isUnique(questions, (q) => q.id), {
      message: 'Each question needs its own id.',
    })
    .default([]),
  maxOpenPerUser: z.number().int().min(1).max(MAX_OPEN_TICKETS_PER_USER).default(1),
});

const panelBody = {
  title: singleLineText(TICKET_TITLE_MAX_LENGTH),
  /** Message Markdown, painted sanitised like any message. */
  description: z.string().trim().max(TICKET_DESCRIPTION_MAX_LENGTH).default(''),
  options: z
    .array(inputTypeSchema)
    .min(1)
    .max(MAX_TICKET_TYPES)
    .refine((types) => isUnique(types, (t) => t.id), {
      message: 'Each ticket type needs its own id.',
    }),
};

/** Publishing a panel (`POST /guilds/:id/ticket-panels`). */
export const createTicketPanelSchema = z.strictObject({
  /** A text channel of the server where the publisher can write. */
  channelId: snowflakeSchema,
  ...panelBody,
});
export type CreateTicketPanel = z.input<typeof createTicketPanelSchema>;

/** Editing it (`PATCH`): everything except the channel, which is where its message is. */
export const updateTicketPanelSchema = z.strictObject(panelBody);
export type UpdateTicketPanel = z.input<typeof updateTicketPanelSchema>;

/** Opening a ticket (`POST /channels/:id/ticket-panels/:messageId/open`). */
export const openTicketSchema = z.strictObject({
  optionId: ticketOptionIdSchema,
  answers: z
    .array(
      z.strictObject({
        questionId: ticketOptionIdSchema,
        answer: z.string().max(TICKET_LONG_ANSWER_MAX_LENGTH),
      }),
    )
    .max(MAX_TICKET_QUESTIONS)
    .default([]),
});
export type OpenTicket = z.input<typeof openTicketSchema>;

/** An answer as it's stored: the question copied and what was answered. */
export const ticketAnswerSchema = z.object({ question: z.string(), answer: z.string() });
export type TicketAnswer = z.infer<typeof ticketAnswerSchema>;

export const ticketStatusSchema = z.enum(['open', 'closed']);
export type TicketStatus = z.infer<typeof ticketStatusSchema>;

/**
 * What happened in a ticket (`messages.ticket_event`, and `ticketEvent` in the message).
 * `userId` is who is added, removed or handed the ticket, or who opened it and is no longer in
 * the server; in the rest, `null`.
 *
 * `opener_left` (19 October 2026): it was closed on its own because whoever opened it stopped
 * being a member (they left, were kicked or banned, or their account was deleted). It's
 * written by whoever opened it, like leaving: it's what they did.
 */
export const TICKET_EVENT_ACTIONS = [
  'opened',
  'claimed',
  'closed',
  'reopened',
  'added',
  'removed',
  'transferred',
  'opener_left',
] as const;
export type TicketEventAction = (typeof TICKET_EVENT_ACTIONS)[number];
export const ticketEventSchema = z.object({
  action: z.enum(TICKET_EVENT_ACTIONS),
  userId: snowflakeSchema.nullable().optional(),
});
export type TicketEvent = z.infer<typeof ticketEventSchema>;

/**
 * The ticket in its welcome message (`Message.ticket`, only in the `opened` `ticket_event`),
 * the same for everyone: with it the card and the current buttons are painted.
 * `supportRoleIds` are the team's roles now (the type's in the panel or, if the panel is gone,
 * the roles with an overwrite that sees the channel): with them and your permissions in the
 * channel the client knows which buttons to show you. The API decides, checking again on every
 * action.
 */
export const messageTicketSchema = z.object({
  number: z.number().int(),
  label: z.string(),
  status: ticketStatusSchema,
  openedBy: snowflakeSchema.nullable(),
  claimedBy: snowflakeSchema.nullable(),
  answers: z.array(ticketAnswerSchema),
  supportRoleIds: z.array(snowflakeSchema),
});
export type MessageTicket = z.infer<typeof messageTicketSchema>;

/**
 * The ticket in its channel (`ServerChannel.ticket`, in `READY`, in every `GUILD_CREATE` and in
 * `CHANNEL_TICKET_UPDATE`): just enough to paint it as a ticket in the channel list, with its
 * status and who handles it. The rest (the type, the answers, the team) goes in the welcome
 * (`MessageTicket`), which is only read when the channel is opened.
 */
export const channelTicketSchema = z.object({
  number: z.number().int(),
  status: ticketStatusSchema,
  claimedBy: snowflakeSchema.nullable(),
  openedBy: snowflakeSchema.nullable(),
});
export type ChannelTicket = z.infer<typeof channelTicketSchema>;

/** Handing the ticket to another team member (`POST /channels/:id/ticket/transfer`). */
export const transferTicketSchema = z.strictObject({ userId: snowflakeSchema });
export type TransferTicket = z.infer<typeof transferTicketSchema>;

/** What the API answers on opening: the new channel, as whoever opens it sees it. */
export const openTicketResponseSchema = z.object({
  channelId: snowflakeSchema,
  number: z.number().int(),
});
export type OpenTicketResponse = z.infer<typeof openTicketResponseSchema>;

// --- Pure rules ---

/**
 * The opener's answers, against the type's questions: each one for a question that exists,
 * without repeats; the required ones, answered; the short ones, one line and 200 at most; the
 * long ones, 1000. Returns what's stored (the question copied, in its order, and without the
 * ones left blank) or the first that fails and why.
 */
export function validateTicketAnswers(
  questions: readonly TicketQuestion[],
  answers: readonly { readonly questionId: string; readonly answer: string }[],
):
  | { readonly ok: true; readonly answers: TicketAnswer[] }
  | {
      readonly ok: false;
      readonly questionId: string;
      readonly reason: 'unknown' | 'repeated' | 'missing' | 'too_long' | 'multiple_lines';
    } {
  const byId = new Map<string, string>();
  for (const item of answers) {
    if (!questions.some((q) => q.id === item.questionId)) {
      return { ok: false, questionId: item.questionId, reason: 'unknown' };
    }
    if (byId.has(item.questionId)) {
      return { ok: false, questionId: item.questionId, reason: 'repeated' };
    }
    byId.set(item.questionId, item.answer.trim());
  }

  const stored: TicketAnswer[] = [];
  for (const question of questions) {
    const answer = byId.get(question.id) ?? '';
    if (answer === '') {
      if (question.required) return { ok: false, questionId: question.id, reason: 'missing' };
      continue;
    }
    const max =
      question.style === 'short' ? TICKET_SHORT_ANSWER_MAX_LENGTH : TICKET_LONG_ANSWER_MAX_LENGTH;
    if (answer.length > max) return { ok: false, questionId: question.id, reason: 'too_long' };
    if (question.style === 'short' && /[\r\n]/.test(answer)) {
      return { ok: false, questionId: question.id, reason: 'multiple_lines' };
    }
    stored.push({ question: question.label, answer });
  }
  return { ok: true, answers: stored };
}

/**
 * Whether a ticket type can open tickets right now, and if not, why: its category (if it has
 * one) is still a category of the server, and whoever answers for the panel (whoever published
 * it or last edited it, or whoever is publishing it) is still inside with `MANAGE_GUILD` (the
 * owner always). With the time, so that someone timed out answers for nothing while they are.
 */
export function ticketTypeUnavailableReason(input: {
  readonly categoryExists: boolean;
  readonly responsible: MemberContext | null;
  readonly guild: GuildContext;
  readonly now?: number | undefined;
}): UnavailableTicketTypeReason | null {
  if (!input.categoryExists) return 'category_deleted';
  const responsible = input.responsible;
  const guild = input.guild;
  if (guild.type !== 'server' || responsible === null) return 'no_manager';
  if (guild.ownerId === responsible.userId) return null;
  const permissions = computePermissions({ member: responsible, guild, now: input.now });
  return has(permissions, Permission.MANAGE_GUILD) ? null : 'manager_lacks_permission';
}

/**
 * A ticket's team roles: its type's support roles, read from the panel; if the panel (or the
 * type) no longer exists, the roles with an overwrite that lets them see the channel (they're
 * the ones it set when opening). Without `@everyone`.
 */
export function ticketSupportRoles(input: {
  readonly type: Pick<TicketType, 'supportRoleIds'> | undefined;
  readonly roleOverwrites: readonly { readonly targetId: string; readonly allow: bigint }[];
  readonly everyoneRoleId: string;
}): string[] {
  if (input.type !== undefined) {
    return input.type.supportRoleIds.filter((id) => id !== input.everyoneRoleId);
  }
  return input.roleOverwrites
    .filter(
      (overwrite) =>
        overwrite.targetId !== input.everyoneRoleId &&
        has(overwrite.allow, Permission.VIEW_CHANNEL),
    )
    .map((overwrite) => overwrite.targetId);
}

/**
 * Whether someone is on a ticket's team: they have one of its support roles, or
 * `MANAGE_CHANNELS` in the channel (the owner and `ADMINISTRATOR`, who have everything, too).
 * `channelPermissions` are theirs already computed, so someone timed out (who keeps only
 * `VIEW_CHANNEL`, or in their own ticket also writing, attaching and reacting) doesn't manage
 * the channel; their support roles are checked by `canActOnTicket`.
 */
export function isTicketTeamMember(input: {
  readonly channelPermissions: bigint;
  readonly ownRoles: readonly string[];
  readonly supportRoles: readonly string[];
}): boolean {
  if (has(input.channelPermissions, Permission.MANAGE_CHANNELS)) return true;
  return input.ownRoles.some((id) => input.supportRoles.includes(id));
}

/** What can be done with an open or closed ticket. */
export type TicketAction = 'claim' | 'transfer' | 'close' | 'reopen' | 'delete' | 'add' | 'remove';

/**
 * Who can do what (docs/04, tickets):
 *
 * - the **team** claims, hands the ticket to another team member, closes, reopens, deletes and
 *   adds or removes people;
 * - **whoever opened it**, closes it; nothing else (handing it over, only if also on the team);
 * - nobody else, nothing.
 *
 * Someone **timed out** (docs/04, timeouts) does nothing of the team's while it lasts, even
 * with a support role; if they're the opener, they can close their own (19 October 2026: in
 * their ticket they can write to appeal, and close it when done). The timeout takes nothing
 * from the owner and `ADMINISTRATOR`: the caller doesn't pass them as timed out.
 *
 * And each thing in its status: claiming, handing over, closing, adding and removing, with the
 * ticket open; reopening, closed; deleting, always. Returns `'status'` if the permission is
 * there but the ticket isn't in the needed status. Who it can be handed to is said by
 * `transferRefusalReason`.
 */
export function canActOnTicket(input: {
  readonly action: TicketAction;
  readonly status: TicketStatus;
  readonly isTeam: boolean;
  readonly isOpener: boolean;
  readonly timedOut: boolean;
}): 'yes' | 'no' | 'status' {
  const action = input.action;
  const status = input.status;
  const isOpener = input.isOpener;
  // Team things don't count while the timeout lasts: only the opener's are left.
  const isTeam = input.isTeam && !input.timedOut;
  const allowed = isTeam || (action === 'close' && isOpener);
  if (!allowed) return 'no';
  if (action === 'delete') return 'yes';
  if (action === 'reopen') return status === 'closed' ? 'yes' : 'status';
  return status === 'open' ? 'yes' : 'status';
}

/**
 * Why a ticket can't be handed to someone (`details.reason` of `4051`): they already handle it,
 * it's you (that's what "Claim" is for), they're not in the server, they're not on that
 * ticket's team (or don't see its channel), or they're timed out.
 */
export const TRANSFER_REFUSAL_REASONS = [
  'already_handling',
  'self',
  'not_member',
  'not_on_team',
  'timed_out',
] as const;
export type TransferRefusalReason = (typeof TRANSFER_REFUSAL_REASONS)[number];

/**
 * Who a ticket can be handed to (the sender's side is decided by `canActOnTicket` with
 * `'transfer'`): someone on **that ticket's team** who can handle it, that is, who could claim
 * it themselves. They have to be in the server, be on the team (`isTicketTeamMember`, with
 * their roles and their permissions in the channel), see the channel and not be timed out; and
 * not be who already handles it nor who hands it over. `null` if it can be handed to them.
 */
/** The recipient's side when handing a ticket over (`transferRefusalReason`). */
export interface TransferTargetInfo {
  readonly isTeam: boolean;
  readonly seesChannel: boolean;
  readonly timedOut: boolean;
}

export function transferRefusalReason(input: {
  readonly self: string;
  readonly target: string;
  readonly handledBy: string | null;
  /** The recipient's side, or `null` if they're not a member of the server. */
  readonly targetInfo: TransferTargetInfo | null;
}): TransferRefusalReason | null {
  if (input.target === input.handledBy) return 'already_handling';
  if (input.target === input.self) return 'self';
  const target = input.targetInfo;
  if (target === null) return 'not_member';
  // A support role added to the panel after the ticket was opened carries no overwrite in its
  // channel: it's on the team, but doesn't see it. Handing it over would give it to someone who
  // can't read it.
  if (!target.isTeam || !target.seesChannel) return 'not_on_team';
  if (target.timedOut) return 'timed_out';
  return null;
}

/**
 * Which buttons each person is shown in the ticket welcome, in order. It's the same as what
 * `canActOnTicket` decides, for painting: adding and removing people go apart (in the team
 * menu).
 */
export function ticketButtons(input: {
  readonly status: TicketStatus;
  readonly isTeam: boolean;
  readonly isOpener: boolean;
  readonly handledByMe: boolean;
  readonly timedOut: boolean;
}): ('claim' | 'close' | 'reopen' | 'delete')[] {
  const actions: ('claim' | 'close' | 'reopen' | 'delete')[] = [
    'claim',
    'close',
    'reopen',
    'delete',
  ];
  return actions.filter((action) => {
    // Claiming what you already handle changes nothing.
    if (action === 'claim' && input.handledByMe) return false;
    return canActOnTicket({ ...input, action }) === 'yes';
  });
}
