import { useGatewayStore } from '@klang/client/gateway-store';
import {
  applyCandidate,
  mentionQuery,
  visibleEmojiName,
  type MentionCandidate,
  type MentionQuery,
  type OnClash,
} from '@klang/client/suggestions';
import { Avatar, cn } from '@klang/ui';
import { AtSign, Users } from '@klang/ui/icons';
import { Hash, Volume2 } from 'lucide-react';
import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { searchEmojis, serversWithEmojis } from '../lib/emojis.js';
import { hex } from '../lib/servers.js';

import { BotTag } from './bot-tag.js';
import { CustomEmoji } from './custom-emoji.js';

export interface SuggestionsOptions {
  /** What's typed in the field. */
  readonly text: string;
  /** When choosing a suggestion: the text with it inside. */
  readonly onTextChange: (text: string) => void;
  readonly fieldRef: RefObject<HTMLTextAreaElement | null>;
  /** What's shown → its wire form; what's chosen is recorded here. */
  readonly mentions: RefObject<Map<string, string>>;
  /** Who can be mentioned with what's typed after the @. Without this, `@` suggests nothing. */
  readonly searchCandidates?: ((query: string) => Promise<MentionCandidate[]>) | undefined;
  /** The channels that can be mentioned with what's typed after the #. Without this (a DM), no. */
  readonly searchChannels?: ((query: string) => MentionCandidate[]) | undefined;
  readonly conflictMode?: OnClash;
}

export interface Suggestions {
  readonly open: boolean;
  readonly activeQuery: MentionQuery | null;
  readonly candidates: readonly MentionCandidate[];
  readonly selected: number;
  readonly listId: string;
  /** On every change of the field: what's being searched for, if anything. */
  readonly onInput: (value: string, cursor: number) => void;
  /** The list's keys, if it's open. Returns whether the key was its own. */
  readonly onKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
  readonly close: () => void;
  readonly select: (candidate: MentionCandidate) => void;
  readonly highlight: (index: number) => void;
  /** A server emoji as shown in the field, recorded in the mentions. */
  readonly emojiDisplay: (emoji: {
    readonly id: string;
    readonly name: string;
    readonly animated: boolean;
  }) => string;
  /** What the field announces about the list. */
  readonly fieldProps: {
    readonly 'aria-autocomplete': 'list' | undefined;
    readonly 'aria-controls': string | undefined;
    readonly 'aria-activedescendant': string | undefined;
  };
}

/**
 * The autocomplete of `@` (people, roles, `@everyone`), `#` (channels) and `:` (your
 * servers' emojis) of a text field: the composer's and a message editor's.
 */
export function useSuggestions({
  text,
  onTextChange,
  fieldRef,
  mentions,
  searchCandidates,
  searchChannels,
  conflictMode = 'replace',
}: SuggestionsOptions): Suggestions {
  const [activeQuery, setActiveQuery] = useState<MentionQuery | null>(null);
  const [candidates, setCandidates] = useState<MentionCandidate[]>([]);
  const [selected, setSelected] = useState(0);
  const listId = useId();

  // Searching candidates is asynchronous (it may ask the gateway), so it lives in an effect;
  // what's painted is computed from its result, not the other way round.
  //
  // The search function goes by reference and not as a dependency: it changes every time new
  // members arrive —which is exactly what a search brings—, and as a dependency it relaunched
  // the effect and cancelled the search before painting it, in a loop. What has to relaunch
  // it is a change in what's typed, nothing else.
  const searchRef = useRef(searchCandidates);
  searchRef.current = searchCandidates;
  const searchChannelsRef = useRef(searchChannels);
  searchChannelsRef.current = searchChannels;

  const query = activeQuery?.query;
  const sign = activeQuery?.sign;
  useEffect(() => {
    if (query === undefined) return;
    // Your servers' emojis too: they arrive with each server in the READY.
    if (sign === ':') {
      const mine = serversWithEmojis(useGatewayStore.getState().servers);
      setCandidates(
        searchEmojis(mine, query).map((emoji) => ({
          kind: 'emoji',
          id: emoji.id,
          name: emoji.name,
          detail: emoji.serverName,
          animated: emoji.animated,
        })),
      );
      setSelected(0);
      return;
    }
    // Channels are already in the gateway: they're searched at once, without waiting.
    if (sign === '#') {
      setCandidates(searchChannelsRef.current?.(query) ?? []);
      setSelected(0);
      return;
    }
    const search = searchRef.current;
    if (!search) return;

    let current = true;
    const delay = setTimeout(() => {
      void search(query).then((found) => {
        if (!current) return;
        setCandidates(found.slice(0, 8));
        setSelected(0);
      });
    }, 80);

    return () => {
      current = false;
      clearTimeout(delay);
    };
  }, [query, sign]);

  const open = activeQuery !== null && candidates.length > 0;

  const onInput = (value: string, cursor: number): void => {
    setActiveQuery(
      mentionQuery(value, cursor, {
        at: searchCandidates !== undefined,
        hash: searchChannels !== undefined,
      }),
    );
  };

  const close = (): void => {
    setActiveQuery(null);
  };

  const select = (candidate: MentionCandidate): void => {
    if (!activeQuery) return;
    const cursor = fieldRef.current?.selectionStart ?? text.length;
    const next = applyCandidate(
      text,
      cursor,
      activeQuery,
      candidate,
      mentions.current,
      conflictMode,
    );
    // The new text, already in the field before placing the cursor. With the cursor on the
    // next frame, what was typed very fast right after choosing landed where the old cursor
    // was and then the cursor jumped back ("Read #general  @Luis an").
    flushSync(() => {
      onTextChange(next.text);
      setActiveQuery(null);
      setCandidates([]);
    });
    fieldRef.current?.setSelectionRange(next.cursor, next.cursor);
    fieldRef.current?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!open) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setSelected((current) => (current + step + candidates.length) % candidates.length);
      return true;
    }
    if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      const candidate = candidates[selected];
      if (candidate) select(candidate);
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      setActiveQuery(null);
      return true;
    }
    return false;
  };

  return {
    open,
    activeQuery,
    candidates,
    selected,
    listId,
    onInput,
    onKeyDown,
    close,
    select,
    highlight: setSelected,
    emojiDisplay: (emoji) => visibleEmojiName(mentions.current, emoji),
    fieldProps: {
      'aria-autocomplete': searchCandidates ? 'list' : undefined,
      'aria-controls': open ? listId : undefined,
      'aria-activedescendant': open ? `${listId}-${String(selected)}` : undefined,
    },
  };
}

