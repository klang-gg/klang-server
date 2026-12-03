/**
 * The AutoMod on a message's path (docs/02, AutoMod): checking it when it's sent or
 * edited and, if it triggers, stopping it and alerting.
 *
 * Latency rules (this is on the path of every message). With the cache warm this waits for nothing: the rules are
 * already compiled in memory (cache.ts), who's who comes from the channel access already
 * resolved, and the check is one pass over the text. The only thing that may ask Postgres
 * is a Klang invite (is it from this server?), and only if the message has one and the
 * server has the rule.
 *
 * What a rule does when it triggers (the alert in its channel and the audit log row) goes
 * **after** responding, in the background: the writer sees the "not sent" as fast as a
 * normal message.
 */
import { and, eq, inArray, ne, schema } from '@klang/db';
import { GatewayEvent } from '@klang/protocol';
import {
  ErrorCode,
  AUTOMOD_MATCH_MAX_LENGTH,
  Permission,
  generate,
  has,
  checkWithAutomod,
  componentTexts,
  type CompiledAutomod,
  type CreatePoll,
  type AutomodBlock,
  type AutomodMatch,
  type AutomodSource,
  type MessageComponent,
  type MessageWebhook,
  type RichEmbed,
} from '@klang/shared';
import type { FastifyBaseLogger } from 'fastify';

import { db } from '../db.js';
import { ApiError } from '../errors.js';
import { publishToGuild } from '../gateway.js';
import { messageForEvent } from '../messages.js';
import type { ChannelAccess } from '../permissions.js';
import { inBackground } from '../send-message.js';
import { audit } from '../servers.js';
import { announceAutomodExecution } from '../services/automod.js';
import { timeoutMember } from '../timeout.js';

import { automodCache } from './cache.js';

/**
 * The rules that apply to this user in this channel, or `null` if none does: outside a
 * server, and to the owner and the administrators (like Discord; the owner has every
 * permission, `ADMINISTRATOR` included). Without the cache warm, the promise of loading
 * them: the caller launches it early (at the same time as the rate limit) and waits for it
 * right before checking.
 */
export function automodFor(
  access: ChannelAccess,
): CompiledAutomod | Promise<CompiledAutomod> | null {
  if (access.guildType !== 'server') return null;
  if (has(access.permissions, Permission.ADMINISTRATOR)) return null;
  const automod = automodCache.get(access.guildId);
  // If the caller leaves early (the rate limit), the failure mustn't be left without anyone waiting for it.
  if (automod instanceof Promise) automod.catch(() => undefined);
  return automod;
}

/**
 * Everything a message says, for AutoMod: its text, a poll's question and answers, and its
 * embeds' texts (a webhook's or a bot's) and, from 0.0.27, a bot's components (text displays,
 * labels, options, placeholders and alt texts: `componentTexts`). They reach the whole channel
 * just like the text: before, a poll skipped every rule (docs/09, the 0.0.22 review). With only
 * text, the text as is.
 */
export function messageTextForAutomod(message: {
  readonly content: string;
  readonly poll?: CreatePoll | undefined;
  readonly richEmbeds?: readonly RichEmbed[] | undefined;
  readonly components?: readonly MessageComponent[] | null | undefined;
}): string {
  const { content, poll, richEmbeds = [] } = message;
  const components = message.components ?? [];
  if (poll === undefined && richEmbeds.length === 0 && components.length === 0) return content;
  const parts = [content];
  if (poll !== undefined) parts.push(poll.question, ...poll.answers.map((answer) => answer.text));
  for (const embed of richEmbeds) {
    parts.push(embed.title ?? '', embed.description ?? '', embed.author?.name ?? '');
    parts.push(embed.footer?.text ?? '');
    for (const field of embed.fields ?? []) parts.push(field.name, field.value);
  }
  if (components.length > 0) parts.push(...componentTexts(components));
  return parts.filter((part) => part !== '').join('\n');
}

/**
 * Checks a message. If any rule blocks it, throws the `4020` with the rule
 * (`details.automod`); if it only alerts, lets it through. What the triggered rules do
 * (alerts and audit log) goes out in the background.
 */
