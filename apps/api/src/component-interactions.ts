/**
 * Pressing a bot's component and sending its modal (Klang 0.0.27, U3; docs/12, 12.4; docs/04,
 * "Componentes de bots"): `POST /api/v1/interactions` with `kind: 'component'` (Discord's
 * `MESSAGE_COMPONENT`, 3) and `kind: 'modal_submit'` (`MODAL_SUBMIT`, 5). Both end where a command
 * does: the record and the delivery (`deliverInteraction`, by the bot's gateway or its URL), the
 * 3-second deadline and the events to the person (interaction-responses.ts).
 *
 * **Nothing the client says is trusted.** A press is checked against the stored message (or the
 * ephemeral one in Valkey): the person sees the channel (and isn't timed out, and meets the
 * server's verification level, as when pressing a role panel); the message is alive and that
 * bot's; the bot is live there and sees the channel; the `customId` is in the message and the
 * component isn't disabled; the values are among its options, in number between `minValues` and
 * `maxValues`, and the people, roles and channels they name are ones that person sees there. An
 * ephemeral one is only pressed by the person it belongs to. A modal is only sent by the person
 * it was opened for, against the modal the bot opened (`interaction-modal:{id}`), and once.
 *
 * The path, with warm caches, is a command's: the person's access, the catalogue and the bot's
 * access (memory), the message (one query by its primary key, or Valkey), **one** round trip to
 * Postgres for the person and whatever the values name, the interaction built once, and **one**
 * `MULTI` to Valkey.
 */
import {
  ApiApplicationFlag,
  toApiChannelType,
  toApiComponentInteraction,
  toApiModalSubmitComponents,
  toApiModalSubmitInteraction,
} from '@klang/bot-api';
import {
  ComponentType,
  ErrorCode,
  INTERACTION_RESPONSE_TIMEOUT_MS,
  Permission,
  SELECT_COMPONENT_TYPES,
  accountLanguage,
  checkComponentUse,
  checkModalSubmission,
  generate,
  has,
  isTimedOut,
  type ComponentInteraction,
  type ComponentReferences,
  type LabelChild,
  type Message,
  type ModalSubmitInteraction,
  type SelectComponent,
} from '@klang/shared';
import {
  generateInteractionToken,
  hashInteractionToken,
  interactionKey,
  interactionModalKey,
  interactionModalSchema,
  parseInteractionRecord,
  parseStored,
  type ComponentInteractionRecord,
  type InteractionModal,
  type InteractionRecord,
  type ModalSubmitInteractionRecord,
} from '@klang/shared/server-only';
import type { APIMessage } from 'discord-api-types/v10';
import type { FastifyBaseLogger } from 'fastify';

import { toBotMessage } from './bot-rest/messages.js';
import { dmClosedError } from './dm-privacy.js';
import { ApiError } from './errors.js';
import { liveBot, readEphemeral } from './interaction-responses.js';
import {
  contextOf,
  deliverInteraction,
  envelopeOf,
  placeOf,
  resolveAll,
  resolvedSourceOf,
  type CommandPlace,
  type CreatedInteraction,
  type ReferenceIds,
  type Resolved,
} from './interactions.js';
import { messageForEvent, requireMessage } from './messages.js';
import { checkModalFiles } from './modal-files.js';
import {
  assertVerification,
  channelAccessOrNull,
  missingPermissionError,
  type ChannelAccess,
} from './permissions.js';
import { phase } from './timing.js';
import { valkey } from './valkey.js';

function unknownComponent(): ApiError {
  return new ApiError(ErrorCode.UNKNOWN_COMPONENT, 404);
}

function unknownModal(): ApiError {
  return new ApiError(ErrorCode.UNKNOWN_MODAL, 404);
}

/**
 * The person may act there: not timed out (a timeout leaves only reading), the DM not closed,
 * and the server's verification level (a bot's button can give a role, and a role skips the
 * level: pressing can't be the way around it, as with a role panel; docs/04).
 */
function assertCanAct(access: ChannelAccess): void {
  if (isTimedOut(access.member)) throw missingPermissionError(access.member);
  if (access.dmClosed !== null) throw dmClosedError(access.dmClosed);
  assertVerification(access);
}

/** The bot is live there and sees the channel: its access (else, `null`). */
async function botThere(where: CommandPlace, applicationId: string): Promise<ChannelAccess | null> {
  const [bot, access] = await Promise.all([
    liveBot(applicationId, {
      guildId: where.access.guildId.toString(),
      guildType: where.place === 'guild' ? 'server' : 'dm',
    }),
    channelAccessOrNull(where.access.channel.id, BigInt(applicationId)),
  ]);
  if (bot === null || access === null || !has(access.permissions, Permission.VIEW_CHANNEL)) {
    return null;
  }
  return access;
}

