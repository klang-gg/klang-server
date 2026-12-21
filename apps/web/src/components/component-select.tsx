/**
 * A bot's select menu in a message (Klang 0.0.27, U4; docs/08, "Componentes de bots"): the five
 * of Discord. A field with what's chosen (or the bot's placeholder) and its chevron; pressed, a
 * list under it. The text one lists the bot's options (with their emoji and description); the
 * person, role, mentionable and channel ones search like the composer's command options (the
 * mentions' search for people, the server's roles, the channels you see), filtered by the
 * select's channel types.
 *
 * As in Discord: with one value to choose, choosing sends it; with several (or none allowed),
 * they're marked and **closing sends them**, if they're within its limits and changed. What was
 * sent stays shown until the bot changes the message.
 *
 * Keyboard: the field opens with Enter, Space or the down arrow (Radix); in the list, the arrows
 * move, Enter or Space choose, Home and End jump and Escape closes. The search box (or the list)
 * keeps the focus and points at the lit option (`aria-activedescendant`).
 */
import { useGatewayStore } from '@klang/client/gateway-store';
import type { MentionCandidate } from '@klang/client/suggestions';
import {
  ComponentType,
  type ChannelSelectComponent,
  type ComponentEmoji,
  type GuildRole,
  type SelectComponent,
} from '@klang/shared';
import { Avatar, Popover, PopoverContent, PopoverTrigger, cn } from '@klang/ui';
import { Check, ChevronDown } from '@klang/ui/icons';
import { Hash, Search, Volume2 } from 'lucide-react';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';

import { channelById } from '../lib/channel-mentions.js';
import { channelFits } from '../lib/commands.js';
import {
  canSubmitSelect,
  selectDefaults,
  selectLimits,
  selectSendsOnChoose,
  toggleValue,
} from '../lib/message-components.js';
import { hex } from '../lib/servers.js';

import { BotTag } from './bot-tag.js';
import { CustomEmoji } from './custom-emoji.js';
import { TypingDots } from './typing.js';

/** What the selects need from the conversation: names, and the searches of its mentions. */
export interface SelectEnvironment {
  readonly guildId: string;
  readonly user: (id: string) => { name: string; color: number | null } | null;
  readonly role: (id: string) => { name: string; color: number } | null;
  readonly searchCandidates: ((query: string) => Promise<MentionCandidate[]>) | undefined;
  readonly searchChannels: ((query: string) => MentionCandidate[]) | undefined;
}

/** One entry of the list, whatever kind of select. */
interface Choice {
  readonly value: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly emoji?: ComponentEmoji | undefined;
  readonly kind: 'option' | 'user' | 'role' | 'channel';
  readonly candidate?: MentionCandidate | undefined;
}

/** How long the search waits after a key, as the composer's (the gateway isn't asked on each). */
const SEARCH_PAUSE_MS = 80;
/** Entries listed by a search: Discord's 25. */
const SEARCH_LIMIT = 25;

const NO_ROLES: readonly GuildRole[] = [];

/** A component's emoji, a server's (by its id) or a Unicode one. */
export function ComponentEmojiView({
  emoji,
  className,
}: {
  readonly emoji: ComponentEmoji;
  readonly className?: string;
}) {
  if (emoji.id !== undefined) {
    return (
      <span aria-hidden="true" className={cn('flex shrink-0 leading-none', className)}>
        <CustomEmoji
          id={emoji.id}
          name={emoji.name ?? 'emoji'}
          animated={emoji.animated ?? false}
          size="reaction"
          className="size-[18px]"
        />
      </span>
    );
  }
  return (
    <span aria-hidden="true" className={cn('shrink-0 text-lg leading-none', className)}>
      {emoji.name}
    </span>
  );
}

/** The name of a chosen channel, from the store: it follows a rename. */
function useChannelName(id: string | null): string | null {
  return useGatewayStore((state) =>
    id === null ? null : (channelById(state.servers, id)?.channel.name ?? null),
  );
}