export async function enforceAutomod(input: {
  readonly automod: CompiledAutomod | Promise<CompiledAutomod> | null;
  readonly access: ChannelAccess;
  /** `null` for an incoming webhook's message, which carries `webhook` (docs/02). */
  readonly authorId: bigint | null;
  readonly webhook?: MessageWebhook | undefined;
  readonly content: string;
  /** When editing, the message being edited (it goes in the audit log). */
  readonly editingId?: bigint | undefined;
  /**
   * What's checked: a message (the usual) or a voice channel's status (docs/05, voice channel
   * status). A status only goes through the keyword rules: it's plain text, without clickable links
   * or notifying mentions, so the others have nothing to check.
   */
  readonly origin?: AutomodSource | undefined;
  readonly log: FastifyBaseLogger;
}): Promise<void> {
  if (input.automod === null) return;
  const loaded = input.automod instanceof Promise ? await input.automod : input.automod;
  const origin = input.origin ?? 'message';
  const automod =
    origin === 'voice_status'
      ? { ...loaded, rules: loaded.rules.filter((rule) => rule.type === 'keyword') }
      : loaded;
  if (automod.rules.length === 0) return;

  const { access } = input;
  // A thread goes by its channel's exemptions (and its category's), like its permissions.
  const where = access.parent ?? access.channel;
  let triggered = checkWithAutomod(automod, input.content, {
    channelId: where.id.toString(),
    parentId: where.parentId?.toString() ?? null,
    roleIds: access.member.roles.map((role) => role.id),
  });
  if (triggered.length === 0) return;

  // Klang invites only count if any of them isn't from this server.
  if (triggered.some((c) => c.klangInviteCodes !== undefined)) {
    triggered = await withoutOwnInvites(triggered, access.guildId);
    if (triggered.length === 0) return;
  }

  const blocking = triggered.find((c) => c.rule.actions.some((a) => a.type === 'block')) ?? null;
  const context = {
    guildId: access.guildId,
    channelId: access.channel.id,
    authorId: input.authorId,
    webhook: input.webhook ?? null,
    content: input.content,
    editingId: input.editingId ?? null,
    blocked: blocking !== null,
    origin,
  };
  setImmediate(() => {
    applyActions(triggered, blocking, context, input.log);
  });

  if (blocking !== null) {
    const { rule } = blocking;
    const details: AutomodBlock = {
      ruleId: rule.id,
      ruleName: rule.name,
      ruleType: rule.type,
      ...(rule.type === 'mention_spam' ? { maxMentions: rule.maxMentions } : {}),
    };
    throw new ApiError(ErrorCode.AUTOMOD_BLOCKED, 403, { automod: details });
  }
}

/**
 * Checks a nickname (docs/02, nicknames). Like a voice channel's status, it only goes
 * through the **keyword** rules: it's a name, without clickable links or notifying
 * mentions. And of what the rules do, only **block** (the `4020` with the rule, and the
 * block in the audit log with the nickname in `changes.nickname`): alerting in a channel and
 * timing out are for what's written in a channel, and a nickname isn't in any. For the same
 * reason, channel exemptions don't count; role ones do, with the setter's roles.
 *
 * The owner and `ADMINISTRATOR` aren't checked, as with messages. What's checked is who
 * sets it: an exempt moderator can set it on someone else.
 */
export async function checkNicknameWithAutomod(input: {
  readonly guildId: bigint;
  /** The setter's permissions in the server (they tell whether they're an administrator). */
  readonly permissions: bigint;
  readonly actorId: bigint;
  readonly roleIds: readonly string[];
  /** Whose nickname it is: it goes in the audit log. */
  readonly targetId: bigint;
  readonly nickname: string;
  readonly log: FastifyBaseLogger;
}): Promise<void> {
  if (has(input.permissions, Permission.ADMINISTRATOR)) return;
  const loaded = await automodCache.get(input.guildId);
  const rules = loaded.rules.filter((rule) => rule.type === 'keyword');
  if (rules.length === 0) return;

  // Without a channel: no channel exemption matches an empty one.
  const triggered = checkWithAutomod({ ...loaded, rules }, input.nickname, {
    channelId: '',
    parentId: null,
    roleIds: input.roleIds,
  });
  const blocking = triggered.find((c) => c.rule.actions.some((a) => a.type === 'block'));
  if (blocking === undefined) return;

  const { rule } = blocking;
  setImmediate(() => {
    inBackground(input.log, 'record the AutoMod block', () =>
      audit({
        guildId: input.guildId,
        actorId: input.actorId,
        action: 'automod_block',
        targetId: input.targetId,
        // The `changes` keys (`rule`, `nickname`, `before`, `after`) are stored: see the notes.
        changes: {
          rule: { before: null, after: { id: rule.id, name: rule.name, type: rule.type } },
          nickname: { before: null, after: { content: input.nickname, match: blocking.match } },
        },
      }),
    );
  });
  const details: AutomodBlock = {
    ruleId: rule.id,
    ruleName: rule.name,
    ruleType: rule.type,
  };
  throw new ApiError(ErrorCode.AUTOMOD_BLOCKED, 403, { automod: details });
}

