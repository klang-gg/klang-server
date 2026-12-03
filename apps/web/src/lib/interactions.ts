/**
 * Using a bot's command, after Enter (Klang 0.0.26; docs/03, "Comandos e interacciones"; docs/08,
 * "El selector de comandos"): the list of a channel's commands, cached, and what comes back
 * through the gateway only to whoever used it: "sending…", "thinking…", the failure and the
 * ephemeral messages. All of it lives here, in memory: nothing of it is stored, and a reload
 * forgets it (P5), as in Discord.
 *
 * In the message list, what's here goes as **local rows** (`useLocalRows`): a pending interaction
 * as a row of its own (`isInteractionRow`) and the ephemeral messages as messages, in their place
 * by time, merged with the channel's (`withLocalRows`). They never reach the query cache, so they
 * don't count as unread, aren't read up to, and the list's reading logic doesn't see them.
 *
 * Since 0.0.27, a bot's button or select pressed from this tab (`clicks`, by message) goes through
 * the same events: it has no row of its own, only its message's controls wait (docs/03, "Un
 * componente pulsado").
 */
import type {
  ApplicationCommandsUpdatePayload,
  EphemeralMessageDeletePayload,
  InteractionAutocompleteResultPayload,
  InteractionDeferredPayload,
  InteractionFailurePayload,
  InteractionSuccessPayload,
} from '@klang/protocol';
import {
  MessageFlag,
  fromTimestamp,
  type AutocompleteChoice,
  type ChannelCommands,
  type CommandApplication,
  type ComponentInteraction,
  type CreateInteractionInput,
  type InteractionCreated,
  type Message,
  type ModalSubmitInteraction,
} from '@klang/shared';
import { useQuery, type QueryClient } from '@tanstack/react-query';
import { create } from 'zustand';

import { api } from './api.js';

// --- The list of a channel's commands -----------------------------------------------------------

/** Where commands are used: a server's channel or the DM with a bot. */
export interface CommandPlace {
  /** The server (or the DM's), whose `APPLICATION_COMMANDS_UPDATE` drops the list. */
  readonly guildId: string;
  readonly channelId: string;
}

/** The cache key: by place (server, or DM with a bot) and channel, so a place's change drops all. */
export function commandsKey(guildId: string, channelId?: string): readonly unknown[] {
  return channelId === undefined ? ['commands', guildId] : ['commands', guildId, channelId];
}

/**
 * The commands this person can use in a channel, asked for **only when needed** (the `/` that
 * opens the picker, or an open editor) and kept until a change says otherwise: no request per
 * channel visited, and nothing polled (docs/03, `APPLICATION_COMMANDS_UPDATE`).
 */
export function useChannelCommands(guildId: string, channelId: string, enabled: boolean) {
  return useQuery({
    queryKey: commandsKey(guildId, channelId),
    queryFn: () => api.get<ChannelCommands>(`/api/v1/channels/${channelId}/commands`),
    enabled,
    staleTime: Infinity,
    gcTime: 15 * 60_000,
    retry: 1,
  });
}

/**
 * `APPLICATION_COMMANDS_UPDATE`: that place's lists are stale. Nobody asks for them now; the next
 * time the picker opens they're asked for again (an open editor keeps its command: if it changed,
 * the API says so with `2111` and it's asked for then).
 */
export function onCommandsUpdate(
  queryClient: QueryClient,
  payload: ApplicationCommandsUpdatePayload,
): void {
  void queryClient.invalidateQueries({
    queryKey: commandsKey(payload.guildId),
    refetchType: 'none',
  });
}

// --- What comes back --------------------------------------------------------------------------

export type InteractionPhase = 'sending' | 'thinking' | 'failed';