/** Whether a channel select can list this channel (`channelTypes`, Discord's numbers). */
function channelAllowed(select: ChannelSelectComponent, voice: boolean): boolean {
  return channelFits({ channelTypes: select.channelTypes }, voice ? 'voice' : 'text');
}

/** The entries of a select for what's typed: the bot's options, or a search. */
function useChoices(
  select: SelectComponent,
  query: string,
  open: boolean,
  env: SelectEnvironment,
): { readonly choices: readonly Choice[]; readonly searching: boolean } {
  const people =
    select.type === ComponentType.USER_SELECT || select.type === ComponentType.MENTIONABLE_SELECT;
  const [found, setFound] = useState<{
    readonly query: string;
    readonly items: readonly MentionCandidate[];
  } | null>(null);
  const searchRef = useRef(env.searchCandidates);
  searchRef.current = env.searchCandidates;
  const roles = useGatewayStore(
    (state) => state.servers.find((server) => server.id === env.guildId)?.roles ?? NO_ROLES,
  );

  // Asynchronous (it may ask the gateway), so in an effect, as the composer's options; what's
  // painted is computed from its result.
  useEffect(() => {
    if (!open || !people) return;
    const search = searchRef.current;
    if (search === undefined) return;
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
  }, [open, people, query]);

  return useMemo(() => {
    const q = query.trim().toLowerCase();
    if (select.type === ComponentType.STRING_SELECT) {
      return {
        searching: false,
        choices: select.options.map((option) => ({
          value: option.value,
          label: option.label,
          description: option.description,
          emoji: option.emoji,
          kind: 'option' as const,
        })),
      };
    }
    if (select.type === ComponentType.CHANNEL_SELECT) {
      return {
        searching: false,
        choices: (env.searchChannels?.(query) ?? [])
          .filter((channel) => channelAllowed(select, channel.voice === true))
          .slice(0, SEARCH_LIMIT)
          .map((channel) => ({
            value: channel.id,
            label: channel.name,
            description: channel.detail,
            kind: 'channel' as const,
            candidate: channel,
          })),
      };
    }
    const fromRoles: Choice[] =
      select.type === ComponentType.ROLE_SELECT || select.type === ComponentType.MENTIONABLE_SELECT
        ? roles
            .filter((role) => !role.isEveryone && role.name.toLowerCase().includes(q))
            .map((role) => ({
              value: role.id,
              label: role.name,
              kind: 'role' as const,
              candidate: { kind: 'role', id: role.id, name: role.name, color: role.color || null },
            }))
        : [];
    const fromPeople: Choice[] =
      people && found !== null
        ? found.items
            .filter((item) => item.kind === 'user')
            .map((item) => ({
              value: item.id,
              label: item.name,
              description: item.detail,
              kind: 'user' as const,
              candidate: item,
            }))
        : [];
    return {
      searching: people && env.searchCandidates !== undefined && found?.query !== query,
      choices: [...fromPeople, ...fromRoles].slice(0, SEARCH_LIMIT),
    };
  }, [select, query, env, roles, people, found]);
}

/** A chosen value as it reads in the field. */
function ChosenLabel({
  select,
  value,
  env,
  known,
}: {
  readonly select: SelectComponent;
  readonly value: string;
  readonly env: SelectEnvironment;
  /** What the list said it was, when it was chosen from it. */
  readonly known: Choice | undefined;
}) {
  const { t } = useTranslation('chat');
  const channelName = useChannelName(select.type === ComponentType.CHANNEL_SELECT ? value : null);
  if (select.type === ComponentType.STRING_SELECT) {
    const option = select.options.find((item) => item.value === value);
    return (
      <span className="inline-flex min-w-0 items-center gap-1.5">
        {option?.emoji ? <ComponentEmojiView emoji={option.emoji} /> : null}
        <span className="truncate">{option?.label ?? value}</span>
      </span>
    );
  }
  if (select.type === ComponentType.CHANNEL_SELECT) {
    return (
      <span className="truncate">
        #{channelName ?? known?.label ?? t('mention.unknownChannel')}
      </span>
    );
  }
  const defaults = select.defaultValues ?? [];
  const kind = known?.kind ?? defaults.find((item) => item.id === value)?.type ?? 'user';
  const name =
    kind === 'role'
      ? (env.role(value)?.name ?? known?.label ?? t('mention.deletedRole'))
      : (env.user(value)?.name ?? known?.label ?? t('mention.someone'));
  return <span className="truncate">@{name}</span>;
}

