/**
 * What a person sends when they press a bot's component or send its modal (Klang 0.0.27, U3;
 * docs/04, "Componentes de bots"; docs/12, 12.4), checked against what the bot stored: the
 * message's components (`messages.components`, or an ephemeral one in Valkey) and the modal it
 * opened (`interaction-modal:{id}`). Pure: the API looks the message or the modal up, calls these,
 * and then checks the people, roles and channels named (`references`) against what that person
 * can see there, in one round trip.
 *
 * Nothing the client says is trusted: the component is found by its `customId` in the stored
 * tree (a forged one isn't there), a disabled one or a link button can't be pressed, the type
 * must be the stored one, and a select's values must be among its options (a text select) or in
 * number between `minValues` and `maxValues`.
 */
import {
  ComponentType,
  findInteractiveComponent,
  textDisplayContents,
  type ButtonComponent,
  type MessageComponent,
  type SelectComponent,
  type SelectComponentType,
} from './components.js';
import {
  checkboxGroupBounds,
  fileUploadBounds,
  type FileUploadComponent,
  type LabelChild,
  type ModalComponent,
  type ModalSubmitField,
  type SubmittedModalField,
} from './modals.js';

/** What's wrong with a component's values (`INVALID_COMPONENT_VALUES`, 2112). */
export type ComponentValueProblem =
  /** The type sent isn't the stored component's. */
  | { readonly code: 'wrong_type' }
  /** A button takes no values; a select needs them (an empty list counts). */
  | { readonly code: 'values_mismatch' }
  | { readonly code: 'duplicate_value' }
  | { readonly code: 'too_few' }
  | { readonly code: 'too_many' }
  /** A text select's value that isn't one of its options. */
  | { readonly code: 'not_an_option' }
  /** A person, role or channel the API couldn't find there (it isn't, or isn't visible). */
  | { readonly code: 'unknown_reference' };

/**
 * The ids a select's values name, by kind, for the API to resolve: a user select's people, a role
 * select's roles, a channel select's channels, and a mentionable select's ids, each a person or a
 * role (whichever it is).
 */
export interface ComponentReferences {
  readonly users: readonly string[];
  readonly roles: readonly string[];
  readonly mentionables: readonly string[];
  readonly channels: readonly string[];
}

const NO_REFERENCES: ComponentReferences = { users: [], roles: [], mentionables: [], channels: [] };

/** The ids a select of that type names, as references. */
function referencesOf(type: number, values: readonly string[]): ComponentReferences {
  switch (type) {
    case ComponentType.USER_SELECT:
      return { ...NO_REFERENCES, users: values };
    case ComponentType.ROLE_SELECT:
      return { ...NO_REFERENCES, roles: values };
    case ComponentType.MENTIONABLE_SELECT:
      return { ...NO_REFERENCES, mentionables: values };
    case ComponentType.CHANNEL_SELECT:
      return { ...NO_REFERENCES, channels: values };
    default:
      return NO_REFERENCES;
  }
}

/** Internal ids: the values of an auto-populated select must look like one. */
const SNOWFLAKE = /^\d{1,20}$/;

/**
 * A select's values against its stored shape: unique, between `min` and `max`, and either among
 * the options (text) or ids (the rest). `null`: they fit.
 */
function selectValuesProblem(
  select: SelectComponent,
  values: readonly string[],
  bounds: { readonly min: number; readonly max: number },
): ComponentValueProblem | null {
  if (new Set(values).size !== values.length) return { code: 'duplicate_value' };
  if (values.length < bounds.min) return { code: 'too_few' };
  if (values.length > bounds.max) return { code: 'too_many' };
  if (select.type === ComponentType.STRING_SELECT) {
    const options = new Set(select.options.map((option) => option.value));
    if (values.some((value) => !options.has(value))) return { code: 'not_an_option' };
  } else if (values.some((value) => !SNOWFLAKE.test(value))) {
    return { code: 'unknown_reference' };
  }
  return null;
}

export type ComponentUseCheck =
  /** Not there to be used: missing (a forged `customId`), disabled, or a link button. */
  | { readonly ok: false; readonly reason: 'unknown' }
  | { readonly ok: false; readonly reason: 'invalid'; readonly problem: ComponentValueProblem }
  | {
      readonly ok: true;
      readonly component: ButtonComponent | SelectComponent;
      /** A select's values (as sent, already checked); a button has none. */
      readonly values: string[] | undefined;
      readonly references: ComponentReferences;
    };

/**
 * A component pressed (`customId`, its type, a select's values) against the message's stored
 * components: the component, or why not. What the values name (people, roles, channels) is the
 * API's to check next, with the person's own view of the place (`references`).
 */