/** A command used from this tab, until its answer arrives (or it fails). */
export interface PendingInteraction {
  /** Made up by this tab; the interaction's events carry it. */
  readonly nonce: string;
  readonly channelId: string;
  /** Whose: its name and its face head the row. */
  readonly application: CommandApplication;
  /** As it was typed, in the person's language: `dado`, `config set`. */
  readonly command: string;
  /**
   * A user or message command, used from right click › Apps (U8): its row names it in quotes
   * (“Save for later”) and not as `/dado`.
   */
  readonly contextMenu?: boolean;
  /** Known with the `POST`'s answer, or with the first event. */
  readonly id: string | null;
  readonly phase: InteractionPhase;
  readonly createdAt: string;
}

/** The id of a pending interaction's row: never a snowflake, so nothing takes it as a message. */
const ROW_PREFIX = 'interaction:';

export function isInteractionRow(message: Pick<Message, 'id'>): boolean {
  return message.id.startsWith(ROW_PREFIX);
}

/** The pending interaction's nonce, from its row. */
export function rowNonce(message: Pick<Message, 'id'>): string {
  return message.id.slice(ROW_PREFIX.length);
}

/**
 * Whether a message carries "Ana used /dado" over it: a command's answer (interaction types 2
 * and 4). The answer to a pressed component (3) or a sent modal (5) also has
 * `interactionMetadata` (its `name` is a `customId`), and Discord paints no line for it.
 */
export function showsCommandUse(message: Pick<Message, 'interactionMetadata'>): boolean {
  const type = message.interactionMetadata?.type;
  return type !== undefined && type !== 3 && type !== 5;
}

export function isEphemeral(message: Pick<Message, 'flags'>): boolean {
  return (message.flags & MessageFlag.EPHEMERAL) !== 0;
}

/** Ephemeral messages kept per channel: the newest, as Discord keeps them until a reload. */
const EPHEMERAL_PER_CHANNEL = 50;

/**
 * A bot's button or select pressed from this tab (Klang 0.0.27, docs/08, "Componentes de bots"),
 * until the bot answers: the message's controls wait (the pressed one with the dots) and, if
 * nothing comes, the message says the app didn't respond. One per message: its controls are
 * off while it waits, so a second press can't race the first.
 */
export interface ComponentClick {
  readonly nonce: string;
  readonly messageId: string;
  readonly channelId: string;
  /** The pressed control. */
  readonly customId: string;
  /** Known with the `POST`'s answer, or with the first event. */
  readonly id: string | null;
  readonly phase: 'sending' | 'failed';
  /**
   * The bot's, for the "thinking…" row if it answers with a message later (callback 5): the
   * message's author.
   */
  readonly application: CommandApplication | null;
}

interface InteractionsState {
  /** By nonce. */
  readonly pending: Readonly<Record<string, PendingInteraction>>;
  /** Components pressed from this tab, by message. */
  readonly clicks: Readonly<Record<string, ComponentClick>>;
  /** By channel, oldest first. */
  readonly ephemeral: Readonly<Record<string, readonly Message[]>>;
  /** By channel: the pending rows and the ephemeral messages, in their order. Stable per channel. */
  readonly rows: Readonly<Record<string, readonly Message[]>>;
  /** The latest autocomplete answer (only the latest request's is shown). */
  readonly autocomplete: { readonly nonce: string; readonly result: AutocompleteResult } | null;
}

export const useInteractions = create<InteractionsState>(() => ({
  pending: {},
  clicks: {},
  ephemeral: {},
  rows: {},
  autocomplete: null,
}));

const NO_ROWS: readonly Message[] = [];

/** A conversation's local rows: only that channel's changes repaint it. */
export function useLocalRows(channelId: string): readonly Message[] {
  return useInteractions((state) => state.rows[channelId] ?? NO_ROWS);
}

/** A row's state, for the row itself: the others don't repaint. */
export function usePendingInteraction(nonce: string): PendingInteraction | undefined {
  return useInteractions((state) => state.pending[nonce]);
}