/**
 * Removes the Klang invite matches whose codes all belong to this server (an invite to the
 * server itself isn't "to another server"). A code that doesn't exist counts as another's:
 * it may be an expired one from anywhere. One query by `invites`'s primary key, only when
 * needed, and another by the server's for its custom invite (docs/06), which is its own
 * even without Tier 2: it doesn't lead elsewhere.
 */
async function withoutOwnInvites(
  triggered: readonly AutomodMatch[],
  guildId: bigint,
): Promise<AutomodMatch[]> {
  const codes = [...new Set(triggered.flatMap((c) => c.klangInviteCodes ?? []))];
  const [invites, [server]] = await Promise.all([
    db
      .select({ code: schema.invites.code })
      .from(schema.invites)
      .where(and(inArray(schema.invites.code, codes), eq(schema.invites.guildId, guildId)))
      .limit(codes.length),
    db
      .select({ customCode: schema.guilds.customInviteCode })
      .from(schema.guilds)
      .where(eq(schema.guilds.id, guildId))
      .limit(1),
  ]);
  const own = new Set(invites.map((row) => row.code));
  const customCode = server?.customCode ?? null;
  // The custom invite is written however one likes (`/invite/DBD-ES`): it's compared in lowercase.
  const isOwn = (code: string): boolean =>
    own.has(code) || (customCode !== null && code.toLowerCase() === customCode);
  return triggered.filter(
    (c) => c.klangInviteCodes === undefined || c.klangInviteCodes.some((x) => !isOwn(x)),
  );
}

interface ActionContext {
  readonly guildId: bigint;
  readonly channelId: bigint;
  /** `null`: an incoming webhook sent it (`webhook`). */
  readonly authorId: bigint | null;
  readonly webhook: MessageWebhook | null;
  readonly content: string;
  readonly editingId: bigint | null;
  readonly blocked: boolean;
  readonly origin: AutomodSource;
}

/**
 * What each triggered rule does, except blocking (which is the response): alerting in its
 * channel, each one its own; timing out the sender; and, if it was blocked, the audit log
 * row.
 */
function applyActions(
  triggered: readonly AutomodMatch[],
  blocking: AutomodMatch | null,
  context: ActionContext,
  log: FastifyBaseLogger,
): void {
  announceToBots(triggered, context, log);
  for (const match of triggered) {
    for (const action of match.rule.actions) {
      switch (action.type) {
        case 'block':
          // The response does it (the 4020): nothing is left here.
          break;
        case 'alert':
          inBackground(
            log,
            'post the AutoMod alert',
            () => postAlert(BigInt(action.channelId), match, context),
            [],
          );
          break;
        case 'timeout': {
          // A webhook isn't a member: there's nobody to time out (docs/02, incoming webhooks).
          const userId = context.authorId;
          if (userId === null) break;
          // Timing out the sender (docs/02, AutoMod): the same code as the timeout route,
          // with its event, its rebuilt view and its audit log row, without checking the
          // hierarchy (the system does it). It doesn't reach the owner and the
          // administrators: the AutoMod doesn't check them (`automodFor`). The time, outside:
          // a retry sets the same one.
          const until = new Date(Date.now() + action.durationSeconds * 1000);
          inBackground(log, 'time out by the AutoMod', () =>
            timeoutMember({
              guildId: context.guildId,
              userId,
              until,
              actorId: userId,
              rule: {
                id: match.rule.id,
                name: match.rule.name,
                type: match.rule.type,
              },
            }),
          );
          break;
        }
        default:
          unhandledAction(action);
      }
    }
  }

  if (blocking !== null) {
    inBackground(log, 'record the AutoMod block', () =>
      audit({
        guildId: context.guildId,
        actorId: context.authorId,
        action: 'automod_block',
        targetId: context.channelId,
        // The `changes` keys (`rule`, `message`, `status`, `before`, `after`, `edited`)
        // are stored: see the notes.
        changes: {
          rule: {
            before: null,
            after: {
              id: blocking.rule.id,
              name: blocking.rule.name,
              type: blocking.rule.type,
            },
          },
          // What was stopped goes in `message` or, if it was a voice channel's status, in
          // `status`: that way the audit log knows which sentence to show, and an older entry
          // reads the same.
          [context.origin === 'voice_status' ? 'status' : 'message']: {
            before: null,
            after: {
              content: context.content,
              match: blocking.match,
              edited: context.editingId?.toString() ?? null,
            },
          },
          // An incoming webhook's message has no actor: which webhook it was.
          ...(context.webhook === null
            ? {}
            : {
                webhook: {
                  before: null,
                  after: { id: context.webhook.id, name: context.webhook.name },
                },
              }),
        },
      }),
    );
  }
}

