/**
 * Message components (Klang 0.0.27, U2; docs/02, "Componentes de mensajes"; docs/12, 14.3):
 * Discord's buttons, select menus and the "v2" layout components, with Discord's type numbers and
 * limits, in camelCase like the rest of the database. Only bots and an application's webhooks send
 * them; people never do.
 *
 * Three forms of the same tree, which differ only in how a piece of media is referenced:
 *
 * - **input** (`componentsInputSchema`): what `@klang/bot-api` hands over after reading a bot's
 *   body. Media is an external `https` URL (`{ url }`) or a file of the same request that hasn't
 *   been uploaded yet (`{ attachmentFilename }`, Discord's `attachment://filename`).
 * - **stored** (`StoredComponent`, `messages.components`): the same with every file resolved to
 *   the message's attachment (`{ attachmentId }`, internal id) by `resolveComponentAttachments`.
 * - **handed out** (`Message.components`): the stored one, plus `proxyUrl` on each external
 *   image, which the API adds when it hands the message out (never stored), like rich embeds.
 *
 * All the ids inside are internal: `defaultValues` of the user, role, mentionable and channel
 * selects, a custom emoji's id and an attachment. The compatible ones live only at the edge of
 * `/api/v10` (`@klang/bot-api`, components.ts).
 *
 * Every limit is a named constant (`COMPONENT_LIMITS`), taken from Discord's documentation
 * (`developers/components/reference.mdx`, CC BY-SA; docs/12, 1.4), never from its servers.
 */
import { z } from 'zod';

import { isBrowserImageUrl } from './image-proxy.js';
import { MessageFlag } from './links.js';
import { snowflakeSchema } from './user.js';

/** Discord's component types (`ComponentType`), with its numbers. */
export const ComponentType = {
  ACTION_ROW: 1,
  BUTTON: 2,
  STRING_SELECT: 3,
  TEXT_INPUT: 4,
  USER_SELECT: 5,
  ROLE_SELECT: 6,
  MENTIONABLE_SELECT: 7,
  CHANNEL_SELECT: 8,
  SECTION: 9,
  TEXT_DISPLAY: 10,
  THUMBNAIL: 11,
  MEDIA_GALLERY: 12,
  FILE: 13,
  SEPARATOR: 14,
  CONTAINER: 17,
  LABEL: 18,
  FILE_UPLOAD: 19,
  RADIO_GROUP: 21,
  CHECKBOX_GROUP: 22,
  CHECKBOX: 23,
} as const;

/** The five select menus: in a message's action row or in a modal's label. */
export const SELECT_COMPONENT_TYPES = [3, 5, 6, 7, 8] as const;
export type SelectComponentType = (typeof SELECT_COMPONENT_TYPES)[number];

/** Discord's button styles. 6 (premium, a purchase) doesn't exist in Klang: refused. */
export const ButtonStyle = {
  PRIMARY: 1,
  SECONDARY: 2,
  SUCCESS: 3,
  DANGER: 4,
  LINK: 5,
  PREMIUM: 6,
} as const;

/** A separator's padding: small or large. */
export const SeparatorSpacing = { SMALL: 1, LARGE: 2 } as const;

/**
 * Discord's channel types a channel select can filter by (`channel_types`): its numbers, kept as
 * they are (the web maps them to Klang's types when it lists the channels).
 */
export const COMPONENT_CHANNEL_TYPES = [0, 1, 2, 3, 4, 5, 10, 11, 12, 13, 14, 15, 16] as const;

/** Discord's limits (`developers/components/reference.mdx`). */
export const COMPONENT_LIMITS = {
  /** `custom_id` of a button, a select, a text input and a modal: 1 to 100. */
  customIdLength: 100,
  /** The optional numeric `id`: a 32-bit integer; `0` means "none" (one is assigned). */
  componentIdMax: 2_147_483_647,
  /** A message without `IS_COMPONENTS_V2`: up to 5 action rows, and only action rows. */
  actionRows: 5,
  /** An action row: up to 5 buttons, or exactly one select. */
  buttonsPerRow: 5,
  /** With `IS_COMPONENTS_V2`: every component counts, the nested ones too. */
  totalComponentsV2: 40,
  buttonLabelLength: 80,
  linkUrlLength: 512,
  selectOptions: 25,
  selectPlaceholderLength: 150,
  /** `min_values` 0-25 and `max_values` 1-25; the default values too. */
  selectValues: 25,
  optionLabelLength: 100,
  optionValueLength: 100,
  optionDescriptionLength: 100,
  /** The text of a text display, and of all of them in one message or modal together. */
  textDisplayLength: 4000,
  /** A section: 1 to 3 text displays beside its accessory. */
  sectionTexts: 3,
  /** Alt text of a thumbnail or a gallery item. */
  mediaDescriptionLength: 1024,
  /** A media gallery: 1 to 10 items. */
  galleryItems: 10,
  /** A media URL; the image proxy's limit too (`isBrowserImageUrl`). */
  mediaUrlLength: 2048,
  /** A file name in `attachment://filename`. */
  attachmentFilenameLength: 255,
  accentColorMax: 0xffffff,
  /** An emoji's name: a custom one's (2-32) or a Unicode one, which can be several code points. */
  emojiNameLength: 64,
} as const;

