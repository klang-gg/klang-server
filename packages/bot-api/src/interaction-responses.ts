/**
 * Answering an interaction (Klang 0.0.26, U6; docs/12, 6.4 and 12.4): the callback a bot sends
 * (`POST /interactions/{id}/{token}/callback`, or the body of its answer to an HTTP delivery, U5)
 * in Klang's terms, the suggestions of an autocomplete in the person's language, and what
 * `?with_response=true` gives back.
 *
 * Klang answers **4** (a message), **5** ("thinking…", the message comes later by `PATCH
 * …/messages/@original`), **8** (the suggestions, only to an autocomplete) and, from 0.0.27,
 * **6** and **7** (a component's message: acknowledged, or edited) and **9** (a modal), each where
 * Discord takes it (`callbackTypesFor`). **1** (`PONG`) only answers an HTTP `PING`, which never
 * has a record (U5); **10** and **12** don't apply: a type that doesn't fit the interaction is
 * Discord's `50035` on `type`, as Discord answers.
 */
import {
  COMMAND_LIMITS,
  DISCORD_LOCALES,
  localized,
  type DiscordLocale,
  type Language,
  type Localizations,
  type Modal,
} from '@klang/shared';
import type {
  APIMessage,
  RESTPostAPIInteractionCallbackWithResponseResult,
} from 'discord-api-types/v10';
import { z } from 'zod';

import { modalFromApi } from './components.js';
import { invalidFormBody, type ApiErrorResponse } from './errors.js';
import { compatId } from './ids.js';
import {
  editMessageBodySchema,
  interactionMessageBodySchema,
  parseApiInput,
  type InteractionMessageInput,
  type MessageInput,
} from './schemas.js';

/** Discord's callback types (`InteractionResponseType`). */
export const ApiInteractionCallbackType = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
  DEFERRED_UPDATE_MESSAGE: 6,
  UPDATE_MESSAGE: 7,
  APPLICATION_COMMAND_AUTOCOMPLETE_RESULT: 8,
  MODAL: 9,
  PREMIUM_REQUIRED: 10,
  LAUNCH_ACTIVITY: 12,
} as const;

/** A suggestion as the bot wrote it: its name, its translations and its value. */
export interface AutocompleteChoiceInput {
  readonly name: string;
  readonly nameLocalizations: Localizations | null;
  readonly value: string | number;
}

/** A callback Klang answers, in its terms. */
export type InteractionCallback =
  | { readonly type: 4; readonly message: InteractionMessageInput }
  | { readonly type: 5; readonly ephemeral: boolean }
  /** 0.0.27: a component's (or its modal's) "got it": the message stays as it is. */
  | { readonly type: 6 }
  /**
   * 0.0.27: the component's message, edited (what isn't sent stays, as in a `PATCH`): the
   * rules that depend on the message's `IS_COMPONENTS_V2` are the caller's, with its flag.
   */
  | { readonly type: 7; readonly edit: MessageInput }
  | { readonly type: 8; readonly choices: readonly AutocompleteChoiceInput[] }
  /** 0.0.27: a modal, checked and with internal ids (`modalFromApi`). */
  | { readonly type: 9; readonly modal: Modal };

/** The interaction types Klang delivers: a command, a component, an autocomplete and a modal. */
export type DeliveredInteractionType = 2 | 3 | 4 | 5;

const KNOWN_LOCALES: ReadonlySet<string> = new Set(DISCORD_LOCALES);

/**
 * A suggestion (Discord's `APIApplicationCommandOptionChoice`): a name of 1-100 characters, its
 * translations (locales Discord doesn't have are dropped, not refused: the person never reads
 * them) and a value, text of up to 100 characters or a number.
 */
const choiceSchema = z
  .object({
    name: z.string().min(1).max(100),
    name_localizations: z.record(z.string(), z.string().max(100).nullable()).nullish(),
    value: z.union([z.string().max(100), z.number()]),
  })
  .transform((choice): AutocompleteChoiceInput => {
    const translations: Localizations = {};
    for (const [locale, text] of Object.entries(choice.name_localizations ?? {})) {
      if (text !== null && text !== '' && KNOWN_LOCALES.has(locale)) {
        translations[locale as DiscordLocale] = text;
      }
    }
    return {
      name: choice.name,
      nameLocalizations: Object.keys(translations).length === 0 ? null : translations,
      value: choice.value,
    };
  });

const callbackTypeSchema = z.object({ type: z.int() });
const messageCallbackSchema = z.object({ data: interactionMessageBodySchema });
const deferredCallbackSchema = z.object({
  data: z.object({ flags: z.int().min(0).nullish() }).nullish(),
});
const autocompleteCallbackSchema = z.object({
  data: z.object({ choices: z.array(choiceSchema).max(COMMAND_LIMITS.choices) }),
});

const updateCallbackSchema = z.object({ data: editMessageBodySchema.nullish() });
const modalCallbackSchema = z.object({ data: z.unknown() });

/**
 * The callback types each interaction takes in Klang, as Discord: a command, 4, 5 and 9 (a
 * modal); a component, those and 6 and 7 (its message); an autocomplete, 8; a modal sent, 4 and 5,
 * and 6 and 7 too if the modal came from a component (`fromComponent`: there's a message to
 * update). A modal never opens another modal.
 */
