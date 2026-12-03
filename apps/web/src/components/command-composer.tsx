/**
 * The bots' slash commands in the composer (Klang 0.0.26; docs/08, "El selector de comandos";
 * docs/12, B.8): the picker that opens with a `/` at the very start, and the editor that takes the
 * text's place once a command is chosen (its chip and a field per option, in the composer's line,
 * as in Discord).
 *
 * Its own chunk (`composer.tsx` loads it with the first `/`): most people never use a command, and
 * nobody should download this to write a message. The state that outlives it (what was sent and
 * what comes back) is in lib/interactions.ts; what can be tested alone, in lib/commands.ts.
 */
import type {
  ChannelCommandChoice,
  ChannelCommandOption,
  ChannelCommands,
  CommandApplication,
  InteractionOptionInput,
} from '@klang/shared';
import { Avatar, IconButton, Skeleton, cn } from '@klang/ui';
import { Plus, X } from '@klang/ui/icons';
import { useVirtualizer } from '@tanstack/react-virtual';
import { CircleAlert, Hash, Volume2 } from 'lucide-react';
import {
  forwardRef,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import {
  autocompleteOptions,
  buildOptions,
  channelFits,
  commandEntries,
  editorReducer,
  fieldKind,
  hasSeveralApps,
  isPicked,
  matchingChoices,
  optionOf,
  optionalLeft,
  rankCommands,
  type CommandEntry,
  type EditorProblem,
  type EditorState,
  type FieldKind,
  type PickedValue,
  type RankedEntry,
} from '../lib/commands.js';
import {
  createInteraction,
  startAutocomplete,
  useAutocompleteResult,
} from '../lib/interactions.js';
import { hex } from '../lib/servers.js';
import type { MentionCandidate } from '../lib/suggestions.js';

import { BotTag } from './bot-tag.js';

/** The picker's rows: two lines, the name and the description. */
const ROW_HEIGHT = 48;
const ROW_GAP = 2;
/** How long typing has to pause before asking the bot for suggestions. */
const AUTOCOMPLETE_PAUSE_MS = 250;
/** The same for the people search (it may ask the gateway): the mentions' pause. */
const SEARCH_PAUSE_MS = 80;

/** The letters that matched, lit with the dissolved accent: what you asked for (docs/08). */
function Highlighted({
  text,
  ranges,
}: {
  readonly text: string;
  readonly ranges: RankedEntry['ranges'];
}): ReactNode {
  if (ranges.length === 0) return text;
  const pieces: ReactNode[] = [];
  let at = 0;
  for (const [start, end] of ranges) {
    if (start > at) pieces.push(text.slice(at, start));
    pieces.push(
      <mark key={start} className="bg-transparent text-accent-text">
        {text.slice(start, end)}
      </mark>,
    );
    at = end;
  }
  if (at < text.length) pieces.push(text.slice(at));
  return pieces;
}

function AppIcon({
  application,
  size = 'sm',
}: {
  readonly application: CommandApplication | null;
  readonly size?: 'xs' | 'sm';
}) {
  return <Avatar name={application?.name ?? '?'} src={application?.iconUrl ?? null} size={size} />;
}

/** A line of keys, quiet, at the foot of a list (as in the quick switcher). Not on a phone. */
function Keys({ hints }: { readonly hints: readonly (readonly [string, string])[] }) {
  return (
    <div className="flex shrink-0 items-center justify-end gap-4 border-t border-line px-3 py-2 text-xs text-muted max-sm:hidden">
      {hints.map(([key, label]) => (
        <span key={label} className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <kbd className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[5px] bg-surface-hover px-1 font-sans text-2xs font-medium text-secondary">
            {key}
          </kbd>
          {label}
        </span>
      ))}
    </div>
  );
}

const PANEL =
  'z-20 flex animate-[pop-in_140ms_var(--ease-out)] flex-col overflow-hidden rounded-card bg-surface-overlay shadow-overlay';

// --- The picker ------------------------------------------------------------------------------

export interface CommandPickerHandle {
  /** The list's keys. Returns whether the key was its own. */
  readonly onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
}

export interface CommandPickerProps {
  /** The composer's field, which drives the list (its `aria-activedescendant`). */
  readonly fieldRef: RefObject<HTMLTextAreaElement | null>;
  /** What's typed after the `/`. */
  readonly query: string;
  readonly data: ChannelCommands | undefined;
  readonly failed: boolean;
  readonly onPick: (entry: CommandEntry) => void;
  /** Escape: closed until something else is typed. */
  readonly onDismiss: () => void;
  /**
   * An Enter pressed for this query before the picker was here (its chunk on its way): used as
   * soon as it is, like one pressed while the list arrives.
   */
  readonly queued?: string | null;
  readonly className?: string;
}

/**
 * The list of the commands that can be used here (docs/08): each with its app's face, `/name`
 * and its options, and the description below; with several apps, whose it is on the right. It
 * filters as you type, the arrows choose, Tab or Enter use it, Escape closes it. The focus stays
 * in the composer, as with the mentions.
 */
export const CommandPicker = forwardRef<CommandPickerHandle, CommandPickerProps>(
  function CommandPicker(
    { fieldRef, query, data, failed, onPick, onDismiss, queued: early = null, className },
    ref,
  ) {
    const { t } = useTranslation('chat');
    const entries = useMemo(() => (data === undefined ? [] : commandEntries(data)), [data]);
    const ranked = useMemo(() => rankCommands(entries, query), [entries, query]);
    const several = useMemo(() => hasSeveralApps(entries), [entries]);
    // The highlighted row, for this query: what's typed puts it back on the first one.
    const [highlight, setHighlight] = useState({ query, index: 0 });
    const selected =
      highlight.query === query ? Math.min(highlight.index, Math.max(0, ranked.length - 1)) : 0;
    const listId = useId();
    const optionId = (index: number): string => `${listId}-${String(index)}`;
    const scroller = useRef<HTMLDivElement>(null);
    const virtualizer = useVirtualizer({
      count: ranked.length,
      getScrollElement: () => scroller.current,
      estimateSize: () => ROW_HEIGHT,
      gap: ROW_GAP,
      overscan: 6,
      paddingStart: 4,
      paddingEnd: 4,
      scrollPaddingStart: 4,
      scrollPaddingEnd: 4,
    });

    const loading = data === undefined && !failed;
    const typed = query.trim();
    // Nothing to show: with no commands at all, only the bare `/` says so; and a `/` followed by
    // a sentence (`/shrug and so on`) is text, so it closes.
    const shows = loading
      ? true
      : failed
        ? typed === ''
        : entries.length === 0
          ? typed === ''
          : ranked.length > 0 || !typed.includes(' ');
    const usable = !loading && !failed && ranked.length > 0;

    const choose = (index: number): void => {
      setHighlight({ query, index });
      virtualizer.scrollToIndex(index, { align: 'auto' });
    };
    const use = (index: number): void => {
      const entry = ranked[index]?.entry;
      if (entry === undefined || entry.needsFile) return;
      onPick(entry);
    };

    // Enter pressed while the list was still arriving: the first row is used when it comes, if
    // nothing else was typed meanwhile (typing /dado and Enter fast doesn't lose the Enter).
    const [queued, setQueued] = useState<string | null>(early);
    const latestUse = useRef(use);
    latestUse.current = use;
    useEffect(() => {
      if (loading || queued === null) return;
      setQueued(null);
      if (queued === query) latestUse.current(0);
    }, [loading, queued, query]);

    useImperativeHandle(ref, () => ({
      onKeyDown: (event) => {
        if (!shows) return false;
        if (event.key === 'Escape') {
          event.preventDefault();
          onDismiss();
          return true;
        }
        // Still arriving: Enter waits instead of sending the `/` as a message.
        if (loading) {
          if (event.key === 'Enter' || event.key === 'Tab') {
            event.preventDefault();
            setQueued(query);
            return true;
          }
          return false;
        }
        if (!usable) return false;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const step = event.key === 'ArrowDown' ? 1 : -1;
          choose((selected + step + ranked.length) % ranked.length);
          return true;
        }
        if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
          if (event.nativeEvent.isComposing) return false;
          event.preventDefault();
          use(selected);
          return true;
        }
        return false;
      },
    }));

    // The field says which list it drives and which row is lit: it keeps the focus (docs/08).
    const activeId = shows && usable ? optionId(selected) : null;
    useEffect(() => {
      const field = fieldRef.current;
      if (field === null) return;
      if (activeId === null) {
        field.removeAttribute('aria-activedescendant');
        field.removeAttribute('aria-controls');
        return;
      }
      field.setAttribute('aria-controls', listId);
      field.setAttribute('aria-activedescendant', activeId);
      return () => {
        field.removeAttribute('aria-activedescendant');
        field.removeAttribute('aria-controls');
      };
    }, [fieldRef, activeId, listId]);

    if (!shows) return null;

    return (
      <div
        data-command-picker=""
        // The focus stays in the composer: the list is driven from there.
        onMouseDown={(event) => {
          event.preventDefault();
        }}
        className={cn(PANEL, className)}
      >
        {loading ? (
          <div aria-hidden="true" className="flex flex-col gap-0.5 p-1">
            {[0, 1, 2].map((row) => (
              <div key={row} className="flex h-12 items-center gap-3 px-2.5">
                <Skeleton className="size-6 rounded-full" />
                <div className="flex flex-1 flex-col gap-1.5">
                  <Skeleton className="h-3 w-28" />
                  <Skeleton className="h-2.5 w-48" />
                </div>
              </div>
            ))}
          </div>
        ) : !usable ? (
          <p role="status" className="px-4 py-3 text-sm text-muted text-pretty">
            {failed
              ? t('commands.picker.failed')
              : entries.length === 0
                ? t('commands.picker.empty')
                : t('commands.picker.nothing', { query: typed })}
          </p>
        ) : (
          <>
            <div
              ref={scroller}
              className="min-h-0 overflow-y-auto overscroll-contain"
              style={{ maxHeight: 'min(18rem, 40dvh)' }}
            >
              <div
                id={listId}
                role="listbox"
                aria-label={t('commands.picker.label')}
                className="relative mx-1"
                style={{ height: virtualizer.getTotalSize() }}
              >
                {virtualizer.getVirtualItems().map((row) => {
                  const item = ranked[row.index];
                  if (item === undefined) return null;
                  return (
                    <PickerRow
                      key={item.entry.key}
                      id={optionId(row.index)}
                      ranked={item}
                      several={several}
                      selected={row.index === selected}
                      top={row.start}
                      onHover={() => {
                        if (row.index !== selected) setHighlight({ query, index: row.index });
                      }}
                      onChoose={() => {
                        use(row.index);
                      }}
                    />
                  );
                })}
              </div>
            </div>
            <Keys
              hints={[
                ['↑ ↓', t('commands.picker.keys.choose')],
                [t('commands.picker.keys.enterKey'), t('commands.picker.keys.use')],
              ]}
            />
          </>
        )}
      </div>
    );
  },
);

