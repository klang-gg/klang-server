/**
 * A bot's edit of one of its messages, as the message will be (Klang 0.0.27, U3; docs/02,
 * "Componentes de mensajes"): what `PATCH /channels/{id}/messages/{id}`, `PATCH
 * /webhooks/{app}/{token}/messages/{id|@original}` and the callback 7 (`UPDATE_MESSAGE`) share.
 * What isn't sent stays; the rules are Discord's:
 *
 * - `IS_COMPONENTS_V2` can be turned on, never off (`50035` on `flags`);
 * - with it, the message has no `content` nor embeds (what it keeps counts too);
 * - the components are checked against the flag the message will have (an edit without `flags`:
 *   the message's own) and their `attachment://name` against the message's files: the ones it
 *   keeps (Discord's `attachments`) and the ones uploaded with the edit (U7);
 * - something must be left to show: text, embeds, components or files (`50006`);
 * - `SUPPRESS_EMBEDS` can be turned on, never off (`suppressesEmbeds`).
 */
import { EMPTY_MESSAGE_RESPONSE, invalidFormBody, type MessageInput } from '@klang/bot-api';
import {
  embedsSuppressed,
  isComponentsV2,
  mapComponentMedia,
  type Message,
  type MessageComponent,
  type StoredComponent,
} from '@klang/shared';

import type { AttachmentChanges } from '../messages.js';
import { storedComponentsFor, type EditMessageInput } from '../services/messages.js';

import { BotApiResponseError } from './plugin.js';

/**
 * Components as a message hands them out, back to what's stored: an external image's `proxyUrl`
 * is added when handing out and never stored.
 */
export function storedFormOf(components: readonly MessageComponent[]): StoredComponent[] {
  return mapComponentMedia(components, (media) =>
    typeof media['url'] === 'string' ? { url: media['url'] } : media,
  );
}

function refuse(path: string, message: string): never {
  throw new BotApiResponseError(invalidFormBody([{ path: [path], code: 'custom', message }]));
}

/**
 * The edit, whole, from the message as it is now (`current`, as its author reads it) and what the
 * bot sent: what `editMessageAs` (or the ephemeral rewrite) takes. Throws Discord's answer when it
 * doesn't fit.
 */
export function editedMessage(
  current: Message,
  input: MessageInput,
  /** Its files (U7): the ones that stay and the new ones. Without it, all of them stay. */
  attachments?: AttachmentChanges,
): EditMessageInput {
  const keep = attachments?.keep ?? null;
  const files = [
    ...(keep === null
      ? current.attachments
      : current.attachments.filter((file) => keep.includes(BigInt(file.id)))),
    ...(attachments?.add?.files ?? []),
  ];
  const wasV2 = isComponentsV2(current.flags);
  if (wasV2 && input.flags !== null && !isComponentsV2(input.flags)) {
    refuse('flags', 'The IS_COMPONENTS_V2 flag can’t be removed from a message.');
  }
  const v2 = wasV2 || (input.flags !== null && isComponentsV2(input.flags));
  const content = input.content ?? current.content;
  const embeds = input.embeds ?? current.richEmbeds ?? [];
  if (v2) {
    if (content.trim() !== '') refuse('content', 'Not allowed with the IS_COMPONENTS_V2 flag.');
    if (embeds.length > 0) refuse('embeds', 'Not allowed with the IS_COMPONENTS_V2 flag.');
  }
  const components =
    input.components === null
      ? storedFormOf(current.components ?? [])
      : storedComponentsFor(input.components, { v2, files });
  // Turning v2 on keeps the components it had: they must fit v2 too (action rows do).
  if (input.components === null && v2 && !wasV2 && components.length === 0) {
    refuse('components', 'A message with the IS_COMPONENTS_V2 flag needs components.');
  }
  if (
    content.trim() === '' &&
    embeds.length === 0 &&
    components.length === 0 &&
    files.length === 0
  ) {
    throw new BotApiResponseError(EMPTY_MESSAGE_RESPONSE);
  }
  return {
    content,
    allowedMentions: input.allowedMentions,
    ...(input.embeds === null ? {} : { richEmbeds: input.embeds }),
    components,
    ...(v2 && !wasV2 ? { componentsV2: true } : {}),
    ...(suppressesEmbeds(current, input) ? { suppressEmbeds: true } : {}),
    ...(attachments === undefined ? {} : { attachments }),
  };
}

/**
 * Whether an edit turns `SUPPRESS_EMBEDS` on (discord.js `message.suppressEmbeds()`, discord.py
 * `edit(suppress=True)`): the link previews go, as with a person's "Remove previews". Like a
 * person's, it's one way: `flags` without the bit doesn't bring them back (they're deleted), and
 * the message keeps the flag.
 */
export function suppressesEmbeds(current: Message, input: MessageInput): boolean {
  return input.flags !== null && embedsSuppressed(input.flags) && !embedsSuppressed(current.flags);
}

/**
 * An edit that only sends `flags` (discord.js `message.suppressEmbeds()`, discord.py
 * `edit(suppress=…)`), read from the body as it came, before any conversion. That's what Discord
 * lets a bot send for someone else's message (with `MANAGE_MESSAGES`), and on its own one it
 * isn't an edit of its text: it isn't marked as edited.
 */
export function isFlagsOnlyEdit(body: unknown, files: number): boolean {
  if (files > 0 || typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  const fields = body as Record<string, unknown>;
  if (fields['flags'] === undefined || fields['flags'] === null) return false;
  return Object.keys(fields).every((key) => key === 'flags' || key === 'allowed_mentions');
}
