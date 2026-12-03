/**
 * Message components and modals at the edge of `/api/v10` (Klang 0.0.27, U2; docs/12, 14.3):
 * what a bot sends (snake_case, compatible ids, `attachment://filename`) to Klang's input form
 * (camelCase, internal ids, `{ attachmentFilename }`), validated by `@klang/shared`'s schemas; and
 * a stored tree back to Discord's shape. The limits and the rules live in `@klang/shared`
 * (components.ts, modals.ts): this only renames, translates ids and maps the errors' paths back to
 * the bot's field names, so a `50035` points at `components.0.components.1.custom_id`.
 *
 * - `componentsFromApi(raw, { v2 })`: a message's `components` (create, edit, the callback's
 *   message, a follow-up). Files stay `{ attachmentFilename }` until U7 (or an edit) resolves them
 *   with `resolveComponentAttachments` (@klang/shared).
 * - `modalFromApi(raw)`: the callback 9's `data`.
 * - `toApiComponents(stored, { attachments })`: the components of a message for a bot.
 * - `toApiModalSubmitComponents(modal, fields)`: the `data.components` of a `MODAL_SUBMIT`.
 */
import {
  assignComponentIds,
  componentFlagIssues,
  componentsInputSchema,
  ComponentType,
  modalSchema,
  type Attachment,
  type ComponentEmoji,
  type InputComponent,
  type MessageComponent,
  type MessageMedia,
  type Modal,
  type ModalComponent,
  type SelectDefaultValue,
  type SubmittedModalField,
} from '@klang/shared';

import type { FieldIssue } from './errors.js';
import {
  compatId,
  internalIdString,
  roleIdFromApi,
  roleIdToApi,
  textIdsToCompat,
  textIdsToInternal,
  type GuildIdContext,
} from './ids.js';

/** Discord's reference to a file of the same request. */
export const ATTACHMENT_URL_PREFIX = 'attachment://';

/** A component in Discord's shape, as it goes out to a bot. */
export type ApiComponent = { type: number } & Record<string, unknown>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `custom_id` → `customId`. */
function camelKey(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_whole, letter: string) => letter.toUpperCase());
}

/**
 * A path segment of Klang's input form → the bot's field: `customId` → `custom_id`, and a file
 * (`attachmentFilename`) or an attachment → `url`, where the bot wrote it.
 */
function snakeKey(key: string): string {
  if (key === 'attachmentFilename' || key === 'attachmentId') return 'url';
  return key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

/** Issues from Klang's schemas, with their paths in the bot's names. */
function toApiIssues(issues: readonly FieldIssue[], prefix: readonly PropertyKey[]): FieldIssue[] {
  return issues.map((issue) => ({
    ...issue,
    path: [...prefix, ...issue.path.map((key) => (typeof key === 'string' ? snakeKey(key) : key))],
  }));
}

/**
 * A bot's components (or modal) as Klang's input form, **before** validating: keys to camelCase,
 * `null` dropped (Discord treats it as "not sent": `accent_color: null`, `description: null`),
 * each piece of media to `{ url }` or `{ attachmentFilename }` (what Discord fills in on the way
 * out, `proxy_url`, `width`… is dropped), and the ids of emojis and default values to text (some
 * libraries send them as numbers). Whatever isn't the right shape is left for the schema to
 * refuse.
 */
export function normalizeApiComponents(raw: unknown): unknown {
  return normalize(raw, null);
}

function normalize(value: unknown, parentKey: string | null): unknown {
  if (Array.isArray(value)) return value.map((item) => normalize(item, parentKey));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === null) continue;
    const name = camelKey(key);
    if ((name === 'media' || name === 'file') && isPlainObject(item)) {
      out[name] = normalizeMedia(item);
    } else if (
      name === 'id' &&
      (parentKey === 'emoji' || parentKey === 'defaultValues') &&
      typeof item === 'number'
    ) {
      out[name] = Number.isSafeInteger(item) ? String(item) : item;
    } else {
      out[name] = normalize(item, name);
    }
  }
  return out;
}

