/**
 * "View reactions", like in Discord (docs/08): on the left a tab per emoji with its count,
 * the selected one lit; on the right who reacted with that emoji, 25 at a time when
 * scrolling down and in a virtualized list (a message in a big server has thousands). It's
 * kept up to date with the events while it's open (lib/reactions.ts): the counts come from
 * the message, and the people, from its list. No polling.
 *
 * Whoever manages messages (docs/04, removing others' reactions) also sees "Remove"
 * when hovering each person and, at the bottom, "Remove all" for that emoji, which asks
 * first. Without the permission there isn't a single extra button: the view is the usual one.
 *
 * It's the same mould as a poll's "View votes" (poll-votes.tsx).
 */
import { liveProfile, useGatewayStore } from '@klang/client/gateway-store';
import { useRemoveReactions } from '@klang/client/messages';
import { reactionName, useReactors } from '@klang/client/reactions';
import type { Message, PublicUser } from '@klang/shared';
import { Avatar, Button, Dialog, DialogContent, DialogTitle, onRightClick, cn } from '@klang/ui';
import { useVirtualizer } from '@tanstack/react-virtual';
import { createContext, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { notifyFailure } from '../lib/menu-actions.js';

import { BotTagFor } from './bot-tag.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { ProfileDialog } from './profile-dialog.js';
import { ReactionEmoji, reactorName } from './reactions.js';
import { useUserMenu } from './user-menu.js';

const ROW_HEIGHT = 44;

/**
 * Open "View reactions" of a message, on an emoji's tab if asked (the one of the chip the
 * menu was opened on). The conversation provides it; outside it there's none.
 */
export const ViewReactionsContext = createContext<
  ((message: Message, emoji?: string) => void) | null
>(null);

/** The tab it opens with: the requested one (the chip's) or the one with the most. */
export function initialReactionTab(message: Message, requested: string | null): string | null {
  if (requested !== null && message.reactions.some((r) => r.emoji === requested)) return requested;
  let best: Message['reactions'][number] | undefined;
  for (const reaction of message.reactions) {
    if (!best || reaction.count > best.count) best = reaction;
  }
  return best?.emoji ?? null;
}

export function ViewReactions({
  message,
  initialEmoji,
  canRemove,
  onClose,
}: {
  /** The message as it is now: with each reaction that arrives, its counts change. */
  readonly message: Message;
  readonly initialEmoji: string | null;
  /**
   * `MANAGE_MESSAGES` in the channel (only in servers): "Remove" on each person and "Remove
   * all" at the bottom. The API checks it again.
   */
  readonly canRemove: boolean;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  const channelId = message.channelId;
  const meId = useGatewayStore((state) => state.user?.id ?? null);
  // Each person is a row like in any list: click, their profile; right click, their menu.
  // With the message's server (if it belongs to one), for their roles and to moderate.
  const server = useGatewayStore(
    (state) => state.servers.find((s) => s.channels.some((c) => c.id === channelId)) ?? null,
  );
  const [profile, setProfile] = useState<PublicUser | null>(null);
  const { open: openMenu, menu } = useUserMenu({ server, onViewProfile: setProfile });
  const [requested, setRequested] = useState(() => initialReactionTab(message, initialEmoji));
  // If the selected reaction is left with nobody (and without a chip), the first one left.
  const selected = initialReactionTab(message, requested);
  const selectedReaction = message.reactions.find((r) => r.emoji === selected) ?? null;
  const who = useReactors(channelId, message.id, selected ?? '', selected !== null);

  const remove = useRemoveReactions(channelId);
  /**
   * The ones being removed (`emoji person`): the row goes away on the same click and comes
   * back if the API says no. When it answers, the list no longer has it (`useRemoveReactions`).
   */
  const [removing, setRemoving] = useState<ReadonlySet<string>>(() => new Set());
  /** The emoji whose reactions are all going to be removed: it asks first. */
  const [confirmingAll, setConfirmingAll] = useState<string | null>(null);
  const toConfirm = message.reactions.find((r) => r.emoji === confirmingAll);

  const people =
    selected === null
      ? []
      : (who.data?.pages.flatMap((p) => p.users) ?? []).filter(
          (p) => !removing.has(`${selected} ${p.id}`),
        );
  const listRef = useRef<HTMLDivElement>(null);
  const virtual = useVirtualizer({
    count: people.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => ROW_HEIGHT,
    gap: 2,
    overscan: 8,
  });
  const rows = virtual.getVirtualItems();
  /** Near the end, the next page (on scroll, not by polling). */
  const onScroll = (): void => {
    const list = listRef.current;
    if (!list || !who.hasNextPage || who.isFetchingNextPage) return;
    if (list.scrollHeight - list.scrollTop - list.clientHeight < ROW_HEIGHT * 10) {
      void who.fetchNextPage();
    }
  };

  const removeFrom = (emoji: string, userId: string): void => {
    const key = `${emoji} ${userId}`;
    setRemoving((before) => new Set(before).add(key));
    remove
      .mutateAsync({ messageId: message.id, emoji, userId })
      .catch((error: unknown) => {
        notifyFailure(error, t('message.reaction.remove.failed'));
      })
      .finally(() => {
        setRemoving((before) => {
          const after = new Set(before);
          after.delete(key);
          return after;
        });
      });
  };

  return (
    <Dialog
      open
      onOpenChange={(open: boolean) => {
        if (!open) onClose();
      }}
    >
      <DialogContent bare size="lg" className="h-[min(560px,85dvh)]">
        <header className="shrink-0 border-b border-line px-6 pb-4 pt-6">
          <DialogTitle className="text-xl font-semibold">
            {t('message.reaction.view.title')}
          </DialogTitle>
        </header>
        <div className="grid min-h-0 flex-1 grid-rows-[auto_1fr] sm:grid-cols-[144px_1fr] sm:grid-rows-1">
          <div
            role="tablist"
            aria-orientation="vertical"
            aria-label={t('message.reaction.view.emojis')}
            className="flex gap-0.5 overflow-x-auto border-b border-line p-2 sm:flex-col sm:overflow-y-auto sm:overflow-x-visible sm:border-b-0 sm:border-r"
          >
            {message.reactions.map((reaction) => {
              const active = reaction.emoji === selected;
              return (
                <button
                  key={reaction.emoji}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-controls={`reactors-${message.id}`}
                  aria-label={t('message.reaction.label', {
                    emoji: reactionName(reaction.emoji),
                    count: reaction.count,
                  })}
                  onClick={() => {
                    setRequested(reaction.emoji);
                  }}
                  className={cn(
                    'flex min-h-10 shrink-0 items-center gap-2 rounded-ui px-2.5 py-1.5 text-left text-base outline-none',
                    'transition-colors duration-150 ease-out focus-visible:outline-2 focus-visible:outline-accent-hover',
                    active
                      ? 'bg-surface-selected text-primary'
                      : 'text-secondary hover:bg-surface-hover hover:text-primary',
                  )}
                >
                  <ReactionEmoji emoji={reaction.emoji} />
                  <span data-tabular className="ml-auto text-sm">
                    {f.number(reaction.count)}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex min-h-0 flex-col">
            <div
              ref={listRef}
              id={`reactors-${message.id}`}
              role="tabpanel"
              onScroll={onScroll}
              className="min-h-0 flex-1 overflow-y-auto p-2"
            >
              {selected === null ? (
                <p className="px-2 py-3 text-sm text-muted">{t('message.reaction.view.nobody')}</p>
              ) : who.isPending ? (
                <p className="px-2 py-3 text-sm text-muted">{t('message.reaction.who.loading')}</p>
              ) : who.isError ? (
                <p role="alert" className="px-2 py-3 text-sm text-danger-text">
                  {t('message.reaction.view.error')}
                </p>
              ) : people.length === 0 ? (
                <p className="px-2 py-3 text-sm text-muted">{t('message.reaction.view.nobody')}</p>
              ) : (
                <ul className="relative w-full" style={{ height: virtual.getTotalSize() }}>
                  {rows.map((row) => {
                    const copy = people[row.index];
                    if (!copy) return null;
                    const person = liveProfile(copy);
                    const name = reactorName(copy);
                    return (
                      <li
                        key={person.id}
                        data-animates-images
                        {...onRightClick((x, y) => {
                          openMenu(person, x, y, copy.nickname);
                        })}
                        className="reveal absolute left-0 top-0 flex h-11 w-full items-center gap-1 rounded-ui hover:bg-surface-hover data-menu-open:bg-surface-hover"
                        style={{ transform: `translateY(${String(row.start)}px)` }}
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setProfile(person);
                          }}
                          className="flex h-full min-w-0 flex-1 items-center gap-3 rounded-ui px-2 text-left outline-none focus-visible:outline-2 focus-visible:outline-accent-hover"
                        >
                          <Avatar
                            name={person.displayName}
                            src={person.avatarUrl}
                            accentColor={person.accentColor}
                            size="md"
                          />
                          <span className="flex min-w-0 flex-1 items-center gap-1.5">
                            <span className="min-w-0 truncate text-base font-medium text-primary">
                              {name}
                            </span>
                            <BotTagFor user={person} tooltip={false} />
                          </span>
                          <span className="hidden min-w-0 truncate text-sm text-muted sm:block">
                            @{person.username}
                          </span>
                        </button>
                        {/* Yours is removed with its chip, as always: here, the others'. */}
                        {canRemove && person.id !== meId ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-label={t('message.reaction.remove.fromSomeone', { name })}
                            onClick={() => {
                              removeFrom(selected, person.id);
                            }}
                            className={cn(
                              'revealable mr-1.5 h-7 px-2.5 hover:bg-surface-selected hover:text-danger-text',
                              // With no pointer hovering (on a touch screen), in view.
                              '[@media(hover:none)]:pointer-events-auto [@media(hover:none)]:scale-100 [@media(hover:none)]:opacity-100',
                            )}
                          >
                            {t('message.reaction.remove.one')}
                          </Button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            {canRemove && selectedReaction ? (
              <footer className="flex shrink-0 items-center gap-3 border-t border-line py-2 pl-4 pr-2">
                <p className="min-w-0 flex-1 truncate text-sm text-muted">
                  {t('message.reaction.remove.overview', {
                    count: selectedReaction.count,
                    emoji: reactionName(selectedReaction.emoji),
                  })}
                </p>
                <Button
                  variant="ghost"
                  size="sm"
                  className="hover:text-danger-text"
                  onClick={() => {
                    setConfirmingAll(selectedReaction.emoji);
                  }}
                >
                  {t('message.reaction.remove.all')}
                </Button>
              </footer>
            ) : null}
          </div>
        </div>
      </DialogContent>
      {menu}
      <ProfileDialog
        user={profile}
        {...(server ? { server } : {})}
        onClose={() => {
          setProfile(null);
        }}
      />
      <ConfirmDialog
        open={confirmingAll !== null}
        onOpenChange={(open) => {
          if (!open) setConfirmingAll(null);
        }}
        title={t('message.reaction.remove.ofEmoji.title', {
          emoji: reactionName(confirmingAll ?? ''),
        })}
        action={t('message.reaction.remove.ofEmoji.action')}
        onConfirm={() => {
          const emoji = confirmingAll;
          setConfirmingAll(null);
          if (emoji === null) return;
          remove.mutateAsync({ messageId: message.id, emoji }).catch((error: unknown) => {
            notifyFailure(error, t('message.reaction.remove.failedMany'));
          });
        }}
      >
        <p>
          {t('message.reaction.remove.ofEmoji.text', {
            count: toConfirm?.count ?? 0,
            emoji: reactionName(confirmingAll ?? ''),
          })}
        </p>
      </ConfirmDialog>
    </Dialog>
  );
}