/**
 * The suggestion list, if it's open. Where it goes (above the composer, next to the editor)
 * is set by whoever uses it, with `className` and `style`.
 */
export function SuggestionList({
  suggestions,
  className,
  style,
}: {
  readonly suggestions: Suggestions;
  readonly className?: string;
  readonly style?: CSSProperties;
}) {
  const { t } = useTranslation('chat');
  const { open, activeQuery, candidates, selected, listId, select, highlight } = suggestions;
  if (!open || activeQuery === null) return null;

  return (
    <ul
      id={listId}
      role="listbox"
      aria-label={activeQuery.sign === ':' ? t('composer.whichEmoji') : t('composer.whoToMention')}
      style={style}
      className={cn(
        'z-20 max-h-72 animate-[pop-in_140ms_var(--ease-out)] overflow-y-auto rounded-card bg-surface-overlay p-1 shadow-overlay',
        className,
      )}
    >
      {candidates.map((candidate, index) => (
        <li
          key={`${candidate.kind}:${candidate.id}`}
          id={`${listId}-${String(index)}`}
          role="option"
          aria-selected={index === selected}
          onMouseDown={(event) => {
            // Before the field loses focus: otherwise, the click arrives too late.
            event.preventDefault();
            select(candidate);
          }}
          onMouseEnter={() => {
            highlight(index);
          }}
          className={cn(
            'flex h-10 cursor-pointer items-center gap-2.5 rounded-ui px-2',
            index === selected && 'bg-surface-hover',
          )}
        >
          {candidate.kind === 'emoji' ? (
            <span className="flex size-6 items-center justify-center">
              <CustomEmoji
                id={candidate.id}
                name={candidate.name}
                animated={candidate.animated === true}
                size="reaction"
                className="size-6"
              />
            </span>
          ) : candidate.kind === 'user' ? (
            <Avatar
              name={candidate.name}
              src={candidate.avatarUrl}
              accentColor={candidate.accentColor}
              size="sm"
            />
          ) : (
            <span className="flex size-6 items-center justify-center text-muted">
              {candidate.kind === 'everyone' ? (
                <Users aria-hidden="true" className="size-4" />
              ) : candidate.kind === 'channel' ? (
                candidate.voice ? (
                  <Volume2 aria-hidden="true" className="size-4" />
                ) : (
                  <Hash aria-hidden="true" className="size-4" />
                )
              ) : (
                <AtSign aria-hidden="true" className="size-4" />
              )}
            </span>
          )}
          <span
            className="truncate text-base font-medium"
            style={candidate.color ? { color: hex(candidate.color) } : undefined}
          >
            {candidate.kind === 'emoji'
              ? `:${candidate.name}:`
              : candidate.kind === 'user' || candidate.kind === 'channel'
                ? candidate.name
                : `@${candidate.name}`}
          </span>
          {candidate.bot === true ? <BotTag tooltip={false} /> : null}
          {candidate.detail ? (
            <span className="ml-auto truncate text-sm text-muted">{candidate.detail}</span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