function PickerRow({
  id,
  ranked,
  several,
  selected,
  top,
  onHover,
  onChoose,
}: {
  readonly id: string;
  readonly ranked: RankedEntry;
  readonly several: boolean;
  readonly selected: boolean;
  readonly top: number;
  readonly onHover: () => void;
  readonly onChoose: () => void;
}) {
  const { t } = useTranslation('chat');
  const { entry, ranges } = ranked;
  const required = entry.options.filter((option) => option.required === true);
  const optional = entry.options.filter((option) => option.required !== true);
  return (
    <div
      id={id}
      role="option"
      aria-selected={selected}
      aria-disabled={entry.needsFile || undefined}
      data-command={entry.name}
      onPointerMove={onHover}
      onClick={onChoose}
      className={cn(
        'absolute inset-x-0 flex select-none items-center gap-3 rounded-ui px-2.5 transition-colors duration-100 ease-out',
        entry.needsFile ? 'cursor-not-allowed' : 'cursor-pointer',
        selected && 'bg-surface-hover',
      )}
      style={{ top, height: ROW_HEIGHT }}
    >
      <span className={cn('shrink-0', entry.needsFile && 'opacity-60')}>
        <AppIcon application={entry.application} />
      </span>
      <span className={cn('flex min-w-0 flex-1 flex-col', entry.needsFile && 'opacity-60')}>
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0 text-base font-medium text-primary">
            /<Highlighted text={entry.displayName} ranges={ranges} />
          </span>
          {entry.options.length > 0 ? (
            <span className="min-w-0 truncate text-sm">
              {required.map((option) => (
                <span key={option.name} className="mr-1.5 text-secondary">
                  {option.displayName}
                </span>
              ))}
              {optional.map((option) => (
                <span key={option.name} className="mr-1.5 text-muted">
                  {option.displayName}
                </span>
              ))}
            </span>
          ) : null}
        </span>
        <span className="truncate text-sm text-muted">
          {entry.needsFile ? t('commands.picker.needsFile') : entry.description}
        </span>
      </span>
      {several ? (
        <span className="max-w-[30%] shrink-0 truncate text-xs text-muted">
          {entry.application?.name}
        </span>
      ) : null}
    </div>
  );
}