function normalizeMedia(media: Record<string, unknown>): Record<string, unknown> {
  const url = media['url'];
  if (typeof url === 'string' && url.startsWith(ATTACHMENT_URL_PREFIX)) {
    return { attachmentFilename: url.slice(ATTACHMENT_URL_PREFIX.length) };
  }
  return url === undefined ? {} : { url };
}

// --- Ids, both ways -------------------------------------------------------------------------

interface IdMaps {
  /** A custom emoji's id. */
  readonly emoji: (id: string) => string;
  /** A default value's id (a role one with `@everyone` → the guild, when there's a context). */
  readonly defaultValue: (value: SelectDefaultValue) => string;
  /** A text display's text (its mentions). */
  readonly text: (text: string) => string;
}

function inbound(context: GuildIdContext | undefined): IdMaps {
  return {
    emoji: (id) => internalIdString(id) ?? id,
    defaultValue: (value) =>
      (value.type === 'role' && context !== undefined
        ? roleIdFromApi(context, value.id)
        : internalIdString(value.id)) ?? value.id,
    text: textIdsToInternal,
  };
}

function outbound(context: GuildIdContext | undefined): IdMaps {
  return {
    emoji: (id) => compatId(id),
    defaultValue: (value) =>
      value.type === 'role' && context !== undefined
        ? roleIdToApi(context, value.id)
        : compatId(value.id),
    text: textIdsToCompat,
  };
}

/** The same tree with its ids translated by `maps` (camelCase form, either way). */
function translateIds<T>(node: T, maps: IdMaps): T {
  if (Array.isArray(node)) return node.map((item: unknown) => translateIds(item, maps)) as T;
  if (!isPlainObject(node)) return node;
  const out: Record<string, unknown> = { ...node };
  const emoji = node['emoji'];
  if (isPlainObject(emoji) && typeof emoji['id'] === 'string') {
    out['emoji'] = { ...emoji, id: maps.emoji(emoji['id']) };
  }
  const defaults = node['defaultValues'];
  if (Array.isArray(defaults)) {
    out['defaultValues'] = (defaults as SelectDefaultValue[]).map((value) => ({
      ...value,
      id: maps.defaultValue(value),
    }));
  }
  if (node['type'] === ComponentType.TEXT_DISPLAY && typeof node['content'] === 'string') {
    out['content'] = maps.text(node['content']);
  }
  for (const key of ['components', 'options', 'accessory', 'component'] as const) {
    const child = node[key];
    if (child !== undefined) out[key] = translateIds(child, maps);
  }
  return out as T;
}

// --- In: a message's components -----------------------------------------------------------------

export interface ComponentsFromApiOptions {
  /**
   * The flag the message will have: `true` with `IS_COMPONENTS_V2`, `false` without. Unknown (an
   * edit without `flags`): leave it out, and check `componentFlagIssues` with the message's.
   */
  readonly v2?: boolean | undefined;
  /** In a server: for a role default value that names `@everyone` (the guild's id). */
  readonly context?: GuildIdContext | undefined;
  /** Where the list is in the body, for the errors' paths. By default `['components']`. */
  readonly path?: readonly PropertyKey[] | undefined;
}

export type ComponentsFromApiResult =
  | { readonly ok: true; readonly components: InputComponent[] }
  | { readonly ok: false; readonly issues: FieldIssue[] };

/**
 * A message's `components` from a bot, in Klang's input form: validated (every rule of
 * `componentsInputSchema` and, when `v2` is known, `componentFlagIssues`), ids internal, every
 * component with its `id` (`assignComponentIds`). Files stay `{ attachmentFilename }`: resolve them
 * with `resolveComponentAttachments` before storing. On failure, the issues with the bot's paths
 * (`components.0.custom_id`), for `invalidFormBody`.
 */
export function componentsFromApi(
  raw: unknown,
  options: ComponentsFromApiOptions = {},
): ComponentsFromApiResult {
  const prefix = options.path ?? ['components'];
  const parsed = componentsInputSchema.safeParse(normalizeApiComponents(raw), {
    reportInput: true,
  });
  if (!parsed.success) return { ok: false, issues: toApiIssues(parsed.error.issues, prefix) };
  if (options.v2 !== undefined) {
    const flagIssues = componentFlagIssues(parsed.data, options.v2);
    if (flagIssues.length > 0) {
      return {
        ok: false,
        issues: toApiIssues(
          flagIssues.map((issue) => ({ ...issue, code: 'custom' })),
          prefix,
        ),
      };
    }
  }
  const translated = translateIds(parsed.data, inbound(options.context));
  return { ok: true, components: assignComponentIds(translated) };
}