/** An entry's face: its emoji, a person's avatar, a role's dot or a channel's sign. */
function ChoiceIcon({ choice }: { readonly choice: Choice }) {
  if (choice.kind === 'option') {
    return choice.emoji ? <ComponentEmojiView emoji={choice.emoji} /> : null;
  }
  const candidate = choice.candidate;
  if (choice.kind === 'user') {
    return (
      <Avatar
        name={choice.label}
        src={candidate?.avatarUrl ?? null}
        accentColor={candidate?.accentColor ?? null}
        size="sm"
      />
    );
  }
  if (choice.kind === 'channel') {
    const Icon = candidate?.voice === true ? Volume2 : Hash;
    return <Icon aria-hidden="true" className="size-4 shrink-0 text-muted" />;
  }
  return (
    <span
      aria-hidden="true"
      className="mx-1 size-3 shrink-0 rounded-full bg-line-strong"
      style={candidate?.color ? { backgroundColor: hex(candidate.color) } : undefined}
    />
  );
}

/**
 * A select as a field of a bot's modal (Klang 0.0.27, U6): controlled, and choosing sends nothing
 * (the modal's Submit does). With one value, choosing closes the list; choosing it again empties
 * an optional one.
 */
export interface SelectField {
  readonly id: string;
  readonly label: string;
  readonly value: readonly string[];
  readonly onChange: (values: readonly string[]) => void;
  readonly required: boolean;
  readonly invalid: boolean;
  readonly describedBy: string | undefined;
  readonly autoFocus: boolean;
}

