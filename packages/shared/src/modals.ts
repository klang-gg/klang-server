/**
 * Modals (Klang 0.0.27, U2; docs/02, "Componentes de mensajes"; docs/12, 6.5): the form a bot
 * opens with the callback 9 (`MODAL`), as Klang keeps it (`interaction-modal:{id}` in Valkey,
 * never in Postgres), sends it to the web (`INTERACTION_MODAL`) and checks what comes back
 * (`MODAL_SUBMIT`, U3).
 *
 * What Klang builds (docs/07, "Los modales"): a label (18) around a text input (4), one of the
 * five selects or, since 0.0.28 (U7), a file upload (19), a radio group (21), a checkbox group (22)
 * or a checkbox (23); and a text display (10). Discord's older form, an action row (1) with a text
 * input that carries its own `label`, is accepted and turned into a label. The numbers and the
 * limits are Discord's (`developers/components/reference.mdx` and `developers/reference.mdx`, "File
 * Type Filtering", CC BY-SA, commit `62ab2d5` of 25 November 2026; docs/12, 1.4).
 */
import { z } from 'zod';

import {
  checkComponentTree,
  COMPONENT_LIMITS,
  componentIdSchema,
  ComponentType,
  customIdSchema,
  misplacedComponentMessage,
  modalSelectSchemas,
  SELECT_COMPONENT_TYPES,
  textDisplaySchema,
} from './components.js';

/** Discord's limits for a modal (`developers/interactions/receiving-and-responding.mdx`). */
export const MODAL_LIMITS = {
  titleLength: 45,
  /** Top-level components: 1 to 5. */
  components: 5,
  labelLength: 45,
  labelDescriptionLength: 100,
  /** A text input's value, and its `min_length` / `max_length`. */
  textInputLength: 4000,
  textInputPlaceholderLength: 100,
  /** A radio group's options: 2 to 10. */
  radioOptionsMin: 2,
  /** A radio group's or a checkbox group's options (1 to 10), and how many can be chosen. */
  choiceOptions: 10,
  /** A file upload: 0 to 10 files. */
  files: 10,
  /** A file upload's `file_types`: up to 10. */
  fileTypes: 10,
  /** A dot-prefixed extension in `file_types` (`.pdf`), the dot included. */
  fileTypeLength: 32,
} as const;

/** A text input's style: one line or a paragraph. */
export const TextInputStyle = { SHORT: 1, PARAGRAPH: 2 } as const;

export const textInputSchema = z
  .object({
    type: z.literal(ComponentType.TEXT_INPUT),
    id: componentIdSchema.optional(),
    customId: customIdSchema,
    style: z.literal([1, 2], { error: 'A text input style is 1 (short) or 2 (paragraph).' }),
    minLength: z.int().min(0).max(MODAL_LIMITS.textInputLength).optional(),
    maxLength: z.int().min(1).max(MODAL_LIMITS.textInputLength).optional(),
    /** Discord's default: `true`. */
    required: z.boolean().optional(),
    /** Prefilled text. */
    value: z.string().max(MODAL_LIMITS.textInputLength).optional(),
    placeholder: z.string().max(MODAL_LIMITS.textInputPlaceholderLength).optional(),
  })
  .superRefine((input, context) => {
    if (
      input.minLength !== undefined &&
      input.maxLength !== undefined &&
      input.minLength > input.maxLength
    ) {
      context.addIssue({
        code: 'custom',
        path: ['minLength'],
        message: 'min_length can’t be greater than max_length.',
      });
    }
    if (
      input.value !== undefined &&
      input.maxLength !== undefined &&
      input.value.length > input.maxLength
    ) {
      context.addIssue({
        code: 'custom',
        path: ['value'],
        message: 'The value is longer than max_length.',
      });
    }
  });
export type TextInputComponent = z.infer<typeof textInputSchema>;

// --- The choices and the files (Klang 0.0.28, U7) ------------------------------------------------

/** An option of a radio group or a checkbox group: no emoji, unlike a select's. */
export const choiceOptionSchema = z.object({
  value: z.string().min(1).max(COMPONENT_LIMITS.optionValueLength),
  label: z.string().min(1).max(COMPONENT_LIMITS.optionLabelLength),
  description: z.string().max(COMPONENT_LIMITS.optionDescriptionLength).optional(),
  /** Chosen when the modal opens. */
  default: z.boolean().optional(),
});
export type ChoiceOption = z.infer<typeof choiceOptionSchema>;

const choiceCount = z.int().min(0).max(MODAL_LIMITS.choiceOptions);
const fileCount = z.int().min(0).max(MODAL_LIMITS.files);

