/**
 * A bot's modal (Klang 0.0.27, U6; docs/08, "Componentes de bots"; docs/03,
 * `INTERACTION_MODAL`): the form a bot opens with the callback 9, from a command or a component
 * used in this tab, and sending it (`POST /api/v1/interactions`, `kind: 'modal_submit'`).
 *
 * Only the tab that used the command or the component opens it: the event goes to every session
 * of the person, and the nonce says whose it is (this tab's pending command or pressed component,
 * still there because `INTERACTION_SUCCESS` comes after the modal). One modal at a time, as in
 * Discord: a new one takes the place of the open one. Closing it sends nothing (the bot isn't
 * told, as in Discord). Nothing of it is stored: a reload forgets it.
 *
 * Sending it goes the way of what opened it, so what follows is painted with what exists: from a
 * command, the command's row ("Sending /form…", "thinking…", "didn't respond", the answer); from a
 * component, that message's controls wait. Both start before the request (the bot's answer can
 * come through the gateway before the `201` does) and go if the API says no.
 *
 * The fields are checked here as the server checks them (`checkModalSubmission`, @klang/shared),
 * every field at once, so a mistake is shown in its place before anything is sent; the server
 * checks again, and its `2113` points at a field the same way.
 *
 * Shared by the web (its dialog) and the phone (its form sheet, docs/19, M1-N): "tab" here is
 * the app's session, a browser tab or the phone.
 */
import type { InteractionModalPayload } from '@klang/protocol';
import {
  ComponentType,
  ErrorCode,
  MODAL_LIMITS,
  SELECT_COMPONENT_TYPES,
  allowedExtensions,
  checkboxGroupBounds,
  fileUploadBounds,
  type CommandApplication,
  type ModalComponent,
  type ModalFieldProblem,
  type ModalSubmitField,
  type SelectComponent,
} from '@klang/shared';
import { create } from 'zustand';

import { ApiRequestError } from './api.js';
import {
  addPending,
  createInteraction,
  dropComponentClick,
  dropPending,
  setComponentClickId,
  setPendingId,
  startComponentClick,
  useInteractions,
} from './interactions.js';
import { selectDefaults } from './message-components.js';

/** What opened the modal in this tab: what sending it shows while the bot answers. */
export type ModalOrigin =
  | {
      readonly kind: 'command';
      readonly application: CommandApplication;
      /** As the command's row names it: `form`, `config set`, or a context command's name. */
      readonly command: string;
      readonly contextMenu: boolean;
    }
  | {
      readonly kind: 'component';
      readonly application: CommandApplication | null;
      readonly messageId: string;
      readonly customId: string;
    };

export interface OpenModal {
  readonly modal: InteractionModalPayload;
  readonly origin: ModalOrigin;
}

interface BotModalState {
  /** The latest modal: kept after it closes, so the dialog can leave with its animation. */
  readonly open: OpenModal | null;
  /** Whether it's open now. */
  readonly shown: boolean;
  /**
   * The conversations that can show a modal of their channel, by channel, in the order they
   * mounted: only the first one shows it (a channel open twice, say in the voice chat beside it).
   */
  readonly hosts: Readonly<Record<string, readonly string[]>>;
}

export const useBotModal = create<BotModalState>(() => ({ open: null, shown: false, hosts: {} }));

/**
 * `INTERACTION_MODAL`: opened only if this tab used what it answers (its nonce is one of this
 * tab's pending commands or pressed components); the other tabs ignore it.
 */
export function onInteractionModal(modal: InteractionModalPayload): void {
  const origin = originOf(modal);
  if (origin === null) return;
  useBotModal.setState({ open: { modal, origin }, shown: true });
}

function originOf(modal: InteractionModalPayload): ModalOrigin | null {
  const { nonce } = modal;
  if (nonce === null) return null;
  const state = useInteractions.getState();
  const pending = state.pending[nonce];
  if (pending !== undefined) {
    return {
      kind: 'command',
      application: pending.application,
      command: pending.command,
      contextMenu: pending.contextMenu === true,
    };
  }
  const click = Object.values(state.clicks).find((item) => item.nonce === nonce);
  if (click !== undefined) {
    return {
      kind: 'component',
      application: click.application,
      messageId: click.messageId,
      customId: click.customId,
    };
  }
  return null;
}