// --- In: a modal ------------------------------------------------------------------------------

export type ModalFromApiResult =
  | { readonly ok: true; readonly modal: Modal }
  | { readonly ok: false; readonly issues: FieldIssue[] };

/**
 * The callback 9's `data` (`{ custom_id, title, components }`) as Klang keeps it: validated
 * (`modalSchema`: labels, text displays, Discord's older action rows turned into labels; file
 * upload, radio groups and checkboxes refused), ids internal and every component with its `id`.
 * `path` is where `data` is in the body, for the errors (by default `['data']`).
 */
export function modalFromApi(
  raw: unknown,
  options: { readonly context?: GuildIdContext; readonly path?: readonly PropertyKey[] } = {},
): ModalFromApiResult {
  const parsed = modalSchema.safeParse(normalizeApiComponents(raw), { reportInput: true });
  if (!parsed.success) {
    return { ok: false, issues: toApiIssues(parsed.error.issues, options.path ?? ['data']) };
  }
  const components = translateIds(parsed.data.components, inbound(options.context));
  return { ok: true, modal: { ...parsed.data, components: assignComponentIds(components) } };
}

// --- Out: a message's components ----------------------------------------------------------------

export interface ToApiComponentsOptions {
  /** The message's attachments: a file component's name and size, and each file's URL. */
  readonly attachments?: readonly Attachment[] | undefined;
  /** In a server: a role default value that is `@everyone` goes out as the guild's id. */
  readonly context?: GuildIdContext | undefined;
}

/**
 * A message's components as a bot reads them (REST and the gateway): snake_case, compatible ids,
 * every component with its `id`. A piece of media is Discord's unfurled media item: an external
 * image with its `proxy_url` (the image proxy, when the API added it); a file with the
 * attachment's URL, size, type and compatible `attachment_id`.
 */
export function toApiComponents(
  components: readonly MessageComponent[],
  options: ToApiComponentsOptions = {},
): ApiComponent[] {
  const attachments = new Map((options.attachments ?? []).map((item) => [item.id, item]));
  const translated = translateIds(components, outbound(options.context));
  return translated.map((component) => toApiComponent(component, attachments));
}

type AnyComponent = Record<string, unknown> & { type: number };

function toApiComponent(node: unknown, attachments: ReadonlyMap<string, Attachment>): ApiComponent {
  const component = node as AnyComponent;
  const out: ApiComponent = { type: component.type };
  for (const [key, value] of Object.entries(component)) {
    if (key === 'type' || value === undefined) continue;
    switch (key) {
      case 'components':
        out['components'] = (value as unknown[]).map((child) => toApiComponent(child, attachments));
        break;
      case 'accessory':
      case 'component':
        out[key] = toApiComponent(value, attachments);
        break;
      case 'emoji':
        out['emoji'] = toApiEmoji(value as ComponentEmoji);
        break;
      case 'options':
        out['options'] = (value as Record<string, unknown>[]).map((option) => {
          const { emoji, ...rest } = option;
          return emoji === undefined
            ? rest
            : { ...rest, emoji: toApiEmoji(emoji as ComponentEmoji) };
        });
        break;
      case 'media':
        out['media'] = toApiMedia(value as MessageMedia, attachments);
        break;
      case 'file': {
        const media = value as MessageMedia;
        out['file'] = toApiMedia(media, attachments);
        const attachment =
          'attachmentId' in media ? attachments.get(media.attachmentId) : undefined;
        if (attachment !== undefined) {
          out['name'] = attachment.filename;
          out['size'] = attachment.sizeBytes;
        }
        break;
      }
      case 'items':
        out['items'] = (value as Record<string, unknown>[]).map((item) => {
          const { media, ...rest } = item;
          return { ...rest, media: toApiMedia(media as MessageMedia, attachments) };
        });
        break;
      case 'fromActionRow':
        // Klang's own mark on a modal's label: never goes out.
        break;
      default:
        out[snakeKey(key)] = value;
    }
  }
  return out;
}