export function checkComponentUse(
  components: readonly MessageComponent[],
  input: {
    readonly customId: string;
    readonly componentType: number;
    readonly values?: readonly string[] | undefined;
  },
): ComponentUseCheck {
  const component = findInteractiveComponent(components, input.customId);
  if (component === null || component.disabled === true) return { ok: false, reason: 'unknown' };
  if (component.type !== input.componentType) {
    return { ok: false, reason: 'invalid', problem: { code: 'wrong_type' } };
  }
  if (component.type === ComponentType.BUTTON) {
    if (input.values !== undefined && input.values.length > 0) {
      return { ok: false, reason: 'invalid', problem: { code: 'values_mismatch' } };
    }
    return { ok: true, component, values: undefined, references: NO_REFERENCES };
  }
  const values = input.values;
  if (values === undefined) {
    return { ok: false, reason: 'invalid', problem: { code: 'values_mismatch' } };
  }
  const problem = selectValuesProblem(component, values, {
    min: component.minValues ?? 1,
    max: component.maxValues ?? 1,
  });
  if (problem !== null) return { ok: false, reason: 'invalid', problem };
  return {
    ok: true,
    component,
    values: [...values],
    references: referencesOf(component.type, values),
  };
}

// --- Modals ------------------------------------------------------------------------------------

/** What's wrong with a modal's field (`INVALID_MODAL_FIELDS`, 2113), and which one. */
export interface ModalFieldProblem {
  readonly code:
    | 'unknown_field'
    | 'duplicate_field'
    | 'missing_required'
    | 'wrong_type'
    | 'too_short'
    | 'too_long'
    | 'duplicate_value'
    | 'too_few'
    | 'too_many'
    | 'not_an_option'
    | 'unknown_reference'
    /**
     * A file upload's file that isn't there to be sent (0.0.28, U7; the API's): not uploaded by
     * that person, not uploaded at all, or already in a message.
     */
    | 'unknown_file'
    /** A file over the person's upload limit where the modal is (the API's). */
    | 'file_too_large'
    /** A file outside the field's `fileTypes`, or whose bytes aren't the type it's served as. */
    | 'file_type';
  readonly customId: string;
}

export type ModalSubmissionCheck =
  | { readonly ok: false; readonly problem: ModalFieldProblem }
  | {
      readonly ok: true;
      /** Every field of the modal, in its order: an optional one not sent goes empty. */
      readonly fields: SubmittedModalField[];
      /** What the selects name, for the API to check against what the person sees. */
      readonly references: ReadonlyMap<string, { type: SelectComponentType; ids: string[] }>;
      /**
       * The files of each file upload (0.0.28, U7), internal attachment ids, for the API to check
       * against what that person uploaded (`unknown_file`, `file_too_large`, `file_type`).
       */
      readonly files: ReadonlyMap<string, { upload: FileUploadComponent; ids: string[] }>;
    };

/** A file upload's values must look like attachments' ids. */
const ATTACHMENT_ID = /^\d{1,20}$/;

/** What a modal's field gets: a problem's code, or the field as checked. */
type FieldCheck = ModalFieldProblem['code'] | SubmittedModalField;

/** Values (of a checkbox group, a file upload) against their bounds: unique and how many. */
function countProblem(
  values: readonly string[],
  bounds: { readonly min: number; readonly max: number },
): ModalFieldProblem['code'] | null {
  if (new Set(values).size !== values.length) return 'duplicate_value';
  if (values.length < bounds.min) return 'too_few';
  if (values.length > bounds.max) return 'too_many';
  return null;
}