/** Where a local row goes by time: its id, a snowflake (the pending one, from when it was used). */
function sortKey(message: Message): bigint {
  if (isInteractionRow(message) || message.id.startsWith('pending:')) {
    return fromTimestamp(Date.parse(message.createdAt));
  }
  return BigInt(message.id);
}

/** The row of a pending interaction, as a message for the list (painted by its own component). */
function pendingRow(pending: PendingInteraction): Message {
  return {
    id: `${ROW_PREFIX}${pending.nonce}`,
    channelId: pending.channelId,
    guildId: '',
    author: null,
    type: 'default',
    content: '',
    replyToId: null,
    mentionsEveryone: false,
    mentionUserIds: [],
    mentionRoleIds: [],
    flags: 0,
    attachments: [],
    reactions: [],
    embeds: null,
    editedAt: null,
    deletedAt: null,
    createdAt: pending.createdAt,
    call: null,
    pinnedAt: null,
    automod: null,
    applicationId: pending.application.id,
  };
}

function rowsOf(
  channelId: string,
  pending: InteractionsState['pending'],
  ephemeral: InteractionsState['ephemeral'],
): readonly Message[] {
  const rows = [
    ...Object.values(pending)
      .filter((item) => item.channelId === channelId)
      .map(pendingRow),
    ...(ephemeral[channelId] ?? []),
  ];
  if (rows.length === 0) return NO_ROWS;
  return rows.sort((a, b) => {
    const delta = sortKey(a) - sortKey(b);
    return delta < 0n ? -1 : delta > 0n ? 1 : 0;
  });
}

/** The record without that key (a copy). */
function without<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
}

function update(
  change: (state: InteractionsState) => Pick<InteractionsState, 'pending' | 'ephemeral'>,
  channels: readonly string[],
): void {
  useInteractions.setState((state) => {
    const next = change(state);
    if (next.pending === state.pending && next.ephemeral === state.ephemeral) return state;
    let rows: Record<string, readonly Message[]> = { ...state.rows };
    for (const channelId of new Set(channels)) {
      const merged = rowsOf(channelId, next.pending, next.ephemeral);
      if (merged === NO_ROWS) rows = without(rows, channelId);
      else rows[channelId] = merged;
    }
    return { ...next, rows };
  });
}

/**
 * The interactions answered with a message, by id → the nonce of the row that waited for it:
 * the message takes the row's key in the list (`localRowKey`), so it's measured as the same row
 * and nothing jumps. Also the ones whose message arrived before the id was known.
 */
const answeredBy = new Map<string, string | null>();
const ANSWERED_KEPT = 200;

function noteAnswered(interactionId: string, nonce: string | null): void {
  answeredBy.delete(interactionId);
  answeredBy.set(interactionId, nonce);
  if (answeredBy.size > ANSWERED_KEPT) {
    const oldest = answeredBy.keys().next().value;
    if (oldest !== undefined) answeredBy.delete(oldest);
  }
}

/**
 * The list's key for a row: a message that answers an interaction of this tab keeps the key of
 * the row that waited for it. `null`: the usual key.
 */
export function localRowKey(message: Message): string | null {
  if (isInteractionRow(message)) return message.id;
  const id = message.interactionMetadata?.id;
  if (id === undefined) return null;
  const nonce = answeredBy.get(id);
  return nonce == null ? null : `${ROW_PREFIX}${nonce}`;
}

/**
 * The channel's messages with the local rows in their place by time. Without local rows, the same
 * array (the list doesn't recompute anything); with them, a copy, once per change.
 */
export function withLocalRows(
  messages: readonly Message[],
  rows: readonly Message[],
): readonly Message[] {
  if (rows.length === 0) return messages;
  const merged = [...messages];
  for (const row of rows) {
    const key = sortKey(row);
    let at = merged.length;
    while (at > 0) {
      const previous = merged[at - 1];
      if (previous === undefined || sortKey(previous) <= key) break;
      at--;
    }
    merged.splice(at, 0, row);
  }
  return merged;
}