/** Whether a message's flags carry `MessageFlag.IS_COMPONENTS_V2` (`1 << 15`, Discord's number). */
export function isComponentsV2(flags: number): boolean {
  return (flags & MessageFlag.IS_COMPONENTS_V2) !== 0;
}

/**
 * The modal-only fields (Klang 0.0.28, U7: file upload, radio group, checkbox group and checkbox),
 * with a message a developer understands when one turns up in a message.
 */
const MODAL_ONLY_TYPES: Readonly<Record<number, string>> = {
  [ComponentType.FILE_UPLOAD]: 'File uploads only go in modals, inside a label.',
  [ComponentType.RADIO_GROUP]: 'Radio groups only go in modals, inside a label.',
  [ComponentType.CHECKBOX_GROUP]: 'Checkbox groups only go in modals, inside a label.',
  [ComponentType.CHECKBOX]: 'Checkboxes only go in modals, inside a label.',
};

/**
 * The message for a component that doesn't fit where it is: only for modals, only for messages, or
 * unknown. Used as the `error` of each discriminated union.
 */
export function misplacedComponentMessage(where: string, input: unknown): string {
  const type =
    typeof input === 'object' && input !== null ? (input as { type?: unknown }).type : undefined;
  if (typeof type !== 'number') return 'A component needs a numeric type.';
  const modalOnly = MODAL_ONLY_TYPES[type];
  if (modalOnly !== undefined) return modalOnly;
  if (type === ComponentType.TEXT_INPUT) return 'Text inputs only go in modals.';
  if (type === ComponentType.LABEL) return 'Labels only go in modals.';
  return `Component type ${String(type)} can’t go in ${where}.`;
}

/** A custom emoji's id or a Unicode emoji's name, at least one; as Discord's partial emoji. */
export const componentEmojiSchema = z
  .object({
    id: snowflakeSchema.optional(),
    name: z.string().min(1).max(COMPONENT_LIMITS.emojiNameLength).optional(),
    animated: z.boolean().optional(),
  })
  .refine((emoji) => emoji.id !== undefined || emoji.name !== undefined, {
    message: 'An emoji needs an id or a name.',
  });
export type ComponentEmoji = z.infer<typeof componentEmojiSchema>;

/** `custom_id`: 1-100 characters, unique in its message (or modal). */
export const customIdSchema = z.string().min(1).max(COMPONENT_LIMITS.customIdLength);

/** The optional numeric `id`: 0 is "none", and the API assigns one (`assignComponentIds`). */
export const componentIdSchema = z.int().min(0).max(COMPONENT_LIMITS.componentIdMax);

/** A link button's URL: `http` or `https`, up to 512 characters (Discord's `discord://` doesn't apply). */
export function isComponentLinkUrl(raw: string): boolean {
  if (raw.length > COMPONENT_LIMITS.linkUrlLength) return false;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

// --- Buttons ------------------------------------------------------------------------------

export const buttonSchema = z
  .object({
    type: z.literal(ComponentType.BUTTON),
    id: componentIdSchema.optional(),
    style: z.literal([1, 2, 3, 4, 5], {
      error: (issue) =>
        issue.input === ButtonStyle.PREMIUM
          ? 'Premium buttons aren’t supported.'
          : 'A button style is 1 to 5.',
    }),
    label: z.string().max(COMPONENT_LIMITS.buttonLabelLength).optional(),
    emoji: componentEmojiSchema.optional(),
    customId: customIdSchema.optional(),
    url: z.string().max(COMPONENT_LIMITS.linkUrlLength).optional(),
    disabled: z.boolean().optional(),
  })
  .superRefine((button, context) => {
    if (button.style === ButtonStyle.LINK) {
      if (button.url === undefined) {
        context.addIssue({ code: 'custom', path: ['url'], message: 'A link button needs a URL.' });
      } else if (!isComponentLinkUrl(button.url)) {
        context.addIssue({ code: 'custom', path: ['url'], message: 'Only http and https links.' });
      }
      if (button.customId !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['customId'],
          message: 'A link button can’t have a custom ID.',
        });
      }
    } else {
      if (button.customId === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['customId'],
          message: 'This button needs a custom ID.',
        });
      }
      if (button.url !== undefined) {
        context.addIssue({
          code: 'custom',
          path: ['url'],
          message: 'Only link buttons have a URL.',
        });
      }
    }
    if ((button.label === undefined || button.label === '') && button.emoji === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['label'],
        message: 'A button needs a label or an emoji.',
      });
    }
  });