/** The message with the component, as the bot reads it (its own: always with its content). */
function botMessageOf(
  where: CommandPlace,
  applicationId: string,
  message: Message,
): Promise<APIMessage> {
  return toBotMessage(
    {
      botId: BigInt(applicationId),
      flags: ApiApplicationFlag.GATEWAY_MESSAGE_CONTENT,
      channelId: where.access.channel.id,
      private: where.place === 'bot_dm',
    },
    message,
  );
}

/** The ids a select names, all of them, for `resolveAll`. */
function idsToResolve(references: Iterable<ComponentReferences>): ReferenceIds {
  const ids: ReferenceIds = { users: new Set(), roles: new Set(), channels: new Set() };
  for (const reference of references) {
    for (const id of reference.users) ids.users.add(id);
    for (const id of reference.roles) ids.roles.add(id);
    for (const id of reference.mentionables) {
      ids.users.add(id);
      ids.roles.add(id);
    }
    for (const id of reference.channels) ids.channels.add(id);
  }
  return ids;
}

/**
 * Whether every id a select's values name is one the person can name there (a member of the
 * server, or one of the two in the DM; a role of the server; a channel they see, of the select's
 * `channelTypes`), adding each to `used` (what `resolved` carries). `false`: one isn't.
 */
function referencesFit(
  select: SelectComponent,
  references: ComponentReferences,
  resolved: Resolved,
  used: ReferenceIds,
): boolean {
  for (const id of references.users) {
    if (!resolved.users.has(id)) return false;
    used.users.add(id);
  }
  for (const id of references.roles) {
    if (!resolved.roles.has(id)) return false;
    used.roles.add(id);
  }
  for (const id of references.mentionables) {
    if (resolved.users.has(id)) used.users.add(id);
    else if (resolved.roles.has(id)) used.roles.add(id);
    else return false;
  }
  if (references.channels.length > 0) {
    const types =
      select.type === ComponentType.CHANNEL_SELECT ? (select.channelTypes ?? null) : null;
    for (const id of references.channels) {
      const kind = resolved.channels.get(id)?.channel.type;
      if (kind !== 'text' && kind !== 'voice' && kind !== 'category' && kind !== 'thread') {
        return false;
      }
      if (types !== null && !(types as readonly number[]).includes(toApiChannelType(kind))) {
        return false;
      }
      used.channels.add(id);
    }
  }
  return true;
}

/** The message a component is on: an ephemeral one of this person, or a stored one of a bot. */
async function componentMessage(
  body: ComponentInteraction,
  userId: bigint,
): Promise<{ applicationId: string; message: Message; ephemeral: boolean }> {
  if (body.ephemeral === true) {
    const stored = await readEphemeral(body.messageId);
    // Only the person it belongs to presses it, and only where it is.
    if (stored?.userId !== userId.toString() || stored.message.channelId !== body.channelId) {
      throw unknownComponent();
    }
    return { applicationId: stored.applicationId, message: stored.message, ephemeral: true };
  }
  let row;
  try {
    row = await requireMessage(BigInt(body.messageId), BigInt(body.channelId));
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) throw unknownComponent();
    throw error;
  }
  if (row.authorId === null || row.components === null) throw unknownComponent();
  const message = await messageForEvent(row, row.authorId);
  return { applicationId: row.authorId.toString(), message, ephemeral: false };
}

/**
 * `kind: 'component'`: a button pressed or a menu chosen. Errors the web gets:
 * - `404 UNKNOWN_CHANNEL` (5002): the channel, as any conversation route;
 * - `404 UNKNOWN_COMPONENT` (5083): the message is gone or isn't a bot's, the bot isn't live
 *   there or doesn't see the channel, the component isn't in the message (or is disabled or a
 *   link), or the ephemeral message isn't theirs;
 * - `403` timed out (4010), a closed DM's reason, or `VERIFICATION_REQUIRED` (4060);
 * - `400 INVALID_COMPONENT_VALUES` (2112), with `details.problem` (`{ code }`).
 */