/** Cancel, Escape, or the modal answered: it goes (only if it's still that one). */
export function closeModal(id?: string): void {
  useBotModal.setState((state) =>
    !state.shown || state.open === null || (id !== undefined && state.open.modal.id !== id)
      ? state
      : { shown: false },
  );
}

/** A conversation that can show its channel's modal: it says so while mounted. */
export function registerModalHost(channelId: string, hostId: string): () => void {
  useBotModal.setState((state) => ({
    hosts: { ...state.hosts, [channelId]: [...(state.hosts[channelId] ?? []), hostId] },
  }));
  return () => {
    useBotModal.setState((state) => {
      const rest = (state.hosts[channelId] ?? []).filter((id) => id !== hostId);
      const others = Object.entries(state.hosts).filter(([id]) => id !== channelId);
      return {
        hosts: Object.fromEntries(rest.length === 0 ? others : [...others, [channelId, rest]]),
      };
    });
  };
}

/**
 * The modal this conversation shows (open, or leaving): its channel's, if it's the first one of
 * that channel. Whether it's open now: `useModalShown`.
 */
export function useHostedModal(channelId: string, hostId: string): OpenModal | null {
  return useBotModal((state) =>
    state.open !== null &&
    state.open.modal.channelId === channelId &&
    state.hosts[channelId]?.[0] === hostId
      ? state.open
      : null,
  );
}

export function useModalShown(): boolean {
  return useBotModal((state) => state.shown);
}

// --- The fields --------------------------------------------------------------------------------

/**
 * A field of the modal: what a label wraps (a text input, a select, and since 0.0.28 a file upload,
 * a radio group, a checkbox group or a checkbox).
 */
export type ModalField = Extract<ModalComponent, { type: 18 }>['component'];
/** The five selects among them. */
export type ModalSelectField = Extract<ModalField, SelectComponent>;

/**
 * What's typed or chosen, by `customId`: a text input's text; a radio group's option (`''`, none);
 * a checkbox's state; the values of a select or a checkbox group; and a file upload's files
 * already uploaded (their attachments' ids).
 */
export type ModalValue = string | readonly string[] | boolean;
export type ModalValues = Readonly<Record<string, ModalValue>>;

/** The modal's fields, in order. */
export function modalFields(components: readonly ModalComponent[]): ModalField[] {
  return components.flatMap((component) =>
    component.type === ComponentType.LABEL ? [component.component] : [],
  );
}

/** Whether a field is one of the five selects. */
export function isSelectField(field: ModalField): field is ModalSelectField {
  return (SELECT_COMPONENT_TYPES as readonly number[]).includes(field.type);
}

/** What a field starts with: the bot's prefilled text and its default choices; no files. */
function initialValue(field: ModalField): ModalValue {
  switch (field.type) {
    case ComponentType.TEXT_INPUT:
      return field.value ?? '';
    case ComponentType.RADIO_GROUP:
      return field.options.find((option) => option.default === true)?.value ?? '';
    case ComponentType.CHECKBOX_GROUP:
      return field.options
        .filter((option) => option.default === true)
        .map((option) => option.value);
    case ComponentType.CHECKBOX:
      return field.default === true;
    case ComponentType.FILE_UPLOAD:
      return [];
    default:
      return selectDefaults(field);
  }
}

/** What the form starts with. */
export function initialModalValues(components: readonly ModalComponent[]): ModalValues {
  return Object.fromEntries(
    modalFields(components).map((field) => [field.customId, initialValue(field)]),
  );
}

/** Discord's default for a field: required. A checkbox never is (it's ticked or not). */
export function isRequired(field: ModalField): boolean {
  if (field.type === ComponentType.CHECKBOX) return false;
  return field.required !== false;
}

/** A text input's maximum: its own, or the modal's 4000. */
export function textMaxLength(field: Extract<ModalField, { type: 4 }>): number {
  return field.maxLength ?? MODAL_LIMITS.textInputLength;
}

/** What a field's mistake says: the problem and the numbers it needs. */
export interface FieldProblem {
  readonly code: ModalFieldProblem['code'];
  readonly limit?: number;
}

/**
 * How many values a field with several takes, as the server reads it: an optional one may go empty
 * and otherwise needs its minimum (one by default); a select's maximum is one by default, a
 * checkbox group's all its options, a file upload's one.
 */