export type ButtonComponent = z.infer<typeof buttonSchema>;

// --- Select menus -------------------------------------------------------------------------

export const selectOptionSchema = z.object({
  label: z.string().min(1).max(COMPONENT_LIMITS.optionLabelLength),
  value: z.string().min(1).max(COMPONENT_LIMITS.optionValueLength),
  description: z.string().max(COMPONENT_LIMITS.optionDescriptionLength).optional(),
  emoji: componentEmojiSchema.optional(),
  default: z.boolean().optional(),
});
export type SelectOption = z.infer<typeof selectOptionSchema>;

/** A default value of a user, role, mentionable or channel select: an internal id and its kind. */
export const selectDefaultValueSchema = z.object({
  id: snowflakeSchema,
  type: z.enum(['user', 'role', 'channel']),
});
export type SelectDefaultValue = z.infer<typeof selectDefaultValueSchema>;

/** Which kinds of default value each auto-populated select takes. */
const DEFAULT_VALUE_KINDS: Readonly<Record<5 | 6 | 7 | 8, readonly SelectDefaultValue['type'][]>> =
  {
    5: ['user'],
    6: ['role'],
    7: ['user', 'role'],
    8: ['channel'],
  };

const selectCount = z.int().min(0).max(COMPONENT_LIMITS.selectValues);

/** Where a select is: a message's action row, or a modal's label (with `required`, no `disabled`). */
type SelectPlace = 'message' | 'modal';

function selectFields() {
  return {
    id: componentIdSchema.optional(),
    customId: customIdSchema,
    placeholder: z.string().max(COMPONENT_LIMITS.selectPlaceholderLength).optional(),
    minValues: selectCount.optional(),
    maxValues: selectCount.min(1).optional(),
    /** Only read in a modal (Discord's default: `true`); a message ignores it. */
    required: z.boolean().optional(),
    disabled: z.boolean().optional(),
  };
}

interface SelectCommon {
  readonly minValues?: number | undefined;
  readonly maxValues?: number | undefined;
  readonly required?: boolean | undefined;
  readonly disabled?: boolean | undefined;
}

/** The rules every select shares: min ≤ max, and in a modal, `required` against `minValues`. */
function checkSelect(select: SelectCommon, place: SelectPlace, context: z.RefinementCtx): void {
  const min = select.minValues ?? 1;
  const max = select.maxValues ?? 1;
  if (min > max) {
    context.addIssue({
      code: 'custom',
      path: ['minValues'],
      message: 'min_values can’t be greater than max_values.',
    });
  }
  if (place === 'modal') {
    if (select.disabled === true) {
      context.addIssue({
        code: 'custom',
        path: ['disabled'],
        message: 'A modal can’t have disabled components.',
      });
    }
    if (select.required !== false && select.minValues === 0) {
      context.addIssue({
        code: 'custom',
        path: ['minValues'],
        message: 'A required select needs min_values of at least 1.',
      });
    }
  }
}

function stringSelectSchema(place: SelectPlace) {
  return z
    .object({
      type: z.literal(ComponentType.STRING_SELECT),
      ...selectFields(),
      options: z.array(selectOptionSchema).min(1).max(COMPONENT_LIMITS.selectOptions),
    })
    .superRefine((select, context) => {
      checkSelect(select, place, context);
      const values = new Set<string>();
      select.options.forEach((option, index) => {
        if (values.has(option.value)) {
          context.addIssue({
            code: 'custom',
            path: ['options', index, 'value'],
            message: 'Option values must be unique.',
          });
        }
        values.add(option.value);
      });
      if ((select.minValues ?? 1) > select.options.length) {
        context.addIssue({
          code: 'custom',
          path: ['minValues'],
          message: 'min_values can’t be greater than the number of options.',
        });
      }
      const defaults = select.options.filter((option) => option.default === true).length;
      if (defaults > (select.maxValues ?? 1)) {
        context.addIssue({
          code: 'custom',
          path: ['options'],
          message: 'More default options than max_values.',
        });
      }
    });
}