export function callbackTypesFor(
  interactionType: DeliveredInteractionType,
  options: { readonly fromComponent?: boolean } = {},
): readonly number[] {
  switch (interactionType) {
    case 2:
      return [4, 5, 9];
    case 3:
      return [4, 5, 6, 7, 9];
    case 4:
      return [8];
    case 5:
      return options.fromComponent === true ? [4, 5, 6, 7] : [4, 5];
  }
}

/**
 * A callback's body checked against the interaction it answers (2, a command; 3, a component; 4,
 * an autocomplete; 5, a modal sent; `fromComponent` for a modal opened by a component): the
 * callback in Klang's terms, or Discord's `50035` (a type that doesn't fit, a missing or wrong
 * field). Whether a message has anything to show is the caller's (`50006`).
 */
export function parseInteractionCallback(
  body: unknown,
  interactionType: DeliveredInteractionType,
  options: { readonly fromComponent?: boolean } = {},
): { ok: true; data: InteractionCallback } | { ok: false; error: ApiErrorResponse } {
  const base = parseApiInput(callbackTypeSchema, body);
  if (!base.ok) return base;
  const allowed = callbackTypesFor(interactionType, options);
  const type = base.data.type;
  if (!allowed.includes(type)) {
    return {
      ok: false,
      error: invalidFormBody([
        {
          path: ['type'],
          code: 'invalid_value',
          message: `Value must be one of {${allowed.join(', ')}}.`,
        },
      ]),
    };
  }
  if (type === ApiInteractionCallbackType.CHANNEL_MESSAGE_WITH_SOURCE) {
    const parsed = parseApiInput(messageCallbackSchema, body);
    return parsed.ok ? { ok: true, data: { type: 4, message: parsed.data.data } } : parsed;
  }
  if (type === ApiInteractionCallbackType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE) {
    const parsed = parseApiInput(deferredCallbackSchema, body);
    if (!parsed.ok) return parsed;
    const flags = parsed.data.data?.flags ?? 0;
    return { ok: true, data: { type: 5, ephemeral: (flags & (1 << 6)) !== 0 } };
  }
  if (type === ApiInteractionCallbackType.DEFERRED_UPDATE_MESSAGE) {
    return { ok: true, data: { type: 6 } };
  }
  if (type === ApiInteractionCallbackType.UPDATE_MESSAGE) {
    const parsed = parseApiInput(updateCallbackSchema, body);
    if (!parsed.ok) return parsed;
    const edit: MessageInput = parsed.data.data ?? {
      content: null,
      embeds: null,
      allowedMentions: null,
      flags: null,
      components: null,
    };
    return { ok: true, data: { type: 7, edit } };
  }
  if (type === ApiInteractionCallbackType.MODAL) {
    const parsed = parseApiInput(modalCallbackSchema, body);
    if (!parsed.ok) return parsed;
    const modal = modalFromApi(parsed.data.data, { path: ['data'] });
    return modal.ok
      ? { ok: true, data: { type: 9, modal: modal.modal } }
      : { ok: false, error: invalidFormBody(modal.issues) };
  }
  const parsed = parseApiInput(autocompleteCallbackSchema, body);
  return parsed.ok ? { ok: true, data: { type: 8, choices: parsed.data.data.choices } } : parsed;
}

/**
 * The suggestions as the person reads them (`INTERACTION_AUTOCOMPLETE_RESULT`): each name in
 * their language (`name_localizations`, the same rule as the commands' names), or the plain one.
 */
export function localizeChoices(
  choices: readonly AutocompleteChoiceInput[],
  language: Language | undefined,
): { name: string; value: string | number }[] {
  return choices.map((choice) => ({
    name:
      language === undefined
        ? choice.name
        : localized(choice.name, choice.nameLocalizations, language),
    value: choice.value,
  }));
}

/** What a callback did, for `?with_response=true`. */
export interface CallbackOutcome {
  /** The interaction, internal id. */
  readonly id: string;
  /** 2, a command; 3, a component; 4, an autocomplete; 5, a modal sent. */
  readonly interactionType: DeliveredInteractionType;
  readonly callbackType: 4 | 5 | 6 | 7 | 8 | 9;
  /** The message it created (4) or updated (7), already in Discord's shape. */
  readonly message: APIMessage | null;
  readonly ephemeral: boolean;
}

/**
 * Discord's interaction callback response (`?with_response=true`): the interaction, with the
 * message it created and whether it's loading ("thinking…") or ephemeral, and the resource (the
 * message, for a 4). A "thinking…" has no message in Klang until it's edited (only the person
 * sees it, docs/03), so it goes without `response_message_id`.
 */
export function toApiCallbackResponse(
  outcome: CallbackOutcome,
): RESTPostAPIInteractionCallbackWithResponseResult {
  const interaction: RESTPostAPIInteractionCallbackWithResponseResult['interaction'] = {
    id: compatId(outcome.id),
    type: outcome.interactionType,
  };
  if (outcome.callbackType !== 8 && outcome.callbackType !== 9) {
    interaction.response_message_loading = outcome.callbackType === 5;
    interaction.response_message_ephemeral = outcome.ephemeral;
  }
  if (outcome.message !== null) interaction.response_message_id = outcome.message.id;
  const result: RESTPostAPIInteractionCallbackWithResponseResult = { interaction };
  result.resource = { type: outcome.callbackType };
  if (outcome.message !== null) result.resource.message = outcome.message;
  return result;
}