/** Without any sign of life (the gateway down, a lost event), the row says so after this. */
const SENDING_SAFETY_MS = 15_000;

function findPending(
  state: InteractionsState,
  event: { readonly id: string; readonly nonce: string | null },
): PendingInteraction | undefined {
  if (event.nonce !== null) {
    const byNonce = state.pending[event.nonce];
    if (byNonce !== undefined) return byNonce;
  }
  return Object.values(state.pending).find((item) => item.id === event.id);
}

function removePending(nonce: string): void {
  const pending = useInteractions.getState().pending[nonce];
  if (pending === undefined) return;
  update(
    (state) => ({ pending: without(state.pending, nonce), ephemeral: state.ephemeral }),
    [pending.channelId],
  );
}

function patchPending(nonce: string, patch: Partial<PendingInteraction>): void {
  const pending = useInteractions.getState().pending[nonce];
  if (pending === undefined) return;
  update(
    (state) => ({
      pending: { ...state.pending, [nonce]: { ...pending, ...patch } },
      ephemeral: state.ephemeral,
    }),
    [pending.channelId],
  );
}

/** "Sending…" right after Enter: the row is painted in the same frame, before the `POST`. */
export function addPending(input: {
  readonly nonce: string;
  readonly channelId: string;
  readonly application: CommandApplication;
  readonly command: string;
  readonly contextMenu?: boolean;
}): void {
  const pending: PendingInteraction = {
    ...input,
    id: null,
    phase: 'sending',

    createdAt: new Date().toISOString(),
  };
  update(
    (state) => ({
      pending: { ...state.pending, [input.nonce]: pending },
      ephemeral: state.ephemeral,
    }),
    [input.channelId],
  );
  setTimeout(() => {
    const current = useInteractions.getState().pending[input.nonce];
    if (current?.phase === 'sending') {
      patchPending(input.nonce, { phase: 'failed' });
    }
  }, SENDING_SAFETY_MS);
}

/** The `POST` answered: the interaction's id. If its message already came, the row goes now. */
export function setPendingId(nonce: string, id: string): void {
  if (answeredBy.has(id)) {
    noteAnswered(id, nonce);
    removePending(nonce);
    return;
  }
  patchPending(nonce, { id });
}

/** The `POST` failed: the row goes (the composer says why and keeps what was typed). */
export function dropPending(nonce: string): void {
  removePending(nonce);
}

/** "Descartar" on a row that failed. */
export function dismissPending(nonce: string): void {
  removePending(nonce);
}

// --- Components pressed ---------------------------------------------------------------------

const NO_CLICK = undefined;

/** A message's pressed component, for that message's components only: the others don't repaint. */
export function useComponentClick(messageId: string): ComponentClick | undefined {
  return useInteractions((state) => state.clicks[messageId] ?? NO_CLICK);
}

function findClick(
  state: InteractionsState,
  event: { readonly id: string; readonly nonce: string | null },
): ComponentClick | undefined {
  const clicks = Object.values(state.clicks);
  return (
    (event.nonce === null ? undefined : clicks.find((click) => click.nonce === event.nonce)) ??
    clicks.find((click) => click.id === event.id)
  );
}

function setClicks(
  change: (clicks: InteractionsState['clicks']) => InteractionsState['clicks'],
): void {
  useInteractions.setState((state) => {
    const clicks = change(state.clicks);
    return clicks === state.clicks ? state : { clicks };
  });
}

/** Changes the click only if it's still that one (a newer press on the message wins). */
function patchClick(nonce: string, patch: Partial<ComponentClick>): void {
  setClicks((clicks) => {
    const click = Object.values(clicks).find((item) => item.nonce === nonce);
    return click === undefined ? clicks : { ...clicks, [click.messageId]: { ...click, ...patch } };
  });
}

