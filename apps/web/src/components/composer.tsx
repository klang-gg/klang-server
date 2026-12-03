import {
  ErrorCode,
  gifMessageContent,
  type CommandValueProblem,
  type InteractionOptionInput,
  type ServerSticker,
} from '@klang/shared';
import {
  Button,
  cn,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Tooltip,
  showToast,
} from '@klang/ui';
import { ArrowUp, CornerUpLeft, Plus, Upload, X } from '@klang/ui/icons';
import { useQueryClient } from '@tanstack/react-query';
import { CircleAlert, MessagesSquare, Smile, Sticker, Vote } from 'lucide-react';
import {
  Suspense,
  forwardRef,
  lazy,
  memo,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { SafeTrans } from '../i18n/safe-trans.js';
import { ApiRequestError } from '../lib/api.js';
import type { AttachmentError, PendingAttachment } from '../lib/attachments.js';
import {
  commandEntries,
  problemOf,
  slashQuery,
  startEditor,
  type CommandEntry,
  type EditorState,
} from '../lib/commands.js';
import type { PickedEmoji } from '../lib/emojis.js';
import { useGatewayStore } from '../lib/gateway-store.js';
import {
  addPending,
  commandsKey,
  createInteraction,
  dropPending,
  setPendingId,
  useChannelCommands,
  type CommandPlace,
} from '../lib/interactions.js';
import { onMentionRequest } from '../lib/menu-actions.js';
import { NOT_COUNTING, mayReachCounter, messageLength } from '../lib/message-length.js';
import { withPastedNames, filesFromClipboard } from '../lib/paste-files.js';
import { SentDrafts } from '../lib/sent-drafts.js';
import { openSettings } from '../lib/subscription.js';
import type { MentionCandidate } from '../lib/suggestions.js';
import { isTypingKey, nothingListensToKeyboard } from '../lib/type-without-focus.js';

import { PendingAttachments } from './attachments.js';
import type { CommandEditorHandle, CommandPickerHandle } from './command-composer.js';
import { EmojiPicker, preloadEmojiPicker } from './emoji-picker.js';
import { GifPicker } from './gif-picker.js';
import { MessageLengthNote, messageLengthDescribedBy, messageWire } from './message-length.js';
import { RenderBoundary } from './render-boundary.js';
import { StickerPicker } from './sticker-picker.js';
import { SuggestionList, useSuggestions } from './suggestions.js';

/**
 * The bots' commands (docs/08, "El selector de comandos"): their own chunk, loaded with the first
 * `/` (or when the composer is focused where there can be commands), never for writing a message.
 */
/**
 * Whether that chunk has arrived (or failed: then `/` is text again). Until then, Enter in the picker
 * waits instead of sending the `/` as a message: the list may already be cached (right click ›
 * Apps asks for the same one, U8) before the chunk is here.
 */
let commandComposerFailed = false;
const loadCommandComposer = () =>
  import('./command-composer.js').catch((error: unknown) => {
    commandComposerFailed = true;
    throw error;
  });
const CommandPicker = lazy(() =>
  loadCommandComposer().then((module) => ({ default: module.CommandPicker })),
);
const CommandEditor = lazy(() =>
  loadCommandComposer().then((module) => ({ default: module.CommandEditor })),
);

/** Where the composer is, for the bots' commands: a server's channel or the DM with a bot. */
export type { CommandPlace } from '../lib/interactions.js';

/** The command being used, and the state to start its editor with (the one before a refusal). */
interface UsingCommand {
  readonly key: string;
  readonly initial: EditorState;
  /** A new editor each time it starts again (after a refusal), with its state. */
  readonly round: number;
}

export interface ComposerHandle {
  readonly focus: () => void;
  /**
   * Puts back into the field what couldn't be sent, if nothing else has started being typed:
   * a message that doesn't go out isn't lost.
   */
  readonly restore: (text: string) => void;
}

export interface ComposerProps {
  readonly placeholder: string;
  readonly canAttach: boolean;
  readonly attachments: readonly PendingAttachment[];
  readonly uploading: boolean;
  readonly attachmentError: AttachmentError | null;
  readonly replyingTo: string | null;
  readonly onCancelReply: () => void;
  readonly onRemoveAttachment: (id: string) => void;
  /** The ones chosen with the button, the dragged ones and the pasted ones. */
  readonly onPickFiles: (files: ArrayLike<File>) => void;
  readonly onTyping: (text: string) => void;
  /** Receives the text already in wire form: `<@id>`, `<@&id>`. */
  readonly onSend: (content: string) => void;
  /** Opens the create-poll dialog (docs/08, polls). Without it, there's no button. */
  readonly onCreatePoll?: (() => void) | undefined;
  /**
   * Opens the dialog of a standalone thread (docs/02, threads): only in a server channel where you
   * can open them, not inside a thread. Without it, the option isn't there.
   */
  readonly onCreateThread?: (() => void) | undefined;
  /**
   * Sends a sticker from your servers (docs/02, server stickers), like a GIF: when
   * chosen, and what's typed stays. Without it, there's no button.
   */
  readonly onSendSticker?: ((sticker: ServerSticker) => void) | undefined;
  /** Who can be mentioned with what's typed after the @. Without it, no autocomplete. */
  readonly searchCandidates?: ((query: string) => Promise<MentionCandidate[]>) | undefined;
  /** The channels that can be mentioned with what's typed after the #. Without it (a DM), none. */
  readonly searchChannels?: ((query: string) => MentionCandidate[]) | undefined;
  /** Above the composer: who's typing. */
  readonly above?: ReactNode;
  /** Inside, at the top: why the last message didn't go out, if it didn't. */
  readonly notice?: ReactNode;
  /**
   * With slowmode, until when sending isn't possible (ms; 0, it already is). Meanwhile, Enter
   * doesn't send and what's typed stays: the server would reject it (docs/02, slowmode).
   */
  readonly waitUntil?: number;
  /**
   * The bots' commands (Klang 0.0.26): a `/` at the very start opens the picker. Only in a
   * server's channel and in the DM with a bot; without it (a DM between people, a group), a `/`
   * is text.
   */
  readonly commands?: CommandPlace | undefined;
}

/**
 * The composer.
 *
 * A single piece: the reply, the attachments, the attach button, the text and sending live
 * in the same enclosure, which is what makes it read as a place to write and not as a form.
 *
 * Mentions are written the way they're read —`@Ana`— and only on sending are they turned into
 * `<@id>`. Seeing a number in the field while you type is no use to anyone.
 */
// Memoised: the conversation repaints on every scroll frame and the composer has no reason
// to repaint with it (see Conversacion).
export const Composer = memo(
  forwardRef<ComposerHandle, ComposerProps>(function Composer(
    {
      placeholder,
      canAttach,
      attachments,
      uploading,
      attachmentError,
      replyingTo,
      onCancelReply,
      onRemoveAttachment,
      onPickFiles,
      onTyping,
      onSend,
      onCreatePoll,
      onCreateThread,
      onSendSticker,
      searchCandidates,
      searchChannels,
      above,
      notice,
      waitUntil = 0,
      commands,
    },
    ref,
  ) {
    const { t } = useTranslation(['chat', 'common']);
    const [text, setText] = useState('');
    // The latest text, for `restore` (a handle that isn't remade).
    const textRef = useRef(text);
    textRef.current = text;
    const queryClient = useQueryClient();
    /** The command being used: the editor takes the text's place. */
    const [using, setUsing] = useState<UsingCommand | null>(null);
    /** Why the last command didn't go out (the API said no), until it's closed or sent. */
    const [commandError, setCommandError] = useState<string | null>(null);
    /** The text over which Escape closed the picker: it opens again with something else typed. */
    const [pickerClosedFor, setPickerClosedFor] = useState<string | null>(null);
    /** An Enter pressed before the picker was here (U8), with the text it was pressed on. */
    const [earlyEnter, setEarlyEnter] = useState<string | null>(null);
    const [panelSlot, setPanelSlot] = useState<HTMLDivElement | null>(null);
    const pickerRef = useRef<CommandPickerHandle>(null);
    const editorRef = useRef<CommandEditorHandle>(null);
    // A `/` at the very start, in a place with commands: the picker (derived from the text).
    const slash = commands !== undefined && using === null ? slashQuery(text, text.length) : null;
    const pickerOpen = slash !== null && pickerClosedFor !== text;
    const commandList = useChannelCommands(
      commands?.guildId ?? '',
      commands?.channelId ?? '',
      commands !== undefined && (pickerOpen || using !== null),
    );
    const entries = useMemo(
      () => (commandList.data === undefined ? [] : commandEntries(commandList.data)),
      [commandList.data],
    );
    const usingEntry =
      using === null ? undefined : entries.find((entry) => entry.key === using.key);
    const editing = using !== null && usingEntry !== undefined;
    const inputRef = useRef<HTMLTextAreaElement>(null);
    const fileRef = useRef<HTMLInputElement>(null);
    const mentionsRef = useRef(new Map<string, string>());
    /** What each send was as typed, for `restore` (lib/sent-drafts.ts). */
    const sentRef = useRef<SentDrafts | null>(null);
    sentRef.current ??= new SentDrafts();
    const sentDrafts = sentRef.current;
    const suggestions = useSuggestions({
      text,
      onTextChange: setText,
      fieldRef: inputRef,
      mentions: mentionsRef,
      searchCandidates,
      searchChannels,
    });
    const [emojis, setEmojis] = useState(false);
    const [gifs, setGifs] = useState(false);
    const [stickers, setStickers] = useState(false);

    /**
     * Pasting files (a screenshot, a copied image) attaches them, like the button or dragging
     * them. Whatever text comes with them (the address or the HTML of an image copied from a
     * website) isn't pasted: Discord doesn't either. Without permission, it says so.
     */
    const attachPasted = (files: readonly File[]): void => {
      if (!canAttach) {
        showToast(t('composer.cannotAttach'), { kind: 'error' });
        return;
      }
      onPickFiles(withPastedNames(files, new Date()));
    };
    // Pasting without focus lives in an effect that isn't remade: it calls the latest version.
    const attachPastedRef = useRef(attachPasted);
    attachPastedRef.current = attachPasted;

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          if (editorRef.current) editorRef.current.focus();
          else inputRef.current?.focus();
        },
        // What comes back is what was typed (`#🐛bug-reports`, `@Ana`), with its mentions, not
        // the wire form it was sent in.
        restore: (previous: string) => {
          const typed = sentDrafts.recall(previous);
          if (textRef.current !== '') return;
          for (const [seen, token] of typed.mentions) mentionsRef.current.set(seen, token);
          setText((current) => (current === '' ? typed.text : current));
        },
      }),
      [sentDrafts],
    );

    // Going into a chat and starting to type, like in Discord (lib/type-without-focus.ts): a
    // key that types, or pasting, with no field focused, goes to this one.
    useEffect(() => {
      // Neither hidden nor covered: under a screen's viewer in large, the page is `inert` and
      // what's typed goes to the viewer's chat (layout.tsx).
      const visible = (input: HTMLTextAreaElement): boolean =>
        input.getClientRects().length > 0 && input.closest('[inert]') === null;

      const onKeyDown = (event: globalThis.KeyboardEvent): void => {
        const input = inputRef.current;
        if (!input || !visible(input)) return;
        const key = {
          key: event.key,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          altKey: event.altKey,
          isComposing: event.isComposing,
          defaultPrevented: event.defaultPrevented,
          altGr: event.getModifierState('AltGraph'),
        };
        if (!isTypingKey(key) || !nothingListensToKeyboard(document)) return;
        // The push-to-talk key, if it's a letter, is still for talking.
        const settings = useGatewayStore.getState().settings;
        if (settings?.pttEnabled && settings.pttKeybind === event.code) return;
        // No `preventDefault`: the browser types the key into the freshly focused field.
        input.focus({ preventScroll: true });
        const end = input.value.length;
        input.setSelectionRange(end, end);
      };

      const onPaste = (event: ClipboardEvent): void => {
        const input = inputRef.current;
        if (!input || !visible(input) || event.defaultPrevented) return;
        if (!nothingListensToKeyboard(document)) return;
        const files = filesFromClipboard(event.clipboardData);
        if (files.length > 0) {
          event.preventDefault();
          input.focus({ preventScroll: true });
          attachPastedRef.current(files);
          return;
        }
        const pasted = event.clipboardData?.getData('text/plain') ?? '';
        if (pasted === '') return;
        event.preventDefault();
        input.focus({ preventScroll: true });
        const end = input.value.length;
        input.setSelectionRange(end, end);
        // As if it had been pasted into the field: it goes through its onChange and is undone
        // with Ctrl+Z. execCommand is deprecated, but it's the only thing that leaves it in the
        // field's history.
        // eslint-disable-next-line @typescript-eslint/no-deprecated -- see above
        document.execCommand('insertText', false, pasted);
      };

      document.addEventListener('keydown', onKeyDown);
      document.addEventListener('paste', onPaste);
      return () => {
        document.removeEventListener('keydown', onKeyDown);
        document.removeEventListener('paste', onPaste);
      };
    }, []);

    // "Mention" from a person's menu (lib/menu-actions.ts): their @name at the end of
    // what's typed, as if chosen from the list, and focus here.
    const supportsMentions = searchCandidates !== undefined;
    useEffect(() => {
      if (!supportsMentions) return;
      return onMentionRequest(({ id, name }) => {
        const input = inputRef.current;
        if (!input || input.getClientRects().length === 0) return false;
        const shown = `@${name}`;
        mentionsRef.current.set(shown, `<@${id}>`);
        setText(
          (current) => `${current}${current === '' || /\s$/.test(current) ? '' : ' '}${shown} `,
        );
        requestAnimationFrame(() => {
          input.focus({ preventScroll: true });
          input.setSelectionRange(input.value.length, input.value.length);
        });
        return true;
      });
    }, [supportsMentions]);

    const hasSomethingToSend = editing || text.trim() !== '' || attachments.length > 0;
    // The time is checked on press, not on render: the wait switches itself off
    // (lib/slowmode.ts).
    const waiting = waitUntil > 0;
    const lengthId = useId();
    // Near the limit, the count of what would go out (lib/message-length.ts); over it, it doesn't
    // send and it says why. Far from it, the text isn't converted on every key.
    const trimmed = text.trim();
    const length =
      editing || !mayReachCounter(trimmed)
        ? NOT_COUNTING
        : messageLength(messageWire(trimmed, mentionsRef.current, searchChannels));
    const tooLong = length.over > 0;

    const change = (value: string, cursor: number): void => {
      setText(value);
      if (commandError !== null && using === null) setCommandError(null);
      // Escape closed the picker over what was typed then; anything else typed opens it again.
      if (pickerClosedFor !== null && value !== pickerClosedFor) setPickerClosedFor(null);
      onTyping(value);
      suggestions.onInput(value, cursor);
    };

    /** Puts an emoji where the cursor is (or in place of what's selected). */
    const insert = (picked: PickedEmoji): void => {
      const emoji = picked.kind === 'unicode' ? picked.emoji : suggestions.emojiDisplay(picked);
      const input = inputRef.current;
      const from = input?.selectionStart ?? text.length;
      const to = input?.selectionEnd ?? text.length;
      const next = `${text.slice(0, from)}${emoji}${text.slice(to)}`;
      const position = from + emoji.length;
      setText(next);
      onTyping(next);
      requestAnimationFrame(() => {
        inputRef.current?.setSelectionRange(position, position);
      });
    };

    const send = (event?: SyntheticEvent): void => {
      event?.preventDefault();
      if (editing) {
        editorRef.current?.submit();
        return;
      }
      // With an upload halfway through it doesn't send: it would go out without the file just
      // chosen. With slowmode waiting, neither: what's typed stays for when it's time.
      if (!hasSomethingToSend || uploading || waitUntil > Date.now()) return;
      // Over the limit it stays in the field, with why under it: the API would refuse it.
      if (tooLong) return;

      const typed = trimmed;
      const wire = messageWire(typed, mentionsRef.current, searchChannels);
      sentDrafts.remember(wire, { text: typed, mentions: mentionsRef.current });
      onSend(wire);
      setText('');
      suggestions.close();
      mentionsRef.current.clear();
    };

    const onKey = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
      if (pickerOpen) {
        if (pickerRef.current?.onKeyDown(event)) return;
        // The picker isn't here yet (its chunk, or its first render): Enter waits for it rather
        // than send the `/` as text, and is used when it comes (U8: the list may already be
        // cached by right click › Apps, so this isn't only while the list arrives).
        if (!pickerRef.current && event.key === 'Enter' && !commandComposerFailed) {
          event.preventDefault();
          setEarlyEnter(text);
          return;
        }
      }
      if (suggestions.onKeyDown(event)) return;

      // Enter sends and Shift+Enter breaks the line, like in any chat.
      if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
        event.preventDefault();
        event.currentTarget.form?.requestSubmit();
      }
      if (event.key === 'Escape' && replyingTo !== null) onCancelReply();
    };

    /** A command chosen in the picker: its editor, in place of the text. */
    const pickCommand = (entry: CommandEntry): void => {
      setUsing({ key: entry.key, initial: startEditor(entry), round: (using?.round ?? 0) + 1 });
      setCommandError(null);
      setText('');
      suggestions.close();
      onTyping('');
    };

    /** Out of the editor, leaving that text (`/dado` with Backspace, to choose again). */
    const exitCommand = (rest: string): void => {
      setUsing(null);
      setCommandError(null);
      setText(rest);
      setPickerClosedFor(null);
      requestAnimationFrame(() => {
        const input = inputRef.current;
        if (!input) return;
        input.focus({ preventScroll: true });
        input.setSelectionRange(rest.length, rest.length);
      });
    };

    /**
     * Sending a command (docs/03): the row "Sending /dado…" is painted in this same frame and the
     * composer is free again; the `POST` goes behind. If the API says no, the editor comes back as
     * it was, with why: the field that's wrong (`2110`), or the sentence of the error.
     */
    const submitCommand = (
      entry: CommandEntry,
      state: EditorState,
      options: InteractionOptionInput[],
    ): void => {
      if (commands === undefined) return;
      const place = commands;
      const nonce = crypto.randomUUID();
      addPending({
        nonce,
        channelId: place.channelId,
        application: entry.application ?? {
          id: entry.command.applicationId,
          name: '',
          iconUrl: null,
        },
        command: entry.displayName,
      });
      setUsing(null);
      setCommandError(null);
      setText('');
      requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
      createInteraction({
        kind: 'command',
        commandId: entry.command.id,
        commandVersion: entry.command.version,
        channelId: place.channelId,
        options,
        nonce,
      }).then(
        ({ id }) => {
          setPendingId(nonce, id);
        },
        (error: unknown) => {
          dropPending(nonce);
          const code = error instanceof ApiRequestError ? error.code : null;
          // The list is old (the command changed or left): asked for again, and the editor finds
          // its command in the new one (or it's gone, and the sentence says so).
          if (code === ErrorCode.COMMAND_OUTDATED || code === ErrorCode.UNKNOWN_COMMAND) {
            void queryClient.invalidateQueries({ queryKey: commandsKey(place.guildId) });
          }
          const problem =
            code === ErrorCode.INVALID_COMMAND_VALUES && error instanceof ApiRequestError
              ? (error.details as { problem?: CommandValueProblem } | undefined)?.problem
              : undefined;
          // With nothing typed meanwhile, what was being used comes back: nothing is lost.
          if (inputRef.current === null || inputRef.current.value === '') {
            setUsing((previous) => ({
              key: entry.key,
              initial:
                problem === undefined ? state : { ...state, problem: problemOf(entry, problem) },
              round: (previous?.round ?? 0) + 1,
            }));
          }
          setCommandError(problem === undefined && error instanceof Error ? error.message : null);
        },
      );
    };

    // The picker's list sits where the mentions' does; the editor's panel, in the same place.
    const commandLayer =
      commands === undefined || !pickerOpen ? null : (
        <RenderBoundary fallback={null} resetKey={commands.channelId}>
          <Suspense fallback={null}>
            <CommandPicker
              ref={pickerRef}
              fieldRef={inputRef}
              query={slash}
              data={commandList.data}
              failed={commandList.isError}
              onPick={pickCommand}
              onDismiss={() => {
                setPickerClosedFor(text);
              }}
              queued={earlyEnter === text ? slash : null}
              className="absolute inset-x-4 bottom-full mb-1"
            />
          </Suspense>
        </RenderBoundary>
      );

    return (
      <div className="relative shrink-0 px-4 pb-4">
        {above}

        {pickerOpen ? null : (
          <SuggestionList
            suggestions={suggestions}
            className="absolute inset-x-4 bottom-full mb-1"
          />
        )}
        {commandLayer}
        {/* The command editor's panel goes here, above the composer (`createPortal`). */}
        {commands === undefined ? null : (
          <div ref={setPanelSlot} className="absolute inset-x-4 bottom-full mb-1 empty:hidden" />
        )}

        <form
          onSubmit={send}
          // Something written, attached or being replied to: an old web doesn't reload over it
          // (lib/web-reload.ts).
          data-unsaved={
            hasSomethingToSend || uploading || replyingTo !== null || using !== null
              ? ''
              : undefined
          }
          className="@container/composer overflow-hidden rounded-card bg-surface-raised shadow-raised ring-1 ring-inset ring-transparent transition-[box-shadow] duration-150 ease-out focus-within:ring-accent-hover/50"
        >
          {replyingTo === null ? null : (
            <div className="flex h-9 animate-[fade-in_150ms_var(--ease-out)] items-center gap-2 border-b border-line pl-3 pr-1 text-sm">
              <CornerUpLeft aria-hidden="true" className="size-3.5 text-muted" />
              <p className="min-w-0 flex-1 truncate text-secondary">
                <SafeTrans
                  t={t}
                  i18nKey="composer.replyingTo"
                  values={{ name: replyingTo }}
                  components={{ strong: <span className="font-semibold text-primary" /> }}
                />
              </p>
              <IconButton
                tooltip={false}
                label={t('composer.cancelReply')}
                size="xs"
                onClick={onCancelReply}
              >
                <X aria-hidden="true" />
              </IconButton>
            </div>
          )}

          {notice}

          {commandError === null ? null : (
            <div
              role="alert"
              className="flex animate-[fade-in_150ms_var(--ease-out)] items-start gap-2 border-b border-line py-2 pl-3 pr-1 text-sm text-secondary"
            >
              <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-danger-text" />
              <p className="min-w-0 flex-1 text-pretty">{commandError}</p>
              <IconButton
                tooltip={false}
                label={t('common:actions.close')}
                size="xs"
                onClick={() => {
                  setCommandError(null);
                }}
              >
                <X aria-hidden="true" />
              </IconButton>
            </div>
          )}

          <PendingAttachments attachments={attachments} onRemove={onRemoveAttachment} />

          {attachmentError === null ? null : (
            <p
              role="alert"
              className="flex items-baseline gap-2 px-3 pt-2 text-sm text-danger-text"
            >
              {attachmentError.text}
              {attachmentError.upgradable ? (
                <Button
                  variant="link"
                  size="sm"
                  onClick={() => {
                    openSettings('subscription');
                  }}
                >
                  {t('composer.seePlans')}
                </Button>
              ) : null}
            </p>
          )}

          {/* Narrow (a phone, the chat beside a shared screen: under 28 rem), the field takes
              its own line and the buttons go below it, + on the left and send on the right:
              in one row, four buttons left the text some 70 px. It's the width that decides,
              never what's typed, so nothing jumps while writing. A command keeps its one row
              (it has no buttons but send). */}
          <div
            className={cn(
              'flex items-end gap-1 p-1.5',
              editing ? undefined : '@max-md/composer:flex-wrap',
            )}
          >
            {editing ? (
              // A command: only its editor and sending (attachments, GIFs and emojis aren't for it).
              <span className="w-1" />
            ) : canAttach ? (
              <>
                {/* The real input is never shown: the button is what's seen and what's
                  announced. */}
                <input
                  ref={fileRef}
                  type="file"
                  multiple
                  hidden
                  onChange={(event) => {
                    const { files } = event.target;
                    if (files && files.length > 0) onPickFiles(files);
                    // So that choosing the same file twice fires again.
                    event.target.value = '';
                  }}
                />
                {onCreatePoll || onCreateThread ? (
                  // With polls or threads, the + is a short menu, like in Discord: upload a file,
                  // create a poll, start a thread. Dragging and pasting still attach without it.
                  <Menu>
                    <MenuTrigger asChild>
                      <IconButton
                        label={onCreateThread ? t('composer.addWithThread') : t('composer.add')}
                        disabled={uploading}
                        className="rounded-full"
                      >
                        {uploading ? (
                          <span className="size-4 animate-spin rounded-full border-2 border-line-strong border-t-transparent" />
                        ) : (
                          <Plus aria-hidden="true" />
                        )}
                      </IconButton>
                    </MenuTrigger>
                    <MenuContent side="top" align="start">
                      <MenuItem
                        onSelect={() => {
                          fileRef.current?.click();
                        }}
                      >
                        <Upload aria-hidden="true" />
                        {t('composer.uploadFile')}
                      </MenuItem>
                      {onCreatePoll ? (
                        <MenuItem onSelect={onCreatePoll}>
                          <Vote aria-hidden="true" />
                          {t('poll.create.open')}
                        </MenuItem>
                      ) : null}
                      {onCreateThread ? (
                        <MenuItem onSelect={onCreateThread}>
                          <MessagesSquare aria-hidden="true" />
                          {t('threads.create')}
                        </MenuItem>
                      ) : null}
                    </MenuContent>
                  </Menu>
                ) : (
                  <IconButton
                    label={t('composer.attach')}
                    disabled={uploading}
                    onClick={() => {
                      fileRef.current?.click();
                    }}
                    className="rounded-full"
                  >
                    {uploading ? (
                      <span className="size-4 animate-spin rounded-full border-2 border-line-strong border-t-transparent" />
                    ) : (
                      <Plus aria-hidden="true" />
                    )}
                  </IconButton>
                )}
              </>
            ) : onCreatePoll && onCreateThread ? (
              // Without being able to attach: a poll or a thread.
              <Menu>
                <MenuTrigger asChild>
                  <IconButton label={t('composer.addWithThread')} className="rounded-full">
                    <Plus aria-hidden="true" />
                  </IconButton>
                </MenuTrigger>
                <MenuContent side="top" align="start">
                  <MenuItem onSelect={onCreatePoll}>
                    <Vote aria-hidden="true" />
                    {t('poll.create.open')}
                  </MenuItem>
                  <MenuItem onSelect={onCreateThread}>
                    <MessagesSquare aria-hidden="true" />
                    {t('threads.create')}
                  </MenuItem>
                </MenuContent>
              </Menu>
            ) : onCreatePoll || onCreateThread ? (
              // Without being able to attach, the + does the one thing left.
              <IconButton
                label={onCreatePoll ? t('poll.create.open') : t('threads.create')}
                onClick={onCreatePoll ?? onCreateThread}
                className="rounded-full"
              >
                <Plus aria-hidden="true" />
              </IconButton>
            ) : (
              <span className="w-2" />
            )}

            {/* It grows with the text up to a cap and then scrolls. The placeholder stays on
                one line, cut with an ellipsis: on a phone "Message Luis Romero" broke in two
                and the empty field looked like it already had two lines. */}
            {editing && commands !== undefined ? (
              <RenderBoundary fallback={null} resetKey={using.round}>
                <Suspense fallback={<span className="min-h-9 flex-1" />}>
                  <CommandEditor
                    key={using.round}
                    ref={editorRef}
                    entry={usingEntry}
                    initial={using.initial}
                    channelId={commands.channelId}
                    panelSlot={panelSlot}
                    searchCandidates={searchCandidates}
                    searchChannels={searchChannels}
                    onSubmit={(state, options) => {
                      submitCommand(usingEntry, state, options);
                    }}
                    onExit={exitCommand}
                  />
                </Suspense>
              </RenderBoundary>
            ) : (
              <textarea
                ref={inputRef}
                rows={1}
                value={text}
                onChange={(event) => {
                  change(event.target.value, event.target.selectionStart);
                }}
                onKeyDown={onKey}
                onPaste={(event) => {
                  const files = filesFromClipboard(event.clipboardData);
                  if (files.length === 0) return;
                  event.preventDefault();
                  attachPasted(files);
                }}
                onBlur={() => {
                  suggestions.close();
                  if (pickerOpen) setPickerClosedFor(text);
                }}
                onFocus={() => {
                  // Where there can be commands, their chunk comes before the first `/`.
                  if (commands !== undefined) void loadCommandComposer();
                }}
                placeholder={placeholder}
                aria-label={t('composer.label')}
                aria-invalid={tooLong ? true : undefined}
                aria-describedby={messageLengthDescribedBy(lengthId, length)}
                {...suggestions.fieldProps}
                className="max-h-[40dvh] min-h-9 min-w-0 flex-1 resize-none bg-transparent px-1 py-[7px] text-lg text-primary outline-none [field-sizing:content] placeholder:truncate placeholder:text-muted placeholder-shown:truncate sm:text-message @max-md/composer:order-first @max-md/composer:basis-full @max-md/composer:px-2"
              />
            )}

            {editing ? null : (
              <>
                <Popover open={gifs} onOpenChange={setGifs}>
                  <PopoverTrigger asChild>
                    <IconButton label={t('composer.gifs')} active={gifs} className="rounded-full">
                      <span className="rounded-[4px] border-[1.5px] border-current px-[3px] text-[10px] font-bold leading-[14px] tracking-wide">
                        {t('composer.gif')}
                      </span>
                    </IconButton>
                  </PopoverTrigger>
                  <PopoverContent
                    onCloseAutoFocus={(event) => {
                      event.preventDefault();
                      inputRef.current?.focus();
                    }}
                  >
                    <GifPicker
                      onSelect={(gif) => {
                        // A GIF is sent when chosen; whatever you were typing stays.
                        setGifs(false);
                        if (waitUntil > Date.now()) return;
                        onSend(gifMessageContent(gif));
                      }}
                    />
                  </PopoverContent>
                </Popover>

                {onSendSticker ? (
                  <Popover open={stickers} onOpenChange={setStickers}>
                    <PopoverTrigger asChild>
                      <IconButton
                        label={t('composer.stickers')}
                        active={stickers}
                        className="rounded-full"
                      >
                        <Sticker aria-hidden="true" />
                      </IconButton>
                    </PopoverTrigger>
                    <PopoverContent
                      onCloseAutoFocus={(event) => {
                        event.preventDefault();
                        inputRef.current?.focus();
                      }}
                    >
                      <StickerPicker
                        onSelect={(sticker) => {
                          // Like a GIF: it's sent when chosen, and whatever you were typing stays.
                          setStickers(false);
                          if (waitUntil > Date.now()) return;
                          onSendSticker(sticker);
                        }}
                      />
                    </PopoverContent>
                  </Popover>
                ) : null}

                <Popover open={emojis} onOpenChange={setEmojis}>
                  <PopoverTrigger asChild>
                    <IconButton
                      label={t('composer.emojis')}
                      active={emojis}
                      animation="jolt"
                      onPointerEnter={preloadEmojiPicker}
                      onFocus={preloadEmojiPicker}
                      className="rounded-full"
                    >
                      <Smile aria-hidden="true" />
                    </IconButton>
                  </PopoverTrigger>
                  <PopoverContent
                    // On closing, focus goes back to the text and not to the button: you keep typing.
                    onCloseAutoFocus={(event) => {
                      event.preventDefault();
                      inputRef.current?.focus();
                    }}
                  >
                    <EmojiPicker
                      onSelect={(emoji, keepOpen) => {
                        insert(emoji);
                        if (!keepOpen) setEmojis(false);
                      }}
                    />
                  </PopoverContent>
                </Popover>
              </>
            )}

            {/* Send only appears when there's something to send. */}
            {hasSomethingToSend ? (
              <Tooltip label={t('common:actions.send')} side="top">
                <button
                  type="submit"
                  aria-label={t('common:actions.send')}
                  disabled={uploading || waiting || tooLong}
                  className="flex size-9 shrink-0 animate-[pop-in_160ms_var(--ease-out)] items-center justify-center rounded-full bg-accent text-on-accent shadow-highlight outline-none transition-[background-color,transform] duration-150 ease-out hover:bg-accent-hover active:scale-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover disabled:opacity-50 @max-md/composer:ml-auto"
                >
                  <ArrowUp aria-hidden="true" className="size-[18px]" strokeWidth={2.25} />
                </button>
              </Tooltip>
            ) : null}
          </div>

          <MessageLengthNote id={lengthId} length={length} className="-mt-1 px-3 pb-2" />
        </form>
      </div>
    );
  }),
);
