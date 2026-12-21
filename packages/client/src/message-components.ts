/**
 * A bot's message components (Klang 0.0.27, U4 and U5; docs/08, "Componentes de bots"; docs/02,
 * "Componentes de mensajes"), shared by the web and the phone (docs/19, M1-N): what's pure about
 * painting them (where a picture loads from, how a gallery is laid out, which nodes a message
 * shows, what a select starts with and when it can be sent, the text a v2 message reads as in a
 * preview) and pressing one. Each app paints them its own way.
 *
 * Pressing goes the way of a command (interactions.ts): the controls wait in the same frame,
 * `POST /api/v1/interactions` with `kind: 'component'` and the tab's nonce, and the rest comes
 * through the gateway (`INTERACTION_SUCCESS`, `_DEFERRED`, `_FAILURE`, and the message's own
 * `MESSAGE_UPDATE` or `EPHEMERAL_MESSAGE_UPDATE` when the bot changes it, callback 7). The server
 * checks everything against the stored message (U3): here only what makes the click sensible.
 */
import {
  ComponentType,
  isComponentsV2,
  textDisplayContents,
  type Attachment,
  type CommandApplication,
  type Message,
  type MessageMedia,
  type SelectComponent,
} from '@klang/shared';

import { shownImage } from './embeds.js';
import {
  createInteraction,
  dropComponentClick,
  isEphemeral,
  setComponentClickId,
  startComponentClick,
  useInteractions,
} from './interactions.js';

type WithComponents = Pick<Message, 'flags' | 'components'>;
type MessageComponent = NonNullable<Message['components']>[number];

/** Whether the message is built from components (v2): they're its body, with no text of its own. */
export function isV2Message(message: WithComponents): boolean {
  return isComponentsV2(message.flags) && (message.components?.length ?? 0) > 0;
}

const NO_NODES: readonly MessageComponent[] = [];

/**
 * What a message's components show: the whole tree in a v2 message, only the action rows
 * (buttons and selects) in a v1 one, as Discord does (nothing else is painted in v1).
 */
export function shownComponents(message: WithComponents): readonly MessageComponent[] {
  const components = message.components ?? NO_NODES;
  if (components.length === 0) return NO_NODES;
  return isV2Message(message)
    ? components
    : components.filter((node) => node.type === ComponentType.ACTION_ROW);
}

/**
 * The text a v2 message reads as, outside the conversation (a reply's quote, the pinned, saved
 * and search lists, a notification, a thread's name): its text displays, one per line. `null`
 * when it isn't v2 or has no text (only a gallery, say).
 */
export function componentsText(message: WithComponents): string | null {
  if (!isV2Message(message)) return null;
  const text = textDisplayContents(message.components ?? [])
    .join('\n')
    .trim();
  return text === '' ? null : text;
}

/**
 * Whether a message with no text of its own only has components to show (buttons alone, or a
 * v2 message without text): a preview says "View message" instead of an empty bubble. A v1
 * message with attachments is still "an attachment".
 */
export function onlyComponents(
  message: WithComponents & Pick<Message, 'content' | 'attachments'>,
): boolean {
  return (
    message.content.trim() === '' &&
    (message.components?.length ?? 0) > 0 &&
    componentsText(message) === null &&
    (message.attachments.length === 0 || isV2Message(message))
  );
}

/** Where a thumbnail's or a gallery item's picture comes from. */
export type ResolvedMedia =
  | {
      readonly kind: 'external';
      /** What's loaded: the image proxy's address (`proxyUrl`), or the URL without the proxy. */
      readonly src: string;
      /** The website's own address. */
      readonly url: string;
    }
  | { readonly kind: 'attachment'; readonly attachment: Attachment };

/**
 * A piece of media, resolved: an external image only if Klang shows it (`shownImage`, through the
 * proxy), a file only if it's one of the message's attachments. Anything else, `null`: not painted.
 */
export function resolveMedia(
  media: MessageMedia,
  attachments: readonly Attachment[],
): ResolvedMedia | null {
  if ('attachmentId' in media) {
    const attachment = attachments.find((item) => item.id === media.attachmentId);
    return attachment === undefined ? null : { kind: 'attachment', attachment };
  }
  const src = shownImage(media.url, media.proxyUrl);
  return src === undefined ? null : { kind: 'external', src, url: media.url };
}