function autoSelectSchema<T extends 5 | 6 | 7 | 8>(type: T, place: SelectPlace) {
  return z
    .object({
      type: z.literal(type),
      ...selectFields(),
      defaultValues: z
        .array(selectDefaultValueSchema)
        .max(COMPONENT_LIMITS.selectValues)
        .optional(),
    })
    .superRefine((select, context) => {
      checkSelect(select, place, context);
      checkDefaultValues(type, select, context);
    });
}

function checkDefaultValues(
  type: 5 | 6 | 7 | 8,
  select: SelectCommon & { readonly defaultValues?: readonly SelectDefaultValue[] | undefined },
  context: z.RefinementCtx,
): void {
  const values = select.defaultValues ?? [];
  const kinds = DEFAULT_VALUE_KINDS[type];
  values.forEach((value, index) => {
    if (!kinds.includes(value.type)) {
      context.addIssue({
        code: 'custom',
        path: ['defaultValues', index, 'type'],
        message: `This select only takes ${kinds.join(' or ')} default values.`,
      });
    }
  });
  if (values.length > 0) {
    const min = select.minValues ?? 1;
    const max = select.maxValues ?? 1;
    if (values.length < min || values.length > max) {
      context.addIssue({
        code: 'custom',
        path: ['defaultValues'],
        message: 'The number of default values must be between min_values and max_values.',
      });
    }
  }
}

function channelSelectSchema(place: SelectPlace) {
  return z
    .object({
      type: z.literal(ComponentType.CHANNEL_SELECT),
      ...selectFields(),
      defaultValues: z
        .array(selectDefaultValueSchema)
        .max(COMPONENT_LIMITS.selectValues)
        .optional(),
      channelTypes: z
        .array(z.literal(COMPONENT_CHANNEL_TYPES, { error: 'Not a channel type.' }))
        .max(COMPONENT_CHANNEL_TYPES.length)
        .optional(),
    })
    .superRefine((select, context) => {
      checkSelect(select, place, context);
      checkDefaultValues(ComponentType.CHANNEL_SELECT, select, context);
    });
}

/** The five selects as they go in a message's action row or in a modal's label. */
function selectSchemas(place: SelectPlace) {
  return [
    stringSelectSchema(place),
    autoSelectSchema(ComponentType.USER_SELECT, place),
    autoSelectSchema(ComponentType.ROLE_SELECT, place),
    autoSelectSchema(ComponentType.MENTIONABLE_SELECT, place),
    channelSelectSchema(place),
  ] as const;
}

const messageSelects = selectSchemas('message');
/** The selects of a modal (`required`, never `disabled`), for modals.ts. */
export const modalSelectSchemas = selectSchemas('modal');

export const stringSelectComponentSchema = messageSelects[0];
export type StringSelectComponent = z.infer<typeof stringSelectComponentSchema>;
export type UserSelectComponent = z.infer<(typeof messageSelects)[1]>;
export type RoleSelectComponent = z.infer<(typeof messageSelects)[2]>;
export type MentionableSelectComponent = z.infer<(typeof messageSelects)[3]>;
export type ChannelSelectComponent = z.infer<(typeof messageSelects)[4]>;
export type SelectComponent =
  | StringSelectComponent
  | UserSelectComponent
  | RoleSelectComponent
  | MentionableSelectComponent
  | ChannelSelectComponent;

// --- Action rows and text ---------------------------------------------------------------------

/** What an action row holds in a message: up to 5 buttons, or one select. */
export const actionRowChildSchema = z.discriminatedUnion(
  'type',
  [buttonSchema, ...messageSelects],
  {
    error: (issue) => misplacedComponentMessage('an action row', issue.input),
  },
);
export type ActionRowChild = z.infer<typeof actionRowChildSchema>;

export const actionRowSchema = z
  .object({
    type: z.literal(ComponentType.ACTION_ROW),
    id: componentIdSchema.optional(),
    components: z.array(actionRowChildSchema).min(1).max(COMPONENT_LIMITS.buttonsPerRow),
  })
  .superRefine((row, context) => {
    const selects = row.components.filter((child) => child.type !== ComponentType.BUTTON).length;
    if (selects > 0 && row.components.length > 1) {
      context.addIssue({
        code: 'custom',
        path: ['components'],
        message: 'An action row holds up to 5 buttons or a single select.',
      });
    }
  });