/** One field of the modal against what was sent for it (`undefined`: nothing). */
function checkModalField(child: LabelChild, field: ModalSubmitField | undefined): FieldCheck {
  const customId = child.customId;
  // Discord's default: required (a checkbox has no `required`: it's never empty).
  const required = !('required' in child) || child.required !== false;
  const value = field !== undefined && 'value' in field ? field.value : undefined;
  const values = field !== undefined && 'values' in field ? field.values : undefined;
  const sentWrong = (expected: 'value' | 'values'): boolean =>
    field !== undefined && !(expected in field);

  switch (child.type) {
    case ComponentType.TEXT_INPUT: {
      if (sentWrong('value') || (value !== undefined && typeof value !== 'string')) {
        return 'wrong_type';
      }
      const text = value ?? '';
      if (text === '') {
        if (required) return 'missing_required';
      } else {
        if (text.length < (child.minLength ?? 0)) return 'too_short';
        if (text.length > (child.maxLength ?? Number.POSITIVE_INFINITY)) return 'too_long';
      }
      return { customId, componentType: child.type, value: text };
    }
    case ComponentType.RADIO_GROUP: {
      if (sentWrong('value') || typeof value === 'boolean') return 'wrong_type';
      const chosen = value === undefined || value === '' ? null : value;
      if (chosen === null) {
        return required ? 'missing_required' : { customId, componentType: child.type, value: null };
      }
      if (!child.options.some((option) => option.value === chosen)) return 'not_an_option';
      return { customId, componentType: child.type, value: chosen };
    }
    case ComponentType.CHECKBOX: {
      if (sentWrong('value') || (value !== undefined && typeof value !== 'boolean')) {
        return 'wrong_type';
      }
      return { customId, componentType: child.type, value: value === true };
    }
    case ComponentType.CHECKBOX_GROUP: {
      if (sentWrong('values')) return 'wrong_type';
      const chosen = values ?? [];
      if (chosen.length === 0) {
        return required ? 'missing_required' : { customId, componentType: child.type, values: [] };
      }
      const problem = countProblem(chosen, checkboxGroupBounds(child));
      if (problem !== null) return problem;
      const options = new Set(child.options.map((option) => option.value));
      if (chosen.some((item) => !options.has(item))) return 'not_an_option';
      return { customId, componentType: child.type, values: [...chosen] };
    }
    case ComponentType.FILE_UPLOAD: {
      if (sentWrong('values')) return 'wrong_type';
      const ids = values ?? [];
      if (ids.length === 0) {
        return required ? 'missing_required' : { customId, componentType: child.type, values: [] };
      }
      const problem = countProblem(ids, fileUploadBounds(child));
      if (problem !== null) return problem;
      if (ids.some((id) => !ATTACHMENT_ID.test(id))) return 'unknown_file';
      return { customId, componentType: child.type, values: [...ids] };
    }
    default: {
      // The five selects.
      if (sentWrong('values')) return 'wrong_type';
      const chosen = values ?? [];
      if (chosen.length === 0) {
        return required ? 'missing_required' : { customId, componentType: child.type, values: [] };
      }
      const problem = selectValuesProblem(child, chosen, {
        min: Math.max(child.minValues ?? 1, required ? 1 : 0),
        max: child.maxValues ?? 1,
      });
      if (problem !== null) return problem.code === 'values_mismatch' ? 'wrong_type' : problem.code;
      return { customId, componentType: child.type, values: [...chosen] };
    }
  }
}

/**
 * A modal sent back (its fields, by `customId`) against the modal the bot opened: every field
 * sent exists and once, and has the shape of its component; a required one isn't empty; a text
 * input's length is its own (`minLength`, `maxLength`); a select's values fit as in a message
 * (`minValues`, `maxValues`, the options); a radio group's option and a checkbox group's are
 * among its options, and the latter between its bounds; a checkbox is a boolean; a file upload's
 * files are ids, unique and between its bounds. An optional field not sent goes empty (a
 * checkbox, unticked), as Discord sends it. The ids of people, roles, channels and files are the
 * API's to check next (`references`, `files`).
 */
export function checkModalSubmission(
  components: readonly ModalComponent[],
  sent: readonly ModalSubmitField[],
): ModalSubmissionCheck {
  const byCustomId = new Map<string, ModalSubmitField>();
  for (const field of sent) {
    if (byCustomId.has(field.customId)) {
      return { ok: false, problem: { code: 'duplicate_field', customId: field.customId } };
    }
    byCustomId.set(field.customId, field);
  }
  const known = new Set<string>();
  const fields: SubmittedModalField[] = [];
  const references = new Map<string, { type: SelectComponentType; ids: string[] }>();
  const files = new Map<string, { upload: FileUploadComponent; ids: string[] }>();
  for (const component of components) {
    if (component.type !== ComponentType.LABEL) continue;
    const child = component.component;
    const customId = child.customId;
    known.add(customId);
    const checked = checkModalField(child, byCustomId.get(customId));
    if (typeof checked === 'string') return { ok: false, problem: { code: checked, customId } };
    fields.push(checked);
    const ids = checked.values ?? [];
    if (ids.length === 0) continue;
    if (child.type === ComponentType.FILE_UPLOAD) {
      files.set(customId, { upload: child, ids: [...ids] });
    } else if (
      child.type === ComponentType.USER_SELECT ||
      child.type === ComponentType.ROLE_SELECT ||
      child.type === ComponentType.MENTIONABLE_SELECT ||
      child.type === ComponentType.CHANNEL_SELECT
    ) {
      references.set(customId, { type: child.type, ids: [...ids] });
    }
  }
  for (const customId of byCustomId.keys()) {
    if (!known.has(customId)) return { ok: false, problem: { code: 'unknown_field', customId } };
  }
  return { ok: true, fields, references, files };
}

/**
 * The text a message reads as, for what shows it as plain text away from the message (the bell's
 * excerpt, the staff's report, a notification): its `content`, or, when it has none (a v2
 * message), its text displays one after the other.
 */
export function messagePlainText(
  content: string,
  components: readonly MessageComponent[] | null | undefined,
): string {
  if (content.trim() !== '' || components === null || components === undefined) return content;
  return textDisplayContents(components).join('\n');
}