function removeClick(nonce: string): void {
  setClicks((clicks) => {
    const click = Object.values(clicks).find((item) => item.nonce === nonce);
    return click === undefined ? clicks : without(clicks, click.messageId);
  });
}

/**
 * The press, in the same frame as the click and before the `POST`: the message's controls wait.
 * Without any sign of life in 15 s, it says the app didn't respond, as a command's row does.
 */
export function startComponentClick(input: Omit<ComponentClick, 'id' | 'phase'>): void {
  setClicks((clicks) => ({
    ...clicks,
    [input.messageId]: { ...input, id: null, phase: 'sending' },
  }));
  setTimeout(() => {
    const current = useInteractions.getState().clicks[input.messageId];
    if (current?.nonce === input.nonce && current.phase === 'sending') {
      patchClick(input.nonce, { phase: 'failed' });
    }
  }, SENDING_SAFETY_MS);
}

/** The `POST` answered: the interaction's id, to match events that come without the nonce. */
export function setComponentClickId(nonce: string, id: string): void {
  patchClick(nonce, { id });
}

/** The `POST` failed (the API said no): the controls are back; the toast says why. */
export function dropComponentClick(nonce: string): void {
  removeClick(nonce);
}

/** "Dismiss" under a message whose app didn't respond. */
export function dismissComponentClick(messageId: string): void {
  setClicks((clicks) => (messageId in clicks ? without(clicks, messageId) : clicks));
}

/**
 * The bot answered a press with "thinking…" (callback 5): its message is coming as a new one, so
 * the controls are back and, where it'll appear, the row of a command that thinks. An update of
 * the message itself (callbacks 6 and 7) ends with `INTERACTION_SUCCESS` instead.
 */
function clickDeferred(click: ComponentClick, payload: InteractionDeferredPayload): void {
  removeClick(click.nonce);
  if (click.application === null) return;
  const pending: PendingInteraction = {
    nonce: click.nonce,
    channelId: click.channelId,
    application: click.application,
    command: '',
    id: payload.id,
    phase: 'thinking',
    createdAt: new Date().toISOString(),
  };
  update(
    (state) => ({
      pending: { ...state.pending, [click.nonce]: pending },
      ephemeral: state.ephemeral,
    }),
    [click.channelId],
  );
}

export function onInteractionSuccess(payload: InteractionSuccessPayload): void {
  const click = findClick(useInteractions.getState(), payload);
  if (click !== undefined) {
    removeClick(click.nonce);
    return;
  }
  const pending = findPending(useInteractions.getState(), payload);
  if (pending === undefined) return;
  // Its message, if there's one, always comes before (docs/03, the order of what arrives): what
  // is left (a "thinking…" whose @original was deleted) goes now.
  if (answeredBy.has(payload.id)) noteAnswered(payload.id, pending.nonce);
  removePending(pending.nonce);
}

export function onInteractionDeferred(payload: InteractionDeferredPayload): void {
  const click = findClick(useInteractions.getState(), payload);
  if (click !== undefined) {
    if (!answeredBy.has(payload.id)) clickDeferred(click, payload);
    else removeClick(click.nonce);
    return;
  }
  const pending = findPending(useInteractions.getState(), payload);
  if (pending === undefined || answeredBy.has(payload.id)) return;
  patchPending(pending.nonce, { id: payload.id, phase: 'thinking' });
}

export function onInteractionFailure(payload: InteractionFailurePayload): void {
  const state = useInteractions.getState();
  // An autocomplete request the bot didn't answer: no suggestions, and typing goes on.
  if (payload.nonce !== null && state.autocomplete?.nonce === payload.nonce) {
    useInteractions.setState({ autocomplete: { nonce: payload.nonce, result: 'failed' } });
    return;
  }
  const click = findClick(state, payload);
  if (click !== undefined) {
    patchClick(click.nonce, { id: payload.id, phase: 'failed' });
    return;
  }
  const pending = findPending(state, payload);
  if (pending === undefined) return;
  patchPending(pending.nonce, { id: payload.id, phase: 'failed' });
}