function toApiEmoji(emoji: ComponentEmoji): Record<string, unknown> {
  const out: Record<string, unknown> = { id: emoji.id ?? null, name: emoji.name ?? null };
  if (emoji.animated !== undefined) out['animated'] = emoji.animated;
  return out;
}

/** Discord's unfurled media item: what it fills in from what Klang knows. */
function toApiMedia(
  media: MessageMedia,
  attachments: ReadonlyMap<string, Attachment>,
): Record<string, unknown> {
  if ('url' in media) {
    return media.proxyUrl === undefined
      ? { url: media.url }
      : { url: media.url, proxy_url: media.proxyUrl };
  }
  const attachment = attachments.get(media.attachmentId);
  if (attachment === undefined) return { url: '', attachment_id: compatId(media.attachmentId) };
  const out: Record<string, unknown> = {
    url: attachment.url,
    proxy_url: attachment.url,
    content_type: attachment.contentType,
    attachment_id: compatId(attachment.id),
  };
  if (attachment.width !== null) out['width'] = attachment.width;
  if (attachment.height !== null) out['height'] = attachment.height;
  return out;
}

// --- Out: a modal sent back -----------------------------------------------------------------------

/**
 * The `data.components` of a `MODAL_SUBMIT` as Discord sends it: each label with its component and
 * what was written (`value`) or chosen (`values`, compatible ids for people, roles and channels),
 * each text display with only its type and `id`. A label Klang made from Discord's older form
 * (`fromActionRow`) goes back as that form, an action row with the text input, for libraries that
 * only know it. `fields` are the checked values (U3), by `customId`; a field not sent goes empty.
 */
export function toApiModalSubmitComponents(
  components: readonly ModalComponent[],
  fields: readonly SubmittedModalField[],
  options: {
    readonly context?: GuildIdContext;
    /** The roles among a mentionable select's values (`@everyone` goes out as the guild). */
    readonly roleIds?: ReadonlySet<string>;
  } = {},
): ApiComponent[] {
  const byCustomId = new Map(fields.map((field) => [field.customId, field]));
  const maps = outbound(options.context);
  const roleIds = options.roleIds ?? new Set<string>();
  return components.map((component): ApiComponent => {
    if (component.type === ComponentType.TEXT_DISPLAY) {
      return { type: component.type, id: component.id };
    }
    const child = component.component;
    const field = byCustomId.get(child.customId);
    const answer: ApiComponent = { type: child.type, id: child.id, custom_id: child.customId };
    if (child.type === ComponentType.TEXT_INPUT) {
      answer['value'] = typeof field?.value === 'string' ? field.value : '';
    } else if (child.type === ComponentType.RADIO_GROUP) {
      // The option chosen, or `null` (Discord's `?string`).
      answer['value'] = typeof field?.value === 'string' ? field.value : null;
    } else if (child.type === ComponentType.CHECKBOX) {
      answer['value'] = field?.value === true;
    } else if (child.type === ComponentType.CHECKBOX_GROUP) {
      answer['values'] = field?.values ?? [];
    } else if (child.type === ComponentType.FILE_UPLOAD) {
      // The files' ids, as in `resolved.attachments`.
      answer['values'] = (field?.values ?? []).map((id) => compatId(id));
    } else {
      const values = field?.values ?? [];
      answer['values'] =
        child.type === ComponentType.STRING_SELECT
          ? values
          : values.map((id) => {
              const kind =
                child.type === ComponentType.ROLE_SELECT ||
                (child.type === ComponentType.MENTIONABLE_SELECT && roleIds.has(id))
                  ? 'role'
                  : 'user';
              return maps.defaultValue({ id, type: kind });
            });
    }
    if (component.fromActionRow === true) {
      return { type: ComponentType.ACTION_ROW, id: component.id, components: [answer] };
    }
    return { type: component.type, id: component.id, component: answer };
  });
}