/**
 * Each action of the rules that fired, to the server's bots that can manage it (0.0.27, U12:
 * Discord's `AUTO_MODERATION_ACTION_EXECUTION`), in the background like the rest. Only what a
 * person wrote in a message: a webhook has no user for the event, and Discord has no voice
 * channel status. Which bots, and whether there are any, is asked only now, when a rule fired.
 */
function announceToBots(
  triggered: readonly AutomodMatch[],
  context: ActionContext,
  log: FastifyBaseLogger,
): void {
  const userId = context.authorId;
  if (userId === null || context.origin !== 'message' || triggered.length === 0) return;
  inBackground(
    log,
    'tell the bots about AutoMod',
    async () => {
      for (const match of triggered) {
        for (const action of match.rule.actions) {
          await announceAutomodExecution({
            guildId: context.guildId.toString(),
            channelId: context.channelId.toString(),
            userId: userId.toString(),
            ruleId: match.rule.id,
            ruleType: match.rule.type,
            action,
            content: context.content,
            match: match.match.slice(0, AUTOMOD_MATCH_MAX_LENGTH),
          });
        }
      }
      // No retries: a second try would tell the bots twice.
    },
    [],
  );
}

/**
 * An action the `switch` doesn't know how to do. With `never`, a new action in
 * `automodActionSchema` doesn't compile until it has its `case`.
 */
function unhandledAction(action: never): void {
  throw new Error(`AutoMod: unhandled action ${JSON.stringify(action)}`);
}

/**
 * The alert in the alerts channel: an `automod_alert` message written by the sender, with
 * their text and without mentions that count (it notifies nobody). If the channel no longer
 * belongs to this server or is a category, it isn't written. Indexes: `channels`'s key.
 */
async function postAlert(
  alertsChannel: bigint,
  match: AutomodMatch,
  context: ActionContext,
): Promise<void> {
  const c = schema.channels;
  const m = schema.messages;
  const alert = {
    ruleId: match.rule.id,
    ruleName: match.rule.name,
    ruleType: match.rule.type,
    channelId: context.channelId.toString(),
    blocked: context.blocked,
    match: match.match === '' ? null : match.match.slice(0, AUTOMOD_MATCH_MAX_LENGTH),
    ...(context.origin === 'voice_status' ? { source: 'voice_status' as const } : {}),
  };
  // Two queries and not one: it goes in the background, nobody waits for it, and that way it's Drizzle end to end.
  const [channel] = await db
    .select({ id: c.id })
    .from(c)
    .where(
      and(
        eq(c.id, alertsChannel),
        eq(c.guildId, context.guildId),
        ne(c.type, 'category'),
        ne(c.type, 'thread'),
      ),
    )
    .limit(1);
  if (!channel) return;

  const [row] = await db
    .insert(m)
    .values({
      id: generate(),
      channelId: alertsChannel,
      guildId: context.guildId,
      authorId: context.authorId,
      type: 'automod_alert',
      content: context.content,
      automod: alert,
      // From a webhook: the alert carries who it says it's from, like its message would.
      ...(context.webhook === null
        ? {}
        : {
            webhookId: BigInt(context.webhook.id),
            webhookAuthor: { name: context.webhook.name, avatarUrl: context.webhook.avatarUrl },
          }),
    })
    .returning();
  if (!row) return;
  await publishToGuild(
    context.guildId,
    GatewayEvent.MESSAGE_CREATE,
    await messageForEvent(row, context.authorId ?? 0n),
  );
}