// --- The editor ------------------------------------------------------------------------------

export interface CommandEditorHandle {
  readonly focus: () => void;
  /** Enter or the send button: checks it and, if it's fine, sends it. */
  readonly submit: () => void;
}

export interface CommandEditorProps {
  readonly entry: CommandEntry;
  readonly initial: EditorState;
  readonly channelId: string;
  /** Where the panel above the composer goes (outside the composer, which cuts what overflows). */
  readonly panelSlot: HTMLElement | null;
  readonly searchCandidates?: ((query: string) => Promise<MentionCandidate[]>) | undefined;
  readonly searchChannels?: ((query: string) => MentionCandidate[]) | undefined;
  /** Checked: what's sent and the state to come back to if the API says no. */
  readonly onSubmit: (state: EditorState, options: InteractionOptionInput[]) => void;
  /** Out of the editor, with the text it leaves in the composer (`/dado` with Backspace). */
  readonly onExit: (text: string) => void;
}

/** One of a field's list: what's sent and what's seen. */
interface Candidate extends PickedValue {
  readonly key: string;
  /** People, with their face; channels, with their sign; roles, with their colour. */
  readonly mention?: MentionCandidate;
}

/** What a field's list shows now: its options, or why there are none. */
type FieldList =
  | { readonly kind: 'none' }
  | { readonly kind: 'waiting' }
  | { readonly kind: 'empty'; readonly free: boolean }
  | { readonly kind: 'list'; readonly items: readonly Candidate[] };