/**
 * A message of the channel (`MESSAGE_CREATE`) that answers an interaction: the row that waited
 * for it goes, in the same render as the message comes (both from the same event).
 */
export function onInteractionMessage(message: Message): void {
  const id = message.interactionMetadata?.id;
  if (id === undefined) return;
  const state = useInteractions.getState();
  const pending =
    (message.nonce == null ? undefined : state.pending[message.nonce]) ??
    Object.values(state.pending).find((item) => item.id === id);
  noteAnswered(id, pending?.nonce ?? null);
  if (pending !== undefined) removePending(pending.nonce);
}

/** An autocomplete request's answer: on its way, the suggestions, or none (the bot didn't answer). */
export type AutocompleteResult = readonly AutocompleteChoice[] | 'waiting' | 'failed';

/** The request whose answer is wanted: an older one's is ignored when it arrives. */
export function startAutocomplete(nonce: string): void {
  useInteractions.setState({ autocomplete: { nonce, result: 'waiting' } });
}

export function onAutocompleteResult(payload: InteractionAutocompleteResultPayload): void {
  if (payload.nonce === null || useInteractions.getState().autocomplete?.nonce !== payload.nonce) {
    return;
  }
  useInteractions.setState({ autocomplete: { nonce: payload.nonce, result: payload.choices } });
}

/** That request's answer, or null if it isn't the latest one asked for. */
export function useAutocompleteResult(nonce: string | null): AutocompleteResult | null {
  return useInteractions((state) =>
    nonce !== null && state.autocomplete?.nonce === nonce ? state.autocomplete.result : null,
  );
}

/**
 * `EPHEMERAL_MESSAGE_CREATE` and `_UPDATE`: only yours, in your tabs' memory until a reload. The
 * first one of an interaction takes the place of its row.
 */
export function onEphemeralMessage(message: Message): void {
  const id = message.interactionMetadata?.id;
  const state = useInteractions.getState();
  const pending =
    (message.nonce == null ? undefined : state.pending[message.nonce]) ??
    (id === undefined ? undefined : Object.values(state.pending).find((item) => item.id === id));
  if (id !== undefined) noteAnswered(id, pending?.nonce ?? null);
  update(
    (current) => {
      const list = current.ephemeral[message.channelId] ?? [];
      const known = list.some((item) => item.id === message.id);
      const next = known
        ? list.map((item) => (item.id === message.id ? message : item))
        : [...list, message].slice(-EPHEMERAL_PER_CHANNEL);
      return {
        pending: pending === undefined ? current.pending : without(current.pending, pending.nonce),
        ephemeral: { ...current.ephemeral, [message.channelId]: next },
      };
    },
    [message.channelId, ...(pending === undefined ? [] : [pending.channelId])],
  );
}

/** `EPHEMERAL_MESSAGE_DELETE` (the bot deleted it) and "Descartar" (only here). */
export function removeEphemeral(payload: EphemeralMessageDeletePayload): void {
  const list = useInteractions.getState().ephemeral[payload.channelId];
  if (list?.some((item) => item.id === payload.id) !== true) return;
  update(
    (state) => {
      const rest = (state.ephemeral[payload.channelId] ?? []).filter(
        (item) => item.id !== payload.id,
      );
      const ephemeral =
        rest.length === 0
          ? without(state.ephemeral, payload.channelId)
          : { ...state.ephemeral, [payload.channelId]: rest };
      return { pending: state.pending, ephemeral };
    },
    [payload.channelId],
  );
}

// --- Using one ------------------------------------------------------------------------------

/** `POST /api/v1/interactions`: the id comes back; the rest, through the gateway. */
export function createInteraction(
  input: CreateInteractionInput | ComponentInteraction | ModalSubmitInteraction,
): Promise<InteractionCreated> {
  return api.post<InteractionCreated>('/api/v1/interactions', input);
}
