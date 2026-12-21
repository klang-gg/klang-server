/**
 * The reactions under a message (docs/08): one chip per emoji that adds or removes yours,
 * with its tooltip of who has reacted and its motion.
 *
 * - **A new chip** comes in with a jump, but only if it really appears (`applyReaction`
 *   marks it when creating it): the one mounted when scrolling down the channel, switching
 *   channel or loading older messages is painted still.
 * - **The number rolls** when it changes, upwards when going up and downwards when going
 *   down, and the chip gives a little start when someone joins and another when you click
 *   it. It's known by comparing with what the chip itself painted before (React state, not
 *   effects), so on mount there's nothing to animate.
 * - **The tooltip** requests who has reacted when the pointer or the focus enters, and opens
 *   with every tooltip's delay: by the time it shows, it's ready.
 *
 * It's all CSS over `transform` and `opacity` (theme.css), and each chip is a `memo` that
 * only repaints when its reaction changes: a new reaction repaints nothing but its chip.
 */
import { liveProfile } from '@klang/client/gateway-store';
import {
  isNewReaction,
  rollCount,
  reactionName,
  prefetchReactors,
  reactionBump,
  initialRollingCount,
  useReactors,
} from '@klang/client/reactions';
import { parseReactionEmoji, type Reactor, type ReactionSummary } from '@klang/shared';
import { Tooltip, cn } from '@klang/ui';
import { useQueryClient } from '@tanstack/react-query';
import { createContext, memo, useContext, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { reactionSentence } from '../lib/reactions.js';

import { CustomEmoji } from './custom-emoji.js';

/** What the chips need from their conversation. One per conversation, stable. */
export interface ReactionsContextValue {
  readonly channelId: string;
  /** You: in the tooltip you go first, as "You", and not with your name. */
  readonly meId: string | null;
}

export const ReactionsContext = createContext<ReactionsContextValue>({
  channelId: '',
  meId: null,
});

/** Which chip the clicked thing belongs to (with right click, or the menu key), if any. */
export function reactionFromTarget(target: EventTarget | null): string | undefined {
  if (!(target instanceof Element)) return undefined;
  return target.closest('[data-reaction]')?.getAttribute('data-reaction') ?? undefined;
}

/** How someone who reacted is named: their nickname in that server, or their current name. */
export function reactorName(user: Reactor): string {
  return user.nickname ?? liveProfile(user).displayName;
}

/** A reaction's emoji: the character, or the image if it's a server one. */
export function ReactionEmoji({
  emoji,
  large = false,
}: {
  readonly emoji: string;
  readonly large?: boolean;
}) {
  const parsed = parseReactionEmoji(emoji);
  if (parsed?.kind === 'custom') {
    return (
      <span aria-hidden="true" className="flex leading-none">
        <CustomEmoji
          id={parsed.id}
          name={parsed.name}
          animated={parsed.animated}
          size={large ? 'picker' : 'reaction'}
        />
      </span>
    );
  }
  return (
    <span aria-hidden="true" className={cn('leading-none', large ? 'text-[28px]' : 'text-base')}>
      {emoji}
    </span>
  );
}

export function MessageReactions({
  messageId,
  reactions,
  disabled,
  onToggle,
  className,
}: {
  readonly messageId: string;
  readonly reactions: readonly ReactionSummary[];
  readonly disabled: boolean;
  readonly onToggle: (messageId: string, emoji: string, mine: boolean) => void;
  readonly className?: string;
}) {
  return (
    <ul className={cn('flex flex-wrap gap-1 pt-1.5', className)}>
      {reactions.map((reaction) => (
        <li key={reaction.emoji}>
          <ReactionChip
            messageId={messageId}
            reaction={reaction}
            disabled={disabled}
            onToggle={onToggle}
          />
        </li>
      ))}
    </ul>
  );
}

/** What the chip painted last time, and how it got there. */
interface Painted {
  readonly count: number;
  readonly me: boolean;
  /** It really appeared when mounting: it comes in with its jump. */
  readonly entering: boolean;
  readonly bump: 'mine' | 'other' | null;
  /** Counts the bumps: alternates the animation name so it starts over. */
  readonly round: number;
}

const ReactionChip = memo(function ReactionChip({
  messageId,
  reaction,
  disabled,
  onToggle,
}: {
  readonly messageId: string;
  readonly reaction: ReactionSummary;
  readonly disabled: boolean;
  readonly onToggle: (messageId: string, emoji: string, mine: boolean) => void;
}) {
  const { t } = useTranslation('chat');
  const { channelId } = useContext(ReactionsContext);
  const queryClient = useQueryClient();
  const [painted, setPainted] = useState<Painted>(() => ({
    count: reaction.count,
    me: reaction.me,
    entering: isNewReaction(messageId, reaction.emoji),
    bump: null,
    round: 0,
  }));
  // What changed from what was painted is decided here, in the render (React's pattern for
  // what depends on the previous render): no effects and no extra render.
  if (painted.count !== reaction.count || painted.me !== reaction.me) {
    const bump = reactionBump(painted, reaction);
    setPainted({
      count: reaction.count,
      me: reaction.me,
      entering: painted.entering,
      bump: bump ?? painted.bump,
      round: bump === null ? painted.round : painted.round + 1,
    });
  }

  const name = reactionName(reaction.emoji);
  const label = reaction.me
    ? t('message.reaction.labelWithYours', { emoji: name, count: reaction.count })
    : t('message.reaction.label', { emoji: name, count: reaction.count });
  const preload = (): void => {
    prefetchReactors(queryClient, channelId, messageId, reaction.emoji);
  };

  const side = painted.round % 2 === 0 ? 'b' : 'a';
  const animation: CSSProperties | undefined =
    painted.bump === 'mine'
      ? { animation: `reaction-own-${side} 320ms var(--ease-out)` }
      : painted.bump === 'other'
        ? { animation: `reaction-join-${side} 260ms var(--ease-out)` }
        : painted.entering
          ? { animation: 'reaction-in 260ms var(--ease-out)' }
          : undefined;

  return (
    <Tooltip
      side="top"
      content={
        <ReactionTooltip
          messageId={messageId}
          emoji={reaction.emoji}
          count={reaction.count}
          me={reaction.me}
        />
      }
    >
      <button
        type="button"
        aria-pressed={reaction.me}
        aria-label={label}
        disabled={disabled}
        // Which reaction it is: right click opens the message menu with "View reactions" on
        // this tab.
        data-reaction={reaction.emoji}
        data-entering={painted.entering || undefined}
        data-bump={painted.bump ?? undefined}
        onPointerEnter={preload}
        onFocus={preload}
        onClick={() => {
          onToggle(messageId, reaction.emoji, reaction.me);
        }}
        style={animation}
        className={cn(
          'flex h-7 items-center gap-1.5 rounded-full px-2.5 text-sm',
          'transition-[background-color,box-shadow,transform] duration-150 ease-out active:scale-95 disabled:active:scale-100',
          reaction.me
            ? 'bg-accent-soft text-accent-text ring-1 ring-inset ring-accent/60'
            : 'bg-surface-raised text-secondary ring-1 ring-inset ring-line hover:ring-line-strong/60',
        )}
      >
        <ReactionEmoji emoji={reaction.emoji} />
        <RollingNumber value={reaction.count} />
      </button>
    </Tooltip>
  );
});

/**
 * A chip's number, which rolls when it changes like a mechanical counter: the old one goes
 * out and the new one comes in, upwards when going up and downwards when going down. It's as
 * wide as its digits (tabular, in `ch`), so the chip doesn't change width when rolling and,
 * if the digit count changes, it adjusts by sliding. It doesn't roll on mount.
 */
export function RollingNumber({ value }: { readonly value: number }) {
  const [roll, setRoll] = useState(() => initialRollingCount(value));
  if (roll.value !== value) setRoll(rollCount(roll, value));
  const up = roll.direction === 'up';

  return (
    <span
      data-tabular
      data-roll={roll.direction ?? undefined}
      className="relative inline-block overflow-y-clip text-center font-medium transition-[width] duration-200 ease-out"
      style={{ width: `${String(String(value).length)}ch` }}
    >
      {roll.previous === null ? null : (
        <span
          key={`out-${String(roll.turn)}`}
          aria-hidden="true"
          className="absolute inset-0"
          style={{
            animation: `${up ? 'number-out-above' : 'number-out-below'} 160ms var(--ease-out) forwards`,
          }}
        >
          {roll.previous}
        </span>
      )}
      <span
        key={`in-${String(roll.turn)}`}
        className="block"
        style={
          roll.previous === null
            ? undefined
            : {
                animation: `${up ? 'number-in-from-below' : 'number-in-from-above'} 220ms var(--ease-out)`,
              }
        }
      >
        {value}
      </span>
    </span>
  );
}

/**
 * A chip's tooltip, as in Discord: the emoji big and "Ana, Bea and Luis reacted with
 * 👍". While who reacted is on its way, two dimmed lines of the same height, so the tooltip
 * doesn't change size when it arrives.
 */
function ReactionTooltip({
  messageId,
  emoji,
  count,
  me,
}: {
  readonly messageId: string;
  readonly emoji: string;
  readonly count: number;
  readonly me: boolean;
}) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  const { channelId, meId } = useContext(ReactionsContext);
  const reactors = useReactors(channelId, messageId, emoji);
  // For three names the first page is enough.
  const names = (reactors.data?.pages[0]?.users ?? [])
    .filter((user) => user.id !== meId)
    .map(reactorName);
  // Only you: it's known without asking. Otherwise, nobody is named until the list arrives
  // (else "You and 2 others" would show and then change to the names).
  const noWait = me && count === 1;
  const sentence =
    reactors.isSuccess || noWait
      ? reactionSentence({ mine: me, names, total: count, emoji }, t, f.list)
      : null;

  return (
    <span className="flex min-h-9 items-center gap-3">
      <span className="flex size-8 shrink-0 items-center justify-center">
        <ReactionEmoji emoji={emoji} large />
      </span>
      {sentence !== null ? (
        <span className="min-w-0 break-words">{sentence}</span>
      ) : reactors.isError ? (
        <span className="min-w-0 text-secondary">{t('message.reaction.view.error')}</span>
      ) : (
        <span className="flex w-40 flex-col gap-1.5" data-loading-reaction>
          <span className="sr-only">{t('message.reaction.who.loading')}</span>
          <span
            aria-hidden="true"
            className="block h-2.5 w-full animate-pulse rounded-ui bg-surface-hover"
          />
          <span
            aria-hidden="true"
            className="block h-2.5 w-2/3 animate-pulse rounded-ui bg-surface-hover"
          />
        </span>
      )}
    </span>
  );
}