/**
 * The people, roles and channels that fit a field, with the mentions' search: the composer's,
 * with its pause, so the gateway isn't asked on every key.
 */
function useReferenceSearch(
  kind: FieldKind | null,
  option: ChannelCommandOption | undefined,
  text: string,
  searchCandidates: CommandEditorProps['searchCandidates'],
  searchChannels: CommandEditorProps['searchChannels'],
): readonly Candidate[] | null {
  const people = kind === 'user' || kind === 'role' || kind === 'mentionable';
  const query = text.replace(/^[@#]/, '');
  const [found, setFound] = useState<{ query: string; items: MentionCandidate[] } | null>(null);
  const searchRef = useRef(searchCandidates);
  searchRef.current = searchCandidates;

  // Asynchronous (it may ask the gateway), so it lives in an effect; what's painted is computed
  // from its result, as in the mentions (components/suggestions.tsx).
  useEffect(() => {
    if (!people) return;
    const search = searchRef.current;
    if (!search) return;
    let current = true;
    const timer = setTimeout(() => {
      void search(query).then((items) => {
        if (current) setFound({ query, items });
      });
    }, SEARCH_PAUSE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [people, query]);

  if (kind === 'channel') {
    return (searchChannels?.(query) ?? [])
      .filter(
        (channel) => option === undefined || channelFits(option, channel.voice ? 'voice' : 'text'),
      )
      .slice(0, 8)
      .map((channel) => ({
        key: `channel:${channel.id}`,
        value: channel.id,
        label: `#${channel.name}`,
        mention: channel,
      }));
  }
  if (!people || found === null) return people ? null : [];
  return found.items
    .filter((item) =>
      kind === 'user'
        ? item.kind === 'user'
        : kind === 'role'
          ? item.kind === 'role'
          : item.kind === 'user' || item.kind === 'role',
    )
    .slice(0, 8)
    .map((item) => ({
      key: `${item.kind}:${item.id}`,
      value: item.id,
      label: `@${item.name}`,
      mention: item,
    }));
}

/**
 * The command being used: its chip and a field per option, in the composer's line (Discord's
 * way). The required ones come first and can't be removed; the optional ones are added with
 * their "+" and removed with their X. Above the composer, the panel says what the field asks for
 * and offers its list (choices, yes/no, people, channels, roles or the bot's suggestions).
 * Tab goes to the next field, Enter sends (or takes what's lit in the list), Backspace on an
 * empty first field goes back to the text.
 */
export const CommandEditor = forwardRef<CommandEditorHandle, CommandEditorProps>(
  function CommandEditor(
    { entry, initial, channelId, panelSlot, searchCandidates, searchChannels, onSubmit, onExit },
    ref,
  ) {
    const { t } = useTranslation('chat');
    const isRequired = (name: string): boolean =>
      entry.options.find((option) => option.name === name)?.required === true;
    const [state, dispatch] = useReducer(
      (current: EditorState, action: Parameters<typeof editorReducer>[1]) =>
        editorReducer(current, action, isRequired),
      initial,
    );
    const inputs = useRef<(HTMLInputElement | null)[]>([]);
    const rootRef = useRef<HTMLDivElement>(null);
    const [focused, setFocused] = useState(true);
    const listId = useId();

    const field = state.fields[state.focus];
    const option = field === undefined ? undefined : optionOf(entry, field);
    const kind = option === undefined ? null : fieldKind(option);
    const listKey = `${String(state.focus)}|${field?.text ?? ''}`;
    const [highlight, setHighlight] = useState({ key: listKey, index: 0 });
    const [closedFor, setClosedFor] = useState<string | null>(null);

    // The bot's suggestions while typing an option with autocomplete: one request per pause, and
    // only the latest one's answer counts (lib/interactions.ts).
    const [autocompleteNonce, setAutocompleteNonce] = useState<string | null>(null);
    const autocomplete = useAutocompleteResult(autocompleteNonce);
    const wantsSuggestions = option?.autocomplete === true && field?.picked === null;
    const stateRef = useRef(state);
    stateRef.current = state;
    useEffect(() => {
      if (!wantsSuggestions) return;
      const timer = setTimeout(() => {
        const options = autocompleteOptions(entry, stateRef.current, stateRef.current.focus);
        if (options === null) return;
        const nonce = crypto.randomUUID();
        startAutocomplete(nonce);
        setAutocompleteNonce(nonce);
        createInteraction({
          kind: 'autocomplete',
          commandId: entry.command.id,
          commandVersion: entry.command.version,
          channelId,
          options,
          nonce,
        }).catch(() => {
          // No suggestions (a limit, a changed command): typing goes on, and Enter says why.
          setAutocompleteNonce(null);
        });
      }, AUTOCOMPLETE_PAUSE_MS);
      return () => {
        clearTimeout(timer);
      };
    }, [wantsSuggestions, listKey, entry, channelId]);

    const references = useReferenceSearch(
      kind,
      option,
      field?.text ?? '',
      searchCandidates,
      searchChannels,
    );

    const yes = t('commands.editor.yes');
    const no = t('commands.editor.no');
    const list: FieldList = (() => {
      if (option === undefined || field === undefined || kind === null) return { kind: 'none' };
      const typed = field.picked === null ? field.text : '';
      if (kind === 'choice') {
        const items = matchingChoices(option.choices ?? [], typed).map(
          (choice: ChannelCommandChoice) => ({
            key: `choice:${String(choice.value)}`,
            value: choice.value,
            label: choice.name,
          }),
        );
        return items.length > 0 ? { kind: 'list', items } : { kind: 'empty', free: false };
      }
      if (kind === 'boolean') {
        const items = matchingChoices(
          [
            { key: 'true', value: true, label: yes, name: yes },
            { key: 'false', value: false, label: no, name: no },
          ],
          typed,
        );
        return items.length > 0 ? { kind: 'list', items } : { kind: 'empty', free: false };
      }
      if (kind === 'user' || kind === 'role' || kind === 'mentionable' || kind === 'channel') {
        if (references === null) return { kind: 'waiting' };
        return references.length > 0
          ? { kind: 'list', items: references }
          : { kind: 'empty', free: false };
      }
      if (wantsSuggestions) {
        if (autocomplete === null || autocomplete === 'waiting') return { kind: 'waiting' };
        if (autocomplete === 'failed' || autocomplete.length === 0) {
          return { kind: 'empty', free: true };
        }
        return {
          kind: 'list',
          items: autocomplete.map((choice) => ({
            key: `suggestion:${String(choice.value)}`,
            value: choice.value,
            label: choice.name,
          })),
        };
      }
      return { kind: 'none' };
    })();
    const items = list.kind === 'list' && closedFor !== listKey ? list.items : [];
    const selected =
      highlight.key === listKey ? Math.min(highlight.index, Math.max(0, items.length - 1)) : 0;

    // The field with the focus, in the DOM too: a choice, Tab or Backspace move it.
    useEffect(() => {
      if (state.focus === -1) rootRef.current?.focus({ preventScroll: true });
      else inputs.current[state.focus]?.focus({ preventScroll: true });
    }, [state.focus, state.fields.length]);

    const submit = (): void => {
      const built = buildOptions(entry, state);
      if (!built.ok) {
        dispatch({ type: 'problem', problem: built.problem });
        // The same field keeps the focus: the effect above doesn't run, so it's put back here.
        const index = state.fields.findIndex((item) => item.name === built.problem.field);
        if (index !== -1) inputs.current[index]?.focus({ preventScroll: true });
        return;
      }
      onSubmit(state, built.options);
    };

    useImperativeHandle(ref, () => ({
      focus: () => {
        if (state.focus === -1) rootRef.current?.focus({ preventScroll: true });
        else inputs.current[state.focus]?.focus({ preventScroll: true });
      },
      submit,
    }));

    const pick = (index: number, candidate: Candidate): void => {
      dispatch({ type: 'pick', index, picked: { value: candidate.value, label: candidate.label } });
    };

    const onFieldKey = (event: KeyboardEvent<HTMLInputElement>, index: number): void => {
      if (event.nativeEvent.isComposing) return;
      const current = state.fields[index];
      if (current === undefined) return;
      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && items.length > 0) {
        event.preventDefault();
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setHighlight({ key: listKey, index: (selected + step + items.length) % items.length });
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        const candidate = items[selected];
        if (candidate !== undefined && current.picked === null) pick(index, candidate);
        else submit();
        return;
      }
      if (event.key === 'Tab' && !event.shiftKey) {
        const candidate = items[selected];
        if (candidate !== undefined && current.picked === null) {
          event.preventDefault();
          pick(index, candidate);
          return;
        }
        if (index < state.fields.length - 1) {
          event.preventDefault();
          dispatch({ type: 'focus', index: index + 1 });
        }
        return;
      }
      if (event.key === 'Tab' && event.shiftKey && index > 0) {
        event.preventDefault();
        dispatch({ type: 'focus', index: index - 1 });
        return;
      }
      if (event.key === 'Escape' && items.length > 0) {
        event.preventDefault();
        setClosedFor(listKey);
        return;
      }
      const input = event.currentTarget;
      if (
        event.key === 'Backspace' &&
        input.selectionStart === 0 &&
        input.selectionEnd === 0 &&
        current.text === ''
      ) {
        event.preventDefault();
        if (!isRequired(current.name)) dispatch({ type: 'remove', index });
        else if (index > 0) dispatch({ type: 'focus', index: index - 1 });
        else onExit(`/${entry.displayName}`);
      }
    };

    const left = optionalLeft(entry, state);

    return (
      <div
        ref={rootRef}
        tabIndex={-1}
        role="group"
        aria-label={t('commands.editor.label', { command: entry.displayName })}
        data-command-editor={entry.name}
        onFocus={() => {
          setFocused(true);
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
        }}
        onKeyDown={(event) => {
          // A command without options (or the focus out of the fields): Enter sends it.
          if (event.target !== event.currentTarget) return;
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            submit();
          } else if (event.key === 'Backspace') {
            event.preventDefault();
            onExit(`/${entry.displayName}`);
          }
        }}
        className="flex min-h-9 min-w-0 flex-1 flex-wrap items-center gap-1.5 px-1 py-1 outline-none"
      >
        <span
          data-command-chip=""
          className="inline-flex h-7 max-w-full shrink-0 items-center gap-1.5 rounded-ui bg-surface-hover pl-1.5 pr-0.5 text-base font-medium text-primary"
        >
          <AppIcon application={entry.application} size="xs" />
          <span className="truncate">/{entry.displayName}</span>
          <IconButton
            tooltip={false}
            label={t('commands.editor.remove')}
            size="xs"
            onClick={() => {
              onExit('');
            }}
          >
            <X aria-hidden="true" />
          </IconButton>
        </span>

        {state.fields.map((item, index) => {
          const definition = optionOf(entry, item);
          if (definition === undefined) return null;
          const itemKind = fieldKind(definition);
          const required = definition.required === true;
          const invalid = state.problem?.field === item.name;
          const active = index === state.focus;
          const hasList = active && items.length > 0;
          return (
            <span
              key={item.name}
              data-option={item.name}
              data-invalid={invalid || undefined}
              className={cn(
                'inline-flex h-7 min-w-0 max-w-full items-center rounded-ui bg-surface-ground ring-1 ring-inset transition-[box-shadow] duration-150 ease-out',
                invalid ? 'ring-danger-text/70' : active ? 'ring-accent-hover/60' : 'ring-line',
              )}
            >
              <span
                className={cn(
                  'shrink-0 pl-2 pr-1 text-sm',
                  required ? 'font-medium text-secondary' : 'text-muted',
                )}
              >
                {definition.displayName}
                {required ? (
                  <span aria-hidden="true" className="text-muted">
                    *
                  </span>
                ) : null}
              </span>
              <input
                ref={(element) => {
                  inputs.current[index] = element;
                }}
                value={item.text}
                onChange={(event) => {
                  dispatch({ type: 'type', index, text: event.target.value });
                }}
                onFocus={() => {
                  dispatch({ type: 'focus', index });
                }}
                onKeyDown={(event) => {
                  onFieldKey(event, index);
                }}
                aria-label={
                  required
                    ? t('commands.editor.fieldRequired', { name: definition.displayName })
                    : t('commands.editor.fieldOptional', { name: definition.displayName })
                }
                aria-required={required}
                aria-invalid={invalid || undefined}
                role={
                  isPicked(itemKind) || definition.autocomplete === true ? 'combobox' : undefined
                }
                aria-expanded={
                  isPicked(itemKind) || definition.autocomplete === true ? hasList : undefined
                }
                aria-controls={hasList ? listId : undefined}
                aria-activedescendant={hasList ? `${listId}-${String(selected)}` : undefined}
                aria-autocomplete={
                  isPicked(itemKind) || definition.autocomplete === true ? 'list' : undefined
                }
                inputMode={
                  itemKind === 'integer' ? 'numeric' : itemKind === 'number' ? 'decimal' : undefined
                }
                autoComplete="off"
                autoCorrect="off"
                spellCheck={itemKind === 'text'}
                enterKeyHint="send"
                maxLength={definition.maxLength}
                className={cn(
                  'h-full min-w-[3ch] max-w-[min(24rem,60vw)] bg-transparent pr-2 text-lg outline-none [field-sizing:content] sm:text-base',
                  item.picked === null ? 'text-primary' : 'font-medium text-primary',
                )}
              />
              {required ? null : (
                <IconButton
                  tooltip={false}
                  label={t('commands.editor.removeOption', { name: definition.displayName })}
                  size="xs"
                  className="mr-0.5"
                  onClick={() => {
                    dispatch({ type: 'remove', index });
                  }}
                >
                  <X aria-hidden="true" />
                </IconButton>
              )}
            </span>
          );
        })}

        {left.map((optional) => (
          <button
            key={optional.name}
            type="button"
            aria-label={t('commands.editor.add', { name: optional.displayName })}
            onClick={() => {
              dispatch({ type: 'add', name: optional.name });
            }}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-ui px-2 text-sm text-muted outline-none transition-colors duration-150 ease-out hover:bg-surface-hover hover:text-secondary focus-visible:outline-2 focus-visible:outline-accent-hover active:scale-[0.97]"
          >
            <Plus aria-hidden="true" className="size-3.5" />
            {optional.displayName}
          </button>
        ))}

        {panelSlot !== null && focused
          ? createPortal(
              <EditorPanel
                entry={entry}
                option={option}
                kind={kind}
                problem={state.problem}
                list={list}
                items={items}
                selected={selected}
                listId={listId}
                onHover={(index) => {
                  setHighlight({ key: listKey, index });
                }}
                onPick={(candidate) => {
                  pick(state.focus, candidate);
                }}
                typed={field?.text ?? ''}
              />,
              panelSlot,
            )
          : null}
      </div>
    );
  },
);

/** What the field asks for, in a short line: "A whole number between 1 and 100". */
function useHint(): (option: ChannelCommandOption, kind: FieldKind) => string {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  return (option, kind) => {
    const min = option.minValue;
    const max = option.maxValue;
    const n = (value: number): string => f.number(value);
    switch (kind) {
      case 'integer':
      case 'number': {
        const base = kind === 'integer' ? 'integer' : 'number';
        if (min !== undefined && max !== undefined) {
          return t(`commands.hint.${base}Range`, { min: n(min), max: n(max) });
        }
        if (min !== undefined) return t(`commands.hint.${base}Min`, { min: n(min) });
        if (max !== undefined) return t(`commands.hint.${base}Max`, { max: n(max) });
        return t(`commands.hint.${base}`);
      }
      case 'text': {
        const shortest = option.minLength;
        const longest = option.maxLength;
        if (shortest !== undefined && shortest > 1 && longest !== undefined) {
          return t('commands.hint.textRange', { min: n(shortest), max: n(longest) });
        }
        if (longest !== undefined) return t('commands.hint.textMax', { count: longest });
        if (shortest !== undefined && shortest > 1) {
          return t('commands.hint.textMin', { count: shortest });
        }
        return t('commands.hint.text');
      }
      default:
        return t(`commands.hint.${kind}`);
    }
  };
}

/** A problem as a sentence, with the field's name and what it asks for. */
function useProblemText(): (
  problem: EditorProblem,
  option: ChannelCommandOption | undefined,
) => string {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  return (problem, option) => {
    if (option === undefined) return t('commands.problem.command');
    const name = option.displayName;
    const kind = fieldKind(option);
    const n = (value: number): string => f.number(value);
    switch (problem.code) {
      case 'missing_required':
        return t('commands.problem.missing', { name });
      case 'wrong_type':
        if (kind === 'integer') return t('commands.problem.integer', { name });
        if (kind === 'number') return t('commands.problem.number', { name });
        return t('commands.problem.pick', { name });
      case 'not_a_choice':
        return t('commands.problem.pick', { name });
      case 'out_of_range':
        if (option.minValue !== undefined && option.maxValue !== undefined) {
          return t('commands.problem.range', {
            name,
            min: n(option.minValue),
            max: n(option.maxValue),
          });
        }
        if (option.minValue !== undefined) {
          return t('commands.problem.min', { name, min: n(option.minValue) });
        }
        if (option.maxValue !== undefined) {
          return t('commands.problem.max', { name, max: n(option.maxValue) });
        }
        return t('commands.problem.other', { name });
      case 'too_short':
        return t('commands.problem.tooShort', { name, count: Math.max(1, option.minLength ?? 1) });
      case 'too_long':
        return t('commands.problem.tooLong', { name, count: option.maxLength ?? 6000 });
      case 'unknown_reference':
        return t('commands.problem.unknownReference', { name });
      default:
        return t('commands.problem.other', { name });
    }
  };
}

/**
 * The panel above the composer while the editor has the focus: the command (its app, its name
 * and what it does) and, under a thread, the field with the focus: its list to choose from, or
 * what it asks for. A problem goes first, in the red of text, with its icon (shape and colour).
 */
function EditorPanel({
  entry,
  option,
  kind,
  problem,
  list,
  items,
  selected,
  listId,
  onHover,
  onPick,
  typed,
}: {
  readonly entry: CommandEntry;
  readonly option: ChannelCommandOption | undefined;
  readonly kind: FieldKind | null;
  readonly problem: EditorProblem | null;
  readonly list: FieldList;
  readonly items: readonly Candidate[];
  readonly selected: number;
  readonly listId: string;
  readonly onHover: (index: number) => void;
  readonly onPick: (candidate: Candidate) => void;
  readonly typed: string;
}) {
  const { t } = useTranslation('chat');
  const hint = useHint();
  const problemText = useProblemText();
  const problemOption =
    problem?.field == null
      ? undefined
      : entry.options.find((definition) => definition.name === problem.field);

  return (
    <div
      data-command-panel=""
      onMouseDown={(event) => {
        // The focus stays in the field.
        event.preventDefault();
      }}
      className={PANEL}
    >
      <div className="flex min-w-0 items-center gap-2.5 px-3 py-2.5">
        <AppIcon application={entry.application} />
        <span className="shrink-0 text-base font-medium text-primary">/{entry.displayName}</span>
        <span className="min-w-0 flex-1 truncate text-sm text-muted">{entry.description}</span>
        {entry.application ? (
          <span className="flex max-w-[30%] shrink-0 items-center gap-1.5 text-xs text-muted max-sm:hidden">
            <span className="truncate">{entry.application.name}</span>
            <BotTag tooltip={false} />
          </span>
        ) : null}
      </div>

      {problem !== null ? (
        <p
          role="alert"
          className="flex items-start gap-2 border-t border-line px-3 py-2.5 text-sm text-danger-text"
        >
          <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span className="text-pretty">{problemText(problem, problemOption)}</span>
        </p>
      ) : null}

      {option !== undefined && kind !== null ? (
        <div className="border-t border-line">
          <div className="flex items-baseline gap-2 px-3 pt-2.5 text-sm">
            <span className="font-medium text-primary">{option.displayName}</span>
            <span className="text-xs text-muted">
              {option.required === true
                ? t('commands.editor.required')
                : t('commands.editor.optional')}
            </span>
          </div>
          <div className="px-3 pb-2.5">
            {option.description === '' ? null : (
              <p className="text-sm text-secondary text-pretty">{option.description}</p>
            )}
            <p className="text-xs text-muted">{hint(option, kind)}</p>
          </div>
          {items.length > 0 ? (
            <ul
              id={listId}
              role="listbox"
              aria-label={t('commands.editor.suggestions', { name: option.displayName })}
              className="max-h-[min(15rem,32dvh)] overflow-y-auto overscroll-contain border-t border-line p-1"
            >
              {items.map((candidate, index) => (
                <li
                  key={candidate.key}
                  id={`${listId}-${String(index)}`}
                  role="option"
                  aria-selected={index === selected}
                  onPointerMove={() => {
                    if (index !== selected) onHover(index);
                  }}
                  onClick={() => {
                    onPick(candidate);
                  }}
                  className={cn(
                    'flex h-10 cursor-pointer select-none items-center gap-2.5 rounded-ui px-2 transition-colors duration-100 ease-out',
                    index === selected && 'bg-surface-hover',
                  )}
                >
                  <CandidateIcon candidate={candidate} />
                  <span className="min-w-0 truncate text-base font-medium text-primary">
                    {candidate.mention?.kind === 'channel'
                      ? candidate.mention.name
                      : candidate.label}
                  </span>
                  {candidate.mention?.bot === true ? <BotTag tooltip={false} /> : null}
                  {candidate.mention?.detail ? (
                    <span className="ml-auto truncate text-sm text-muted">
                      {candidate.mention.detail}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : list.kind === 'waiting' ? (
            <p role="status" className="border-t border-line px-3 py-2.5 text-sm text-muted">
              {t('commands.editor.searching')}
            </p>
          ) : list.kind === 'empty' ? (
            <p role="status" className="border-t border-line px-3 py-2.5 text-sm text-muted">
              {list.free
                ? t('commands.editor.noSuggestions')
                : typed.trim() === ''
                  ? t('commands.editor.nothingHere')
                  : t('commands.editor.nothing', { query: typed.trim() })}
            </p>
          ) : null}
        </div>
      ) : null}

      <Keys
        hints={
          // With a list in view, Enter takes what's lit; without one, it sends.
          items.length > 0
            ? [
                ['↑ ↓', t('commands.picker.keys.choose')],
                [t('commands.editor.keys.enterKey'), t('commands.picker.keys.use')],
              ]
            : [
                [t('commands.editor.keys.tab'), t('commands.editor.keys.next')],
                [t('commands.editor.keys.enterKey'), t('commands.editor.keys.send')],
              ]
        }
      />
    </div>
  );
}

function CandidateIcon({ candidate }: { readonly candidate: Candidate }) {
  const mention = candidate.mention;
  if (mention === undefined) return null;
  if (mention.kind === 'user') {
    return (
      <Avatar
        name={mention.name}
        src={mention.avatarUrl ?? null}
        accentColor={mention.accentColor ?? null}
        size="sm"
      />
    );
  }
  if (mention.kind === 'channel') {
    const Icon = mention.voice === true ? Volume2 : Hash;
    return (
      <span className="flex size-6 shrink-0 items-center justify-center text-muted">
        <Icon aria-hidden="true" className="size-4" />
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      className="ml-1.5 mr-1 size-3 shrink-0 rounded-full bg-line-strong"
      style={mention.color ? { backgroundColor: hex(mention.color) } : undefined}
    />
  );
}