export function ComponentSelect({
  select,
  env,
  disabled,
  pressed,
  onSubmit,
  field,
  className,
}: {
  readonly select: SelectComponent;
  readonly env: SelectEnvironment;
  /** The bot turned it off, or another control of the message is waiting. */
  readonly disabled: boolean;
  /** This one was sent and the bot hasn't answered yet: the dots. */
  readonly pressed: boolean;
  readonly onSubmit?: ((values: readonly string[]) => void) | undefined;
  /** In a modal: the form's field, instead of sending on its own. */
  readonly field?: SelectField | undefined;
  readonly className?: string | undefined;
}) {
  const { t } = useTranslation('chat');
  const id = useId();
  const listId = `${id}-list`;
  const { max } = selectLimits(select);
  // One value to choose, and it can't be none: choosing is sending (Discord's way). In a modal,
  // one value to choose closes the list.
  const immediate = field === undefined ? selectSendsOnChoose(select) : max === 1;
  const searchable = select.type !== ComponentType.STRING_SELECT;

  // What was sent, for this version of the select: when the bot changes the message, the select
  // is a new object and its defaults show again.
  const [sent, setSent] = useState<{
    readonly select: SelectComponent;
    readonly values: readonly string[];
  } | null>(null);
  const shown =
    field !== undefined
      ? field.value
      : sent !== null && sent.select === select
        ? sent.values
        : selectDefaults(select);

  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<readonly string[]>(shown);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  /** The entries chosen from a search, to name them after the search changes. */
  const [known, setKnown] = useState<ReadonlyMap<string, Choice>>(() => new Map());
  const { choices, searching } = useChoices(select, query, open, env);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // In a modal, what's marked is the field's value itself: there's no draft to send on closing.
  const marked = field !== undefined ? field.value : draft;
  const current = open ? marked : shown;
  const lit = Math.min(active, Math.max(0, choices.length - 1));

  const submit = (values: readonly string[]): void => {
    if (field !== undefined || !canSubmitSelect(select, values, shown)) return;
    setSent({ select, values });
    onSubmit?.(values);
  };

  const onOpenChange = (next: boolean): void => {
    if (next) {
      if (disabled) return;
      setDraft(shown);
      setQuery('');
      setActive(0);
      setOpen(true);
      return;
    }
    setOpen(false);
    // Closing sends what's marked (a multiple select), if it's valid and changed. Not in a modal.
    if (!immediate) submit(draft);
  };

  const choose = (choice: Choice): void => {
    setKnown((before) => new Map([...before, [choice.value, choice]]));
    if (field !== undefined) {
      if (!immediate) {
        field.onChange(toggleValue(field.value, choice.value, max));
        return;
      }
      setOpen(false);
      // The chosen one again empties an optional field; a required one keeps it.
      const again = field.value.length === 1 && field.value[0] === choice.value;
      field.onChange(again && !field.required ? [] : [choice.value]);
      return;
    }
    if (immediate) {
      setDraft([choice.value]);
      setOpen(false);
      submit([choice.value]);
      return;
    }
    setDraft((before) => toggleValue(before, choice.value, max));
  };

  // The lit entry stays in view as the arrows move it.
  useEffect(() => {
    if (!open) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${String(lit)}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [open, lit]);

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (choices.length === 0) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((lit + step + choices.length) % choices.length);
    } else if (event.key === 'Home' || event.key === 'End') {
      if (searchable) return;
      event.preventDefault();
      setActive(event.key === 'Home' ? 0 : Math.max(0, choices.length - 1));
    } else if (event.key === 'Enter' || (event.key === ' ' && !searchable)) {
      event.preventDefault();
      const choice = choices[lit];
      if (choice !== undefined) choose(choice);
    }
  };

  const placeholder = select.placeholder ?? t('components.select.placeholder');
  const activeId = choices[lit] === undefined ? undefined : `${id}-option-${String(lit)}`;

  let fieldText: ReactNode;
  if (current.length === 0) {
    fieldText = <span className="truncate text-muted">{placeholder}</span>;
  } else {
    fieldText = (
      <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
        {current.map((value, index) => (
          <span key={value} className="inline-flex min-w-0 items-center">
            <ChosenLabel select={select} value={value} env={env} known={known.get(value)} />
            {index < current.length - 1 ? <span className="text-muted">,</span> : null}
          </span>
        ))}
      </span>
    );
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          role="combobox"
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          id={field?.id}
          aria-label={field?.label ?? placeholder}
          aria-busy={pressed || undefined}
          aria-disabled={disabled || undefined}
          aria-required={field?.required === true ? true : undefined}
          aria-invalid={field?.invalid === true ? true : undefined}
          aria-describedby={field?.describedBy}
          autoFocus={field?.autoFocus === true}
          data-component-select={select.customId}
          disabled={select.disabled === true}
          className={cn(
            'flex min-h-10 w-full max-w-[400px] items-center gap-2 rounded-ui bg-surface-ground px-3 py-1.5 text-left text-base text-primary pointer-coarse:min-h-11',
            'ring-1 ring-inset ring-line outline-none transition-[box-shadow,background-color] duration-150 ease-out',
            'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover',
            'disabled:cursor-not-allowed disabled:opacity-50',
            disabled ? 'cursor-progress' : 'enabled:hover:ring-line-strong/60',
            open && 'ring-line-strong/60',
            'aria-[invalid=true]:ring-danger',
            className,
          )}
        >
          <span className="min-w-0 flex-1">{fieldText}</span>
          {pressed ? (
            <TypingDots className="shrink-0 text-muted" />
          ) : (
            <ChevronDown
              aria-hidden="true"
              className={cn(
                'size-4 shrink-0 text-muted transition-transform duration-150 ease-out',
                open && 'rotate-180',
              )}
            />
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        sideOffset={4}
        label={placeholder}
        className="flex max-h-[min(22rem,var(--radix-popover-content-available-height))] w-(--radix-popover-trigger-width) min-w-60 flex-col"
        onOpenAutoFocus={(event) => {
          // The search box (or the list) takes the focus, not the first entry.
          event.preventDefault();
          (searchable ? inputRef.current : listRef.current)?.focus();
        }}
      >
        {searchable ? (
          <div className="flex items-center gap-2 border-b border-line px-3">
            <Search aria-hidden="true" className="size-4 shrink-0 text-muted" />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-expanded="true"
              aria-controls={listId}
              aria-activedescendant={activeId}
              aria-autocomplete="list"
              aria-label={t('components.select.search')}
              placeholder={t('components.select.search')}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActive(0);
              }}
              onKeyDown={onKeyDown}
              className="h-10 min-w-0 flex-1 bg-transparent text-base text-primary outline-none placeholder:text-muted max-sm:text-lg"
            />
          </div>
        ) : null}
        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label={placeholder}
          aria-multiselectable={immediate ? undefined : true}
          aria-activedescendant={searchable ? undefined : activeId}
          tabIndex={searchable ? -1 : 0}
          onKeyDown={searchable ? undefined : onKeyDown}
          className="min-h-0 flex-1 overflow-y-auto p-1 outline-none"
        >
          {choices.length === 0 ? (
            <p className="px-2 py-2 text-sm text-muted">
              {searching
                ? t('commands.editor.searching')
                : query.trim() === ''
                  ? t('commands.editor.nothingHere')
                  : t('commands.editor.nothing', { query: query.trim() })}
            </p>
          ) : (
            choices.map((choice, index) => {
              const selected = marked.includes(choice.value);
              const full = !immediate && !selected && marked.length >= max;
              return (
                <div
                  key={`${choice.kind}:${choice.value}`}
                  id={`${id}-option-${String(index)}`}
                  role="option"
                  data-index={index}
                  aria-selected={selected}
                  aria-disabled={full || undefined}
                  onPointerMove={() => {
                    if (index !== lit) setActive(index);
                  }}
                  onClick={() => {
                    if (!full) choose(choice);
                  }}
                  className={cn(
                    'flex min-h-10 cursor-pointer items-center gap-2.5 rounded-ui px-2 py-1.5 text-base',
                    index === lit && 'bg-surface-hover',
                    full && 'cursor-not-allowed opacity-60',
                  )}
                >
                  <ChoiceIcon choice={choice} />
                  <span className="min-w-0 flex-1 leading-tight">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="truncate font-medium text-primary">
                        {choice.kind === 'channel'
                          ? choice.label
                          : choice.kind === 'option'
                            ? choice.label
                            : `@${choice.label}`}
                      </span>
                      {choice.candidate?.bot === true ? <BotTag tooltip={false} /> : null}
                    </span>
                    {choice.description === undefined || choice.description === '' ? null : (
                      <span className="block truncate pt-0.5 text-sm text-muted">
                        {choice.description}
                      </span>
                    )}
                  </span>
                  {/* How the entry is, not an action: still (docs/08). */}
                  {immediate ? (
                    selected ? (
                      <Check aria-hidden="true" className="size-4 shrink-0 text-primary" />
                    ) : null
                  ) : (
                    <span
                      aria-hidden="true"
                      className={cn(
                        'flex size-[18px] shrink-0 items-center justify-center rounded-[5px] ring-1 ring-inset',
                        selected
                          ? 'bg-surface-selected text-primary ring-line-strong'
                          : 'ring-line-strong/70',
                      )}
                    >
                      {selected ? <Check className="size-3.5" strokeWidth={2.5} /> : null}
                    </span>
                  )}
                </div>
              );
            })
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