export async function createComponentInteraction(input: {
  readonly body: ComponentInteraction;
  readonly userId: bigint;
  readonly acceptLanguage: string | null;
  readonly log: FastifyBaseLogger;
}): Promise<CreatedInteraction> {
  const { body, userId } = input;
  const where = await phase('permissions', () => placeOf(BigInt(body.channelId), userId));
  if (where === null) throw unknownComponent();
  assertCanAct(where.access);

  const found = await phase('message', () => componentMessage(body, userId));
  const application = where.catalogue.applications.get(found.applicationId);
  if (application === undefined) throw unknownComponent();
  const botAccess = await botThere(where, application.id);
  if (botAccess === null) throw unknownComponent();

  const check = checkComponentUse(found.message.components ?? [], body);
  if (!check.ok) {
    if (check.reason === 'unknown') throw unknownComponent();
    throw new ApiError(ErrorCode.INVALID_COMPONENT_VALUES, 400, { problem: check.problem });
  }

  const [resolved, apiMessage] = await phase('resolve', () =>
    Promise.all([
      resolveAll({ where, userId, references: idsToResolve([check.references]) }),
      botMessageOf(where, application.id, found.message),
    ]),
  );
  const used: ReferenceIds = { users: new Set(), roles: new Set(), channels: new Set() };
  if (
    check.component.type !== ComponentType.BUTTON &&
    !referencesFit(check.component, check.references, resolved, used)
  ) {
    throw new ApiError(ErrorCode.INVALID_COMPONENT_VALUES, 400, {
      problem: { code: 'unknown_reference' },
    });
  }

  const id = generate().toString();
  const token = generateInteractionToken();
  const now = Date.now();
  const payload = toApiComponentInteraction({
    ...envelopeOf({
      id,
      token,
      applicationId: application.id,
      where,
      resolved,
      botAccess,
      acceptLanguage: input.acceptLanguage,
    }),
    message: apiMessage,
    customId: body.customId,
    componentType: check.component.type,
    values: check.values,
    resolved: resolvedSourceOf(where, resolved, used),
  });
  const record: ComponentInteractionRecord = {
    v: 2,
    id,
    applicationId: application.id,
    type: 3,
    guildId: where.access.guildId.toString(),
    guildType: where.place === 'guild' ? 'server' : 'dm',
    channelId: body.channelId,
    userId: userId.toString(),
    nonce: body.nonce ?? null,
    tokenHash: hashInteractionToken(token),
    delivery: application.interactionsEndpointUrl === null ? 'gateway' : 'http',
    answered: false,
    originalMessageId: null,
    createdAt: now,
    deadline: now + INTERACTION_RESPONSE_TIMEOUT_MS,
    language: accountLanguage(resolved.invoker.locale, input.acceptLanguage),
    messageId: body.messageId,
    ephemeral: found.ephemeral,
    customId: body.customId,
    componentType: check.component.type,
    ...(check.values === undefined ? {} : { values: check.values }),
  };
  const delivered = await phase('deliver', () =>
    deliverInteraction({ record, payload, application, log: input.log }),
  );
  return { id, delivered };
}

// --- Modals --------------------------------------------------------------------------------

/** The modal and the interaction that opened it, if both are still there and it's this person's. */
async function openModal(
  interactionId: string,
  userId: bigint,
): Promise<{ modal: InteractionModal; origin: InteractionRecord }> {
  const [rawModal, rawOrigin] = await valkey.mget(
    interactionModalKey(interactionId),
    interactionKey(interactionId),
  );
  const modal = parseStored(interactionModalSchema, rawModal ?? null);
  const origin = parseInteractionRecord(rawOrigin ?? null);
  // Someone else's modal doesn't exist for them (and isn't spent by their attempt).
  if (modal === null || origin === null || modal.userId !== userId.toString()) {
    throw unknownModal();
  }
  return { modal, origin };
}