/** Unique option values, as in a select. */
function checkChoiceOptions(options: readonly ChoiceOption[], context: z.RefinementCtx): void {
  const values = new Set<string>();
  options.forEach((option, index) => {
    if (values.has(option.value)) {
      context.addIssue({
        code: 'custom',
        path: ['options', index, 'value'],
        message: 'Option values must be unique.',
      });
    }
    values.add(option.value);
  });
}

/** `required` (Discord's default) asks for `min_values` of at least 1, when it's given. */
function checkRequiredMin(
  field: { readonly required?: boolean | undefined; readonly minValues?: number | undefined },
  context: z.RefinementCtx,
): void {
  if (field.required !== false && field.minValues === 0) {
    context.addIssue({
      code: 'custom',
      path: ['minValues'],
      message: 'A required field needs min_values of at least 1.',
    });
  }
}

/**
 * How many of a checkbox group's options can be sent: `minValues` (one by default) to `maxValues`
 * (all of them by default). An optional one may also go empty.
 */
export function checkboxGroupBounds(group: {
  readonly options: readonly unknown[];
  readonly minValues?: number | undefined;
  readonly maxValues?: number | undefined;
}): { readonly min: number; readonly max: number } {
  return { min: group.minValues ?? 1, max: group.maxValues ?? group.options.length };
}

/**
 * How many files a file upload takes: `minValues` to `maxValues`, one and one by default. An
 * optional one may also go empty.
 */
export function fileUploadBounds(upload: {
  readonly minValues?: number | undefined;
  readonly maxValues?: number | undefined;
}): { readonly min: number; readonly max: number } {
  return { min: upload.minValues ?? 1, max: upload.maxValues ?? 1 };
}

/** Exactly one option of the list, or none if it isn't required. */
export const radioGroupSchema = z
  .object({
    type: z.literal(ComponentType.RADIO_GROUP),
    id: componentIdSchema.optional(),
    customId: customIdSchema,
    options: z
      .array(choiceOptionSchema)
      .min(MODAL_LIMITS.radioOptionsMin)
      .max(MODAL_LIMITS.choiceOptions),
    /** Discord's default: `true`. */
    required: z.boolean().optional(),
  })
  .superRefine((group, context) => {
    checkChoiceOptions(group.options, context);
    if (group.options.filter((option) => option.default === true).length > 1) {
      context.addIssue({
        code: 'custom',
        path: ['options'],
        message: 'A radio group can have only one default option.',
      });
    }
  });
export type RadioGroupComponent = z.infer<typeof radioGroupSchema>;

/** Several options of the list (`checkboxGroupBounds`), or none if it isn't required. */
export const checkboxGroupSchema = z
  .object({
    type: z.literal(ComponentType.CHECKBOX_GROUP),
    id: componentIdSchema.optional(),
    customId: customIdSchema,
    options: z.array(choiceOptionSchema).min(1).max(MODAL_LIMITS.choiceOptions),
    minValues: choiceCount.optional(),
    maxValues: choiceCount.min(1).optional(),
    required: z.boolean().optional(),
  })
  .superRefine((group, context) => {
    checkChoiceOptions(group.options, context);
    checkRequiredMin(group, context);
    const { min, max } = checkboxGroupBounds(group);
    if (min > max) {
      context.addIssue({
        code: 'custom',
        path: ['minValues'],
        message: 'min_values can’t be greater than max_values.',
      });
    }
    if (min > group.options.length) {
      context.addIssue({
        code: 'custom',
        path: ['minValues'],
        message: 'min_values can’t be greater than the number of options.',
      });
    }
    if (group.options.filter((option) => option.default === true).length > max) {
      context.addIssue({
        code: 'custom',
        path: ['options'],
        message: 'More default options than max_values.',
      });
    }
  });
export type CheckboxGroupComponent = z.infer<typeof checkboxGroupSchema>;

/** One box, ticked or not. Never required (Discord's rule: a checkbox group of one is). */
export const checkboxSchema = z.object({
  type: z.literal(ComponentType.CHECKBOX),
  id: componentIdSchema.optional(),
  customId: customIdSchema,
  default: z.boolean().optional(),
});
export type CheckboxComponent = z.infer<typeof checkboxSchema>;

/**
 * The preset groups of `file_types` (Discord's names, `developers/reference.mdx`, "File Type
 * Filtering"): the extensions each one lets through.
 */