export type ActionRowComponent = z.infer<typeof actionRowSchema>;

/** Markdown text, like a message's `content` (mentions included); 4000 in all, per message. */
export const textDisplaySchema = z.object({
  type: z.literal(ComponentType.TEXT_DISPLAY),
  id: componentIdSchema.optional(),
  content: z.string().min(1).max(COMPONENT_LIMITS.textDisplayLength),
});
export type TextDisplayComponent = z.infer<typeof textDisplaySchema>;

export const separatorSchema = z.object({
  type: z.literal(ComponentType.SEPARATOR),
  id: componentIdSchema.optional(),
  /** Whether a line is drawn (Discord's default: `true`). */
  divider: z.boolean().optional(),
  /** 1 small (the default), 2 large. */
  spacing: z.literal([1, 2]).optional(),
});
export type SeparatorComponent = z.infer<typeof separatorSchema>;

// --- Media --------------------------------------------------------------------------------------

/**
 * An image on another site: `https`, on the Internet, never one of Discord's CDNs
 * (`isBrowserImageUrl`, the image proxy's rule; docs/09). Anything else is refused when it's sent,
 * so a stored one always goes through the proxy when handed out.
 */
export const externalMediaUrlSchema = z
  .string()
  .max(COMPONENT_LIMITS.mediaUrlLength)
  .refine(isBrowserImageUrl, {
    message: 'Must be an https URL on the Internet, or attachment://filename.',
  });

/** An external image as sent (and stored): only its URL. */
export const externalMediaSchema = z.object({ url: externalMediaUrlSchema });

/**
 * An external image as handed out: plus `proxyUrl`, the same image through the image proxy
 * (Discord's `proxy_url`). Never stored: the API adds it when it hands the message out.
 */
export const handedOutExternalMediaSchema = z.object({
  url: z.string(),
  proxyUrl: z.string().optional(),
});

/** A file of the same message, by its attachment (internal id): what `attachment://name` becomes. */
export const attachmentMediaSchema = z.object({ attachmentId: snowflakeSchema });

/**
 * A file of the same request that isn't an attachment yet: Discord's `attachment://filename`
 * without its prefix. Only in the input form: `resolveComponentAttachments` turns it into
 * `{ attachmentId }` once the files are uploaded (U7) or found among the message's attachments.
 */
export const pendingAttachmentMediaSchema = z.object({
  attachmentFilename: z.string().min(1).max(COMPONENT_LIMITS.attachmentFilenameLength),
});

export type ExternalMedia = z.infer<typeof handedOutExternalMediaSchema>;
export type AttachmentMedia = z.infer<typeof attachmentMediaSchema>;
export type PendingAttachmentMedia = z.infer<typeof pendingAttachmentMediaSchema>;

// --- The tree, for one form of media ------------------------------------------------------------

/**
 * The layout components (v2) for one form of media: `media` for a thumbnail and a gallery item (an
 * external image or a file), `fileMedia` for a file component (a file only).
 */