/** The message of the component that opened the modal, if it's still there (else, `null`). */
async function originMessage(origin: InteractionRecord): Promise<Message | null> {
  if (origin.type !== 3) return null;
  if (origin.ephemeral) return (await readEphemeral(origin.messageId))?.message ?? null;
  try {
    const row = await requireMessage(BigInt(origin.messageId), BigInt(origin.channelId));
    return await messageForEvent(row, BigInt(origin.applicationId));
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/**
 * `kind: 'modal_submit'`: a modal sent. Errors the web gets:
 * - `404 UNKNOWN_MODAL` (5084): the bot never opened it for them, it was already sent, its 15
 *   minutes are over, or the bot is no longer live there or doesn't see the channel;
 * - `404 UNKNOWN_CHANNEL`, `403` timed out, a closed DM, `VERIFICATION_REQUIRED`: as a press;
 * - `400 INVALID_MODAL_FIELDS` (2113), with `details.problem` (`{ code, customId }`): a field
 *   doesn't fit (the modal stays open: it can be fixed and sent again).
 */
export async function createModalSubmitInteraction(input: {
  readonly body: ModalSubmitInteraction;
  readonly userId: bigint;
  readonly acceptLanguage: string | null;
  readonly log: FastifyBaseLogger;
}): Promise<CreatedInteraction> {
  const { body, userId } = input;
  const { modal, origin } = await phase('modal', () => openModal(body.interactionId, userId));
  const where = await phase('permissions', () => placeOf(BigInt(origin.channelId), userId));
  if (where === null) throw unknownModal();
  assertCanAct(where.access);
  const application = where.catalogue.applications.get(modal.applicationId);
  if (application === undefined) throw unknownModal();
  const botAccess = await botThere(where, application.id);
  if (botAccess === null) throw unknownModal();

  const check = checkModalSubmission(modal.components, body.fields);
  if (!check.ok)
    throw new ApiError(ErrorCode.INVALID_MODAL_FIELDS, 400, { problem: check.problem });

  const selects = new Map<string, SelectComponent>();
  for (const component of modal.components) {
    if (component.type === ComponentType.LABEL && isSelect(component.component)) {
      selects.set(component.component.customId, component.component);
    }
  }
  const references = new Map(
    [...check.references].map(([customId, { type, ids }]) => [customId, idsOfType(type, ids)]),
  );
  const [resolved, message, attachments] = await phase('resolve', () =>
    Promise.all([
      resolveAll({ where, userId, references: idsToResolve(references.values()) }),
      originMessage(origin),
      checkModalFiles({
        files: check.files,
        userId,
        guildId: where.access.guildId,
        canAttach: has(where.access.permissions, Permission.ATTACH_FILES),
      }),
    ]),
  );

  const used: ReferenceIds = { users: new Set(), roles: new Set(), channels: new Set() };
  for (const [customId, reference] of references) {
    const select = selects.get(customId);
    if (select === undefined || !referencesFit(select, reference, resolved, used)) {
      throw new ApiError(ErrorCode.INVALID_MODAL_FIELDS, 400, {
        problem: { code: 'unknown_reference', customId },
      });
    }
  }
  const apiMessage = message === null ? null : await botMessageOf(where, application.id, message);

  // A modal is sent once: whoever takes it last finds nothing (two tabs, a double click).
  if ((await valkey.getdel(interactionModalKey(body.interactionId))) === null) {
    throw unknownModal();
  }

  const id = generate().toString();
  const token = generateInteractionToken();
  const now = Date.now();
  const context = where.place === 'guild' ? contextOf(where) : undefined;
  const payload = toApiModalSubmitInteraction({
    ...envelopeOf({
      id,
      token,
      applicationId: application.id,
      where,
      resolved,
      botAccess,
      acceptLanguage: input.acceptLanguage,
    }),
    customId: modal.customId,
    components: toApiModalSubmitComponents(modal.components, check.fields, {
      ...(context === undefined ? {} : { context }),
      roleIds: used.roles,
    }),
    resolved: { ...resolvedSourceOf(where, resolved, used), attachments },
    message: apiMessage,
  });
  const record: ModalSubmitInteractionRecord = {
    v: 2,
    id,
    applicationId: application.id,
    type: 5,
    guildId: where.access.guildId.toString(),
    guildType: where.place === 'guild' ? 'server' : 'dm',
    channelId: origin.channelId,
    userId: userId.toString(),
    nonce: body.nonce ?? null,
    tokenHash: hashInteractionToken(token),
    delivery: application.interactionsEndpointUrl === null ? 'gateway' : 'http',
    answered: false,
    originalMessageId: null,
    createdAt: now,
    deadline: now + INTERACTION_RESPONSE_TIMEOUT_MS,
    language: accountLanguage(resolved.invoker.locale, input.acceptLanguage),
    modalInteractionId: origin.id,
    // A component's message that's gone can't be updated (6 and 7 aren't offered then).
    messageId: message === null ? null : message.id,
    customId: modal.customId,
    fields: check.fields,
  };
  const delivered = await phase('deliver', () =>
    deliverInteraction({ record, payload, application, log: input.log }),
  );
  return { id, delivered };
}

/** A label's select (not a text input nor one of the fields of 0.0.28). */
function isSelect(component: LabelChild): component is SelectComponent {
  return (SELECT_COMPONENT_TYPES as readonly number[]).includes(component.type);
}

/** A modal select's values as references of its kind. */
function idsOfType(type: number, ids: readonly string[]): ComponentReferences {
  const none = { users: [], roles: [], mentionables: [], channels: [] };
  switch (type) {
    case ComponentType.USER_SELECT:
      return { ...none, users: ids };
    case ComponentType.ROLE_SELECT:
      return { ...none, roles: ids };
    case ComponentType.MENTIONABLE_SELECT:
      return { ...none, mentionables: ids };
    case ComponentType.CHANNEL_SELECT:
      return { ...none, channels: ids };
    default:
      return none;
  }
}