export const FILE_TYPE_GROUPS: Readonly<Record<'image' | 'video' | 'audio', readonly string[]>> = {
  image: ['.png', '.gif', '.jpg', '.jpeg', '.jfif', '.webp', '.avif'],
  video: ['.mp4', '.mov', '.qt', '.webm'],
  audio: ['.mp3', '.m4a', '.wav', '.ogg', '.opus', '.flac'],
};

/**
 * A `file_types` entry: a group (`image`, `video`, `audio`) or a dot-prefixed extension (`.pdf`),
 * which is case-insensitive and kept in lowercase.
 */
export const fileTypeSchema = z
  .string()
  .max(MODAL_LIMITS.fileTypeLength)
  .regex(/^(?:image|video|audio|\.[A-Za-z0-9]{1,31})$/, {
    error: 'A file type is image, video, audio or a dot-prefixed extension such as .pdf.',
  })
  .transform((type) => type.toLowerCase());

/**
 * Files the person uploads with Klang's normal upload (docs/12, 12.4): `fileUploadBounds`, or none
 * if it isn't required. `fileTypes` filters them by their extension, as Discord does; the bytes are
 * checked apart (a file is served with the type it really is).
 */
export const fileUploadSchema = z
  .object({
    type: z.literal(ComponentType.FILE_UPLOAD),
    id: componentIdSchema.optional(),
    customId: customIdSchema,
    minValues: fileCount.optional(),
    maxValues: fileCount.min(1).optional(),
    required: z.boolean().optional(),
    fileTypes: z.array(fileTypeSchema).max(MODAL_LIMITS.fileTypes).optional(),
  })
  .superRefine((upload, context) => {
    checkRequiredMin(upload, context);
    const { min, max } = fileUploadBounds(upload);
    if (min > max) {
      context.addIssue({
        code: 'custom',
        path: ['minValues'],
        message: 'min_values can’t be greater than max_values.',
      });
    }
    if (
      upload.fileTypes !== undefined &&
      new Set(upload.fileTypes).size < upload.fileTypes.length
    ) {
      context.addIssue({
        code: 'custom',
        path: ['fileTypes'],
        message: 'File types must be unique.',
      });
    }
  });
export type FileUploadComponent = z.infer<typeof fileUploadSchema>;

/** A file name's extension, lowercase and with its dot (`.png`), or `''` without one. */
export function fileExtension(filename: string): string {
  const dot = filename.lastIndexOf('.');
  return dot <= 0 || dot === filename.length - 1 ? '' : filename.slice(dot).toLowerCase();
}

/** The extensions a `fileTypes` lets through, or `null` when it lets everything through. */
export function allowedExtensions(
  fileTypes: readonly string[] | undefined,
): ReadonlySet<string> | null {
  if (fileTypes === undefined || fileTypes.length === 0) return null;
  const out = new Set<string>();
  for (const type of fileTypes) {
    const group =
      type === 'image' || type === 'video' || type === 'audio' ? FILE_TYPE_GROUPS[type] : null;
    if (group === null) out.add(type.toLowerCase());
    else for (const extension of group) out.add(extension);
  }
  return out;
}

/** Whether a file of that name fits a file upload's `fileTypes`: by its extension, as Discord. */
export function fileMatchesTypes(
  filename: string,
  fileTypes: readonly string[] | undefined,
): boolean {
  const allowed = allowedExtensions(fileTypes);
  return allowed === null || allowed.has(fileExtension(filename));
}

/**
 * What a label wraps: a text input, a select (with `required`, never `disabled`), a file upload, a
 * radio group, a checkbox group or a checkbox.
 */
export const labelChildSchema = z.discriminatedUnion(
  'type',
  [
    textInputSchema,
    ...modalSelectSchemas,
    fileUploadSchema,
    radioGroupSchema,
    checkboxGroupSchema,
    checkboxSchema,
  ],
  {
    error: (issue) => misplacedComponentMessage('a label', issue.input),
  },
);
export type LabelChild = z.infer<typeof labelChildSchema>;

export const labelSchema = z.object({
  type: z.literal(ComponentType.LABEL),
  id: componentIdSchema.optional(),
  label: z.string().min(1).max(MODAL_LIMITS.labelLength),
  description: z.string().max(MODAL_LIMITS.labelDescriptionLength).optional(),
  component: labelChildSchema,
  /**
   * Klang's own mark: the bot sent Discord's older form (an action row with a text input), and its
   * `MODAL_SUBMIT` answers in that form (`toApiModalSubmitComponents`, @klang/bot-api).
   */
  fromActionRow: z.boolean().optional(),
});
export type LabelComponent = z.infer<typeof labelSchema>;