export function valueBounds(field: ModalSelectField | Extract<ModalField, { type: 19 | 22 }>): {
  readonly min: number;
  readonly max: number;
} {
  const required = isRequired(field);
  if (field.type === ComponentType.CHECKBOX_GROUP) {
    const bounds = checkboxGroupBounds(field);
    return { min: Math.max(bounds.min, required ? 1 : 0), max: bounds.max };
  }
  if (field.type === ComponentType.FILE_UPLOAD) {
    const bounds = fileUploadBounds(field);
    return { min: Math.max(bounds.min, required ? 1 : 0), max: bounds.max };
  }
  return {
    min: Math.max(field.minValues ?? 1, required ? 1 : 0),
    max: field.maxValues ?? 1,
  };
}

function stringOf(value: ModalValue | undefined): string {
  return typeof value === 'string' ? value : '';
}

function listOf(value: ModalValue | undefined): readonly string[] {
  return Array.isArray(value) ? (value as readonly string[]) : [];
}

/** One field's mistake, as `checkModalSubmission` (@klang/shared) would find it, or `null`. */
export function fieldProblem(
  field: ModalField,
  value: ModalValue | undefined,
): FieldProblem | null {
  const required = isRequired(field);
  switch (field.type) {
    case ComponentType.TEXT_INPUT: {
      const text = stringOf(value);
      if (text === '') return required ? { code: 'missing_required' } : null;
      const min = field.minLength ?? 0;
      if (text.length < min) return { code: 'too_short', limit: min };
      const max = textMaxLength(field);
      if (text.length > max) return { code: 'too_long', limit: max };
      return null;
    }
    case ComponentType.CHECKBOX:
      return null;
    case ComponentType.RADIO_GROUP: {
      const chosen = stringOf(value);
      if (chosen === '') return required ? { code: 'missing_required' } : null;
      return field.options.some((option) => option.value === chosen)
        ? null
        : { code: 'not_an_option' };
    }
    default: {
      const values = listOf(value);
      if (values.length === 0) return required ? { code: 'missing_required' } : null;
      const { min, max } = valueBounds(field);
      if (values.length < min) return { code: 'too_few', limit: min };
      if (values.length > max) return { code: 'too_many', limit: max };
      if (
        field.type === ComponentType.STRING_SELECT ||
        field.type === ComponentType.CHECKBOX_GROUP
      ) {
        const options = new Set(field.options.map((option) => option.value));
        if (values.some((item) => !options.has(item))) return { code: 'not_an_option' };
      }
      return null;
    }
  }
}

/** A problem the server found in a field (`2113`), with the number it needs from the field. */
export function problemWithLimit(field: ModalField, code: FieldProblem['code']): FieldProblem {
  if (field.type === ComponentType.TEXT_INPUT) {
    if (code === 'too_short') return { code, limit: field.minLength ?? 0 };
    if (code === 'too_long') return { code, limit: textMaxLength(field) };
    return { code };
  }
  if (field.type === ComponentType.RADIO_GROUP || field.type === ComponentType.CHECKBOX) {
    return { code };
  }
  const { min, max } = valueBounds(field);
  if (code === 'too_few') return { code, limit: min };
  if (code === 'too_many') return { code, limit: max };
  return { code };
}

/** Every field's mistake, by `customId`: empty when the form can be sent. */
export function modalProblems(
  components: readonly ModalComponent[],
  values: ModalValues,
): Readonly<Record<string, FieldProblem>> {
  const problems: Record<string, FieldProblem> = {};
  for (const field of modalFields(components)) {
    const problem = fieldProblem(field, values[field.customId]);
    if (problem !== null) problems[field.customId] = problem;
  }
  return problems;
}

/**
 * The body's fields: every field, in order, as the server takes it (an optional one left empty
 * goes empty): a text input's text, a radio group's option (`null`, none), a checkbox's state, or
 * the values of a select, a checkbox group or a file upload.
 */
export function modalSubmitFields(
  components: readonly ModalComponent[],
  values: ModalValues,
): ModalSubmitField[] {
  return modalFields(components).map((field): ModalSubmitField => {
    const value = values[field.customId];
    switch (field.type) {
      case ComponentType.TEXT_INPUT:
        return { customId: field.customId, value: stringOf(value) };
      case ComponentType.RADIO_GROUP: {
        const chosen = stringOf(value);
        return { customId: field.customId, value: chosen === '' ? null : chosen };
      }
      case ComponentType.CHECKBOX:
        return { customId: field.customId, value: value === true };
      default:
        return { customId: field.customId, values: [...listOf(value)] };
    }
  });
}