/**
 * How many pictures go in each row of a gallery (1 to 10), like Discord's: up to three a row,
 * the first row with the odd one out so the rest stay even.
 */
export function galleryRows(count: number): number[] {
  const layouts: Readonly<Record<number, readonly number[]>> = {
    1: [1],
    2: [2],
    3: [1, 2],
    4: [2, 2],
    5: [2, 3],
    6: [3, 3],
    7: [1, 3, 3],
    8: [2, 3, 3],
    9: [3, 3, 3],
    10: [1, 3, 3, 3],
  };
  const clamped = Math.max(0, Math.min(10, Math.trunc(count)));
  return clamped === 0 ? [] : [...(layouts[clamped] ?? [1])];
}

/** A select's limits: Discord's defaults are one and one. */
export function selectLimits(select: Pick<SelectComponent, 'minValues' | 'maxValues'>): {
  readonly min: number;
  readonly max: number;
} {
  return { min: select.minValues ?? 1, max: select.maxValues ?? 1 };
}

/**
 * Whether choosing in a select sends at once (Discord's way): one value to choose, and it can't
 * be none. Otherwise the values are marked, and closing the list sends them.
 */
export function selectSendsOnChoose(
  select: Pick<SelectComponent, 'minValues' | 'maxValues'>,
): boolean {
  return selectLimits(select).max === 1 && (select.minValues ?? 1) >= 1;
}

/** What a select shows chosen before anyone touches it: its default options, or default values. */
export function selectDefaults(select: SelectComponent): string[] {
  if (select.type === ComponentType.STRING_SELECT) {
    return select.options.filter((option) => option.default === true).map((option) => option.value);
  }
  return (select.defaultValues ?? []).map((value) => value.id);
}

/** Whether these values can be sent: between its limits, and not what it already showed. */
export function canSubmitSelect(
  select: SelectComponent,
  values: readonly string[],
  before: readonly string[],
): boolean {
  const { min, max } = selectLimits(select);
  if (values.length < min || values.length > max) return false;
  if (values.length !== before.length) return true;
  const previous = new Set(before);
  return values.some((value) => !previous.has(value));
}

/** Toggling one value in a multiple select: never beyond its maximum. */
export function toggleValue(values: readonly string[], value: string, max: number): string[] {
  if (values.includes(value)) return values.filter((item) => item !== value);
  if (values.length >= max) return [...values];
  return [...values, value];
}

/** Who answers a message's components: its bot (or its application's webhook). */
function answeringApplication(message: Message): CommandApplication | null {
  if (message.webhook) {
    return {
      id: message.applicationId ?? message.webhook.id,
      name: message.webhook.name,
      iconUrl: message.webhook.avatarUrl,
    };
  }
  if (message.author === null) return null;
  return {
    id: message.applicationId ?? message.author.id,
    name: message.author.displayName,
    iconUrl: message.author.avatarUrl,
  };
}

/**
 * Presses a button or sends a select's values (Discord's `MESSAGE_COMPONENT`). The message's
 * controls wait at once, before the request; if the API says no, they're back and `onError` says
 * why (each app its way: the web a toast, the phone an alert). A press while another one of the
 * same message waits is ignored: the controls are off by then.
 */
export function pressComponent(input: {
  readonly message: Message;
  readonly customId: string;
  readonly componentType: 2 | 3 | 5 | 6 | 7 | 8;
  readonly values?: readonly string[];
  /** The interaction's nonce, made by the app (a v4 UUID, as a message's). */
  readonly nonce: string;
  readonly onError: (error: unknown) => void;
}): void {
  const { message, customId, componentType, values, nonce, onError } = input;
  if (useInteractions.getState().clicks[message.id]?.phase === 'sending') return;
  startComponentClick({
    nonce,
    messageId: message.id,
    channelId: message.channelId,
    customId,
    application: answeringApplication(message),
  });
  createInteraction({
    kind: 'component',
    channelId: message.channelId,
    messageId: message.id,
    ...(isEphemeral(message) ? { ephemeral: true } : {}),
    customId,
    componentType,
    ...(values === undefined ? {} : { values: [...values] }),
    nonce,
  }).then(
    ({ id }) => {
      setComponentClickId(nonce, id);
    },
    (error: unknown) => {
      dropComponentClick(nonce);
      onError(error);
    },
  );
}