/** A modal's top-level component, once the older form is turned into a label. */
export const modalComponentSchema = z.discriminatedUnion('type', [labelSchema, textDisplaySchema], {
  error: (issue) =>
    isObject(issue.input) && issue.input['type'] === ComponentType.ACTION_ROW
      ? 'An action row in a modal holds exactly one text input, with its label.'
      : misplacedComponentMessage('a modal', issue.input),
});
export type ModalComponent = z.infer<typeof modalComponentSchema>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Discord's older form (an action row with one text input that carries its own `label`) as a
 * label around that text input: the row's `id` becomes the label's. Anything else is left as it
 * is, for the schema to judge. Runs on the camelCase input, before validating.
 */
export function normalizeLegacyModalComponent(raw: unknown): unknown {
  if (!isObject(raw) || raw['type'] !== ComponentType.ACTION_ROW) return raw;
  const children = raw['components'];
  if (!Array.isArray(children) || children.length !== 1) return raw;
  const [input] = children as unknown[];
  if (!isObject(input) || input['type'] !== ComponentType.TEXT_INPUT) return raw;
  const { label, ...rest } = input;
  const out: Record<string, unknown> = {
    type: ComponentType.LABEL,
    label,
    component: rest,
    fromActionRow: true,
  };
  if (raw['id'] !== undefined) out['id'] = raw['id'];
  return out;
}

/**
 * A modal as a bot opens it, camelCase and with internal ids (`@klang/bot-api` converts it,
 * `modalFromApi`): `customId` 1-100, `title` 1-45, 1-5 components, unique `customId` and `id`
 * among them, and 4000 characters of text displays in all.
 */
export const modalSchema = z.object({
  customId: customIdSchema,
  title: z.string().min(1).max(MODAL_LIMITS.titleLength),
  components: z
    .array(z.preprocess(normalizeLegacyModalComponent, modalComponentSchema))
    .min(1)
    .max(MODAL_LIMITS.components)
    .superRefine((components, context) => {
      checkComponentTree(components, context);
    }),
});
export type Modal = z.infer<typeof modalSchema>;

// --- Sending it back (`MODAL_SUBMIT`) -------------------------------------------------------------

/**
 * What the web sends for each field of a modal (`POST /api/v1/interactions`, `kind:
 * 'modal_submit'`), shaped as Discord's `MODAL_SUBMIT`: a text input's text or a radio group's
 * option (`value`, a string; `null`, a radio group left empty), a checkbox's state (`value`, a
 * boolean), or the values of a select, a checkbox group or a file upload (`values`: option values,
 * or internal ids of people, roles, channels or uploaded files). Checked against the stored modal
 * (`checkModalSubmission`), then by the API (the ids are seen there; the files are that person's).
 */
export const modalSubmitFieldSchema = z.union([
  z.object({
    customId: customIdSchema,
    value: z.string().max(MODAL_LIMITS.textInputLength).nullable(),
  }),
  z.object({
    customId: customIdSchema,
    value: z.boolean(),
  }),
  z.object({
    customId: customIdSchema,
    values: z
      .array(z.string().min(1).max(COMPONENT_LIMITS.optionValueLength))
      .max(COMPONENT_LIMITS.selectValues),
  }),
]);
export type ModalSubmitField = z.infer<typeof modalSubmitFieldSchema>;

/**
 * One field of a modal once checked (U3), as the `MODAL_SUBMIT` record keeps it and
 * `toApiModalSubmitComponents` (@klang/bot-api) sends it: its `customId`, its component type, and
 * the text (`value`, a text input), the option (`value`, a radio group; `null` for none), the state
 * (`value`, a checkbox) or the values (`values`: a select's or a checkbox group's, or the uploaded
 * files of a file upload; internal ids).
 */
export const submittedModalFieldSchema = z.object({
  customId: customIdSchema,
  /** 4 a text input; 3 and 5-8 the selects; 19, 21, 22 and 23 the fields of 0.0.28. */
  componentType: z.literal([
    ComponentType.TEXT_INPUT,
    ...SELECT_COMPONENT_TYPES,
    ComponentType.FILE_UPLOAD,
    ComponentType.RADIO_GROUP,
    ComponentType.CHECKBOX_GROUP,
    ComponentType.CHECKBOX,
  ]),
  value: z.union([z.string(), z.boolean(), z.null()]).optional(),
  values: z.array(z.string()).max(COMPONENT_LIMITS.selectValues).optional(),
});
export type SubmittedModalField = z.infer<typeof submittedModalFieldSchema>;