function layoutSchemas<M extends z.ZodType, F extends z.ZodType>(media: M, fileMedia: F) {
  const thumbnail = z.object({
    type: z.literal(ComponentType.THUMBNAIL),
    id: componentIdSchema.optional(),
    media,
    description: z.string().max(COMPONENT_LIMITS.mediaDescriptionLength).optional(),
    spoiler: z.boolean().optional(),
  });
  const gallery = z.object({
    type: z.literal(ComponentType.MEDIA_GALLERY),
    id: componentIdSchema.optional(),
    items: z
      .array(
        z.object({
          media,
          description: z.string().max(COMPONENT_LIMITS.mediaDescriptionLength).optional(),
          spoiler: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(COMPONENT_LIMITS.galleryItems),
  });
  const file = z.object({
    type: z.literal(ComponentType.FILE),
    id: componentIdSchema.optional(),
    file: fileMedia,
    spoiler: z.boolean().optional(),
  });
  const section = z.object({
    type: z.literal(ComponentType.SECTION),
    id: componentIdSchema.optional(),
    components: z.array(textDisplaySchema).min(1).max(COMPONENT_LIMITS.sectionTexts),
    accessory: z.discriminatedUnion('type', [buttonSchema, thumbnail], {
      error: (issue) => misplacedComponentMessage('a section’s accessory', issue.input),
    }),
  });
  const container = z.object({
    type: z.literal(ComponentType.CONTAINER),
    id: componentIdSchema.optional(),
    components: z
      .array(
        z.discriminatedUnion(
          'type',
          [actionRowSchema, textDisplaySchema, section, gallery, separatorSchema, file],
          { error: (issue) => misplacedComponentMessage('a container', issue.input) },
        ),
      )
      .min(1)
      .max(COMPONENT_LIMITS.totalComponentsV2),
    /** RGB as an integer, like Discord; absent: no colour bar. */
    accentColor: z.int().min(0).max(COMPONENT_LIMITS.accentColorMax).optional(),
    spoiler: z.boolean().optional(),
  });
  const topLevel = z.discriminatedUnion(
    'type',
    [actionRowSchema, section, textDisplaySchema, gallery, file, separatorSchema, container],
    { error: (issue) => misplacedComponentMessage('a message', issue.input) },
  );
  const list = z
    .array(topLevel)
    .max(COMPONENT_LIMITS.totalComponentsV2)
    .superRefine((components, context) => {
      checkComponentTree(components, context);
    });
  return { thumbnail, gallery, file, section, container, topLevel, list };
}

const inputMedia = z.union([externalMediaSchema, pendingAttachmentMediaSchema], {
  error: 'Must be an https URL on the Internet, or attachment://filename.',
});
const inputSchemas = layoutSchemas(inputMedia, pendingAttachmentMediaSchema);

/** Stored and handed out: an external image (with `proxyUrl` when handed out) or an attachment. */
const messageMedia = z.union([handedOutExternalMediaSchema, attachmentMediaSchema]);
const messageSchemas = layoutSchemas(messageMedia, attachmentMediaSchema);

/**
 * A message's components as `@klang/bot-api` hands them over (`componentsFromApi`), before the
 * files are resolved: every per-component rule, unique `customId` and `id`, and 4000 characters
 * of text displays in all. **Not** the rules that depend on the flag (`componentFlagIssues`).
 */
export const componentsInputSchema = inputSchemas.list;
export type InputComponent = z.infer<typeof inputSchemas.topLevel>;

/**
 * `messages.components` and `Message.components`: the same rules, with the files resolved to
 * attachments. External media may carry `proxyUrl` only when handed out.
 */
export const messageComponentsSchema = messageSchemas.list;
export type MessageComponent = z.infer<typeof messageSchemas.topLevel>;
/** What `messages.components` keeps (`proxyUrl` never stored). */
export type StoredComponent = MessageComponent;

export type ThumbnailComponent = z.infer<typeof messageSchemas.thumbnail>;
export type MediaGalleryComponent = z.infer<typeof messageSchemas.gallery>;
export type FileComponent = z.infer<typeof messageSchemas.file>;
export type SectionComponent = z.infer<typeof messageSchemas.section>;
export type ContainerComponent = z.infer<typeof messageSchemas.container>;
export type MediaGalleryItem = MediaGalleryComponent['items'][number];
export type MessageMedia = ExternalMedia | AttachmentMedia;

// --- Walking the tree ---------------------------------------------------------------------------

/** Any node of any form: what the walkers below need to know. */
interface AnyNode {
  readonly type: number;
  readonly id?: number | undefined;
  readonly customId?: string | undefined;
  readonly content?: string | undefined;
  readonly components?: readonly AnyNode[] | undefined;
  readonly accessory?: AnyNode | undefined;
  readonly component?: AnyNode | undefined;
}

/** Every component of a tree, depth first, with its path from the list (for errors). */
export function* walkComponents(
  components: readonly AnyNode[],
  path: readonly (string | number)[] = [],
): Generator<{ node: AnyNode; path: (string | number)[] }> {
  for (const [index, node] of components.entries()) {
    const here = [...path, index];
    yield { node, path: here };
    if (node.components !== undefined)
      yield* walkComponents(node.components, [...here, 'components']);
    if (node.accessory !== undefined) yield { node: node.accessory, path: [...here, 'accessory'] };
    if (node.component !== undefined) yield { node: node.component, path: [...here, 'component'] };
  }
}

/** How many components a tree has, the nested ones too (`IS_COMPONENTS_V2`'s 40). */
export function countComponents(components: readonly AnyNode[]): number {
  let count = 0;
  for (const _ of walkComponents(components)) count += 1;
  return count;
}

/**
 * The rules of a whole tree (a message's or a modal's): `customId` and `id` unique, and the text
 * displays' 4000 characters together.
 */
export function checkComponentTree(components: readonly AnyNode[], context: z.RefinementCtx): void {
  const customIds = new Set<string>();
  const ids = new Set<number>();
  let text = 0;
  for (const { node, path } of walkComponents(components)) {
    if (node.customId !== undefined) {
      if (customIds.has(node.customId)) {
        context.addIssue({
          code: 'custom',
          path: [...path, 'customId'],
          message: 'Custom IDs must be unique.',
        });
      }
      customIds.add(node.customId);
    }
    if (node.id !== undefined && node.id !== 0) {
      if (ids.has(node.id)) {
        context.addIssue({ code: 'custom', path: [...path, 'id'], message: 'IDs must be unique.' });
      }
      ids.add(node.id);
    }
    if (node.type === ComponentType.TEXT_DISPLAY) text += node.content?.length ?? 0;
  }
  if (text > COMPONENT_LIMITS.textDisplayLength) {
    context.addIssue({
      code: 'custom',
      path: [],
      message: `Text displays can have up to ${String(COMPONENT_LIMITS.textDisplayLength)} characters in all.`,
    });
  }
}

/** A problem, where (relative to the component list) and what: Zod's issue shape, simplified. */
export interface ComponentIssue {
  readonly path: (string | number)[];
  readonly message: string;
}

/**
 * The rules that depend on the message's `IS_COMPONENTS_V2` (call it with the flag the message
 * will have, on create and on edit): without it, only action rows, up to 5; with it, up to 40
 * components counting the nested ones. Empty: they fit.
 */
export function componentFlagIssues(components: readonly AnyNode[], v2: boolean): ComponentIssue[] {
  const issues: ComponentIssue[] = [];
  if (v2) {
    const total = countComponents(components);
    if (total > COMPONENT_LIMITS.totalComponentsV2) {
      issues.push({
        path: [],
        message: `Up to ${String(COMPONENT_LIMITS.totalComponentsV2)} components in all, the nested ones included.`,
      });
    }
    return issues;
  }
  if (components.length > COMPONENT_LIMITS.actionRows) {
    issues.push({
      path: [],
      message: `Up to ${String(COMPONENT_LIMITS.actionRows)} action rows without the IS_COMPONENTS_V2 flag.`,
    });
  }
  components.forEach((component, index) => {
    if (component.type !== ComponentType.ACTION_ROW) {
      issues.push({
        path: [index, 'type'],
        message: 'Only action rows without the IS_COMPONENTS_V2 flag.',
      });
    }
  });
  return issues;
}

/**
 * The same tree with an `id` on every component, as Discord does: the ones sent are kept, and the
 * rest (missing or `0`) get the next free number, in order, depth first. Call it after
 * validating; the result is what's stored.
 */
export function assignComponentIds<T extends AnyNode>(components: readonly T[]): T[] {
  const used = new Set<number>();
  for (const { node } of walkComponents(components)) {
    if (node.id !== undefined && node.id !== 0) used.add(node.id);
  }
  let next = 1;
  const take = (): number => {
    while (used.has(next)) next += 1;
    used.add(next);
    return next;
  };
  const visit = (node: AnyNode): AnyNode => {
    const out: Record<string, unknown> = { ...node };
    out['id'] = node.id !== undefined && node.id !== 0 ? node.id : take();
    if (node.components !== undefined) out['components'] = node.components.map(visit);
    if (node.accessory !== undefined) out['accessory'] = visit(node.accessory);
    if (node.component !== undefined) out['component'] = visit(node.component);
    return out as unknown as AnyNode;
  };
  return components.map((component) => visit(component) as T);
}

/**
 * The interactive component with that `customId` (a button or a select, wherever it is), or
 * `null`: what a click is checked against (U3) and what the web looks up (U4). A link button has
 * no `customId`, so it's never found.
 */
export function findInteractiveComponent(
  components: readonly MessageComponent[],
  customId: string,
): ButtonComponent | SelectComponent | null {
  for (const { node } of walkComponents(components)) {
    if (node.customId === customId && node.type !== ComponentType.TEXT_INPUT) {
      return node as ButtonComponent | SelectComponent;
    }
  }
  return null;
}

/** The text of the text displays, in order: for mentions (`allowed_mentions`) and AutoMod. */
export function textDisplayContents(components: readonly AnyNode[]): string[] {
  const out: string[] = [];
  for (const { node } of walkComponents(components)) {
    if (node.type === ComponentType.TEXT_DISPLAY && node.content !== undefined) {
      out.push(node.content);
    }
  }
  return out;
}

/**
 * Every text a person reads in a tree (text displays, button labels, placeholders, options and
 * alt texts): what AutoMod looks at, as with a rich embed's texts.
 */
export function componentTexts(components: readonly MessageComponent[]): string[] {
  const out: string[] = [];
  for (const { node } of walkComponents(components)) {
    const any = node as unknown as Record<string, unknown>;
    for (const key of ['content', 'label', 'placeholder', 'description'] as const) {
      const value = any[key];
      if (typeof value === 'string' && value !== '') out.push(value);
    }
    const options = any['options'];
    if (Array.isArray(options)) {
      for (const option of options as SelectOption[]) {
        out.push(option.label);
        if (option.description !== undefined) out.push(option.description);
      }
    }
    const items = any['items'];
    if (Array.isArray(items)) {
      for (const item of items as { description?: string }[]) {
        if (item.description !== undefined && item.description !== '') out.push(item.description);
      }
    }
  }
  return out;
}

// --- Files: input → stored ----------------------------------------------------------------------

type InputMedia = z.infer<typeof inputMedia>;

/**
 * The files a tree references (`attachment://filename`), each once, in order: what U7 needs to
 * find among the uploaded files.
 */
export function pendingAttachmentFilenames(components: readonly InputComponent[]): string[] {
  const names = new Set<string>();
  forEachMedia(components, (media) => {
    if ('attachmentFilename' in media) names.add(media.attachmentFilename);
    return media;
  });
  return [...names];
}

/**
 * The input tree with every `attachment://filename` resolved to the message's attachment (U7, with
 * the files just uploaded; U3, on an edit, with the attachments the message already has):
 * `lookup` gives the attachment's internal id by its file name, or `null`. Discord's rule: the name
 * is the file's `filename` as uploaded. Any name not found → `{ ok: false, missing }` (the route
 * answers `50035` on `components`); else the stored form.
 */
export function resolveComponentAttachments(
  components: readonly InputComponent[],
  lookup: (filename: string) => string | null,
): { ok: true; components: StoredComponent[] } | { ok: false; missing: string[] } {
  const missing = new Set<string>();
  const resolved = forEachMedia(components, (media) => {
    if (!('attachmentFilename' in media)) return { url: media.url };
    const id = lookup(media.attachmentFilename);
    if (id === null) {
      missing.add(media.attachmentFilename);
      return { attachmentId: '0' };
    }
    return { attachmentId: id };
  });
  return missing.size > 0
    ? { ok: false, missing: [...missing] }
    : { ok: true, components: resolved as unknown as StoredComponent[] };
}

/** The attachments a stored tree shows (with `IS_COMPONENTS_V2`, only these are shown). */
export function referencedAttachmentIds(components: readonly MessageComponent[]): string[] {
  const ids = new Set<string>();
  forEachMedia(components as unknown as readonly InputComponent[], (media) => {
    const any = media as unknown as Partial<AttachmentMedia>;
    if (any.attachmentId !== undefined) ids.add(any.attachmentId);
    return media;
  });
  return [...ids];
}

/**
 * The same tree with each piece of media (a thumbnail's, a gallery item's, a file's) replaced by
 * `map`. Whatever else is in the tree is kept as it is.
 */
export function mapComponentMedia<A>(
  components: readonly A[],
  map: (media: Record<string, unknown>) => unknown,
): A[] {
  return forEachMedia(components as unknown as readonly InputComponent[], map) as unknown as A[];
}

function forEachMedia(
  components: readonly InputComponent[],
  map: (media: InputMedia) => unknown,
): unknown[] {
  const visit = (node: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = { ...node };
    switch (node['type']) {
      case ComponentType.THUMBNAIL:
        out['media'] = map(node['media'] as InputMedia);
        break;
      case ComponentType.MEDIA_GALLERY:
        out['items'] = (node['items'] as Record<string, unknown>[]).map((item) => ({
          ...item,
          media: map(item['media'] as InputMedia),
        }));
        break;
      case ComponentType.FILE:
        out['file'] = map(node['file'] as InputMedia);
        break;
      default:
        break;
    }
    const children = node['components'];
    if (Array.isArray(children)) {
      out['components'] = (children as Record<string, unknown>[]).map(visit);
    }
    const accessory = node['accessory'];
    if (typeof accessory === 'object' && accessory !== null) {
      out['accessory'] = visit(accessory as Record<string, unknown>);
    }
    return out;
  };
  return components.map((component) => visit(component as unknown as Record<string, unknown>));
}