/** A text input's counter shows from here on: near its limit, when it starts to matter. */
export function showsCounter(length: number, max: number): boolean {
  return length >= Math.floor(max * 0.8);
}

/**
 * What a file input lets the person pick, from a file upload's `fileTypes` (its `accept`): the
 * extensions (the browser matches them by name, as the server does), or nothing when any goes.
 */
export function fileAccept(fileTypes: readonly string[] | undefined): string | undefined {
  const allowed = allowedExtensions(fileTypes);
  return allowed === null ? undefined : [...allowed].join(',');
}

// --- Sending it --------------------------------------------------------------------------------

export type SubmitResult =
  | { readonly ok: true }
  /** `2113`: that field doesn't fit; the modal stays open to fix it. */
  | {
      readonly ok: false;
      readonly kind: 'field';
      readonly customId: string;
      readonly problem: FieldProblem;
    }
  /** `5084`: expired, already sent, or not there for this person: the modal closes. */
  | { readonly ok: false; readonly kind: 'gone' }
  /**
   * Anything else (offline, timed out, too many at once): said in the modal, which stays. `null`:
   * not the API's answer (the caller says it its way).
   */
  | { readonly ok: false; readonly kind: 'other'; readonly message: string | null };

const FIELD_CODES = new Set<ModalFieldProblem['code']>([
  'unknown_field',
  'duplicate_field',
  'missing_required',
  'wrong_type',
  'too_short',
  'too_long',
  'duplicate_value',
  'too_few',
  'too_many',
  'not_an_option',
  'unknown_reference',
  'unknown_file',
  'file_too_large',
  'file_type',
]);

/** The field a `2113` points at (`details.problem`), if it says. */
export function serverFieldProblem(
  details: unknown,
): { readonly customId: string; readonly code: ModalFieldProblem['code'] } | null {
  if (typeof details !== 'object' || details === null) return null;
  const problem = (details as { problem?: unknown }).problem;
  if (typeof problem !== 'object' || problem === null) return null;
  const { code, customId } = problem as { code?: unknown; customId?: unknown };
  if (typeof customId !== 'string' || typeof code !== 'string') return null;
  if (!FIELD_CODES.has(code as ModalFieldProblem['code'])) return null;
  return { customId, code: code as ModalFieldProblem['code'] };
}

/**
 * Sends the modal: what follows starts at once where its command or component was used, the
 * request goes, and the answer says whether the modal can close.
 */
export async function submitModal(
  open: OpenModal,
  values: ModalValues,
  /** The interaction's nonce, made by the app (a v4 UUID). */
  nonce: string,
): Promise<SubmitResult> {
  const { modal, origin } = open;
  if (origin.kind === 'command') {
    addPending({
      nonce,
      channelId: modal.channelId,
      application: origin.application,
      command: origin.command,
      contextMenu: origin.contextMenu,
    });
  } else {
    startComponentClick({
      nonce,
      messageId: origin.messageId,
      channelId: modal.channelId,
      customId: origin.customId,
      application: origin.application,
    });
  }
  try {
    const { id } = await createInteraction({
      kind: 'modal_submit',
      interactionId: modal.id,
      fields: modalSubmitFields(modal.components, values),
      nonce,
    });
    if (origin.kind === 'command') setPendingId(nonce, id);
    else setComponentClickId(nonce, id);
    return { ok: true };
  } catch (error) {
    if (origin.kind === 'command') dropPending(nonce);
    else dropComponentClick(nonce);
    if (error instanceof ApiRequestError) {
      if (error.code === ErrorCode.UNKNOWN_MODAL) return { ok: false, kind: 'gone' };
      if (error.code === ErrorCode.INVALID_MODAL_FIELDS) {
        const problem = serverFieldProblem(error.details);
        const field =
          problem === null
            ? undefined
            : modalFields(modal.components).find((item) => item.customId === problem.customId);
        if (problem !== null && field !== undefined) {
          return {
            ok: false,
            kind: 'field',
            customId: problem.customId,
            problem: problemWithLimit(field, problem.code),
          };
        }
      }
      return { ok: false, kind: 'other', message: error.message };
    }
    return { ok: false, kind: 'other', message: null };
  }
}
