/**
 * Who voted for each answer of a poll, like "View votes" in Discord (docs/08,
 * polls): on the left the answers with their count, the selected one lit; on the
 * right, the people who voted for it, 100 at a time when scrolling down and in a
 * virtualized list (a poll in a big server means thousands). If a vote arrives while it's
 * open, the list is fetched again (lib/polls.ts): no polling.
 */
import { useGatewayStore } from '@klang/client/gateway-store';
import { voteCount, type Poll, type PublicUser } from '@klang/shared';
import { Avatar, Dialog, DialogContent, DialogTitle, onRightClick, cn } from '@klang/ui';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { usePollVoters } from '../lib/polls.js';

import { PollAnswerEmoji } from './poll-answer-emoji.js';
import { ProfileDialog } from './profile-dialog.js';
import { useUserMenu } from './user-menu.js';

const ROW_HEIGHT = 44;

export function PollVotes({
  channelId,
  messageId,
  poll,
  onClose,
}: {
  readonly channelId: string;
  readonly messageId: string;
  readonly poll: Poll;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  // Each voter is a person like in any list: click, their profile; right click, their
  // menu. With the poll's server (if it belongs to one), for their roles and to moderate.
  const server = useGatewayStore(
    (state) => state.servers.find((s) => s.channels.some((c) => c.id === channelId)) ?? null,
  );
  const [profile, setProfile] = useState<PublicUser | null>(null);
  const { open: openMenu, menu } = useUserMenu({ server, onViewProfile: setProfile });
  // It opens on the first one with votes (the one people look at first).
  const [selected, setSelected] = useState<number>(
    () =>
      poll.answers.find((answer) => voteCount(poll, answer.id) > 0)?.id ?? poll.answers[0]?.id ?? 1,
  );
  const voters = usePollVoters(channelId, messageId, selected);
  const people = voters.data?.pages.flat() ?? [];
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
    if (!list || !voters.hasNextPage || voters.isFetchingNextPage) return;
    if (list.scrollHeight - list.scrollTop - list.clientHeight < ROW_HEIGHT * 10) {
      void voters.fetchNextPage();
    }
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
          <DialogTitle className="text-xl font-semibold">{t('poll.votesOf.title')}</DialogTitle>
          <p className="break-words pt-1 text-base text-secondary">{poll.question}</p>
        </header>
        <div className="grid min-h-0 flex-1 grid-rows-[auto_1fr] sm:grid-cols-[240px_1fr] sm:grid-rows-1">
          <div
            role="tablist"
            aria-orientation="vertical"
            aria-label={t('poll.votesOf.replies')}
            className="flex max-h-40 flex-col gap-0.5 overflow-y-auto border-b border-line p-2 sm:max-h-none sm:border-b-0 sm:border-r"
          >
            {poll.answers.map((answer) => {
              const active = answer.id === selected;
              return (
                <button
                  key={answer.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-controls={`voters-${messageId}`}
                  onClick={() => {
                    setSelected(answer.id);
                  }}
                  className={cn(
                    'flex min-h-10 items-center gap-2 rounded-ui px-2.5 py-1.5 text-left text-base outline-none',
                    'transition-colors duration-150 ease-out focus-visible:outline-2 focus-visible:outline-accent-hover',
                    active
                      ? 'bg-surface-selected text-primary'
                      : 'text-secondary hover:bg-surface-hover hover:text-primary',
                  )}
                >
                  {answer.emoji === null ? null : <PollAnswerEmoji emoji={answer.emoji} />}
                  <span className="min-w-0 flex-1 truncate">{answer.text}</span>
                  <span data-tabular className="shrink-0 text-sm text-muted">
                    {f.number(voteCount(poll, answer.id))}
                  </span>
                </button>
              );
            })}
          </div>

          <div
            ref={listRef}
            id={`voters-${messageId}`}
            role="tabpanel"
            onScroll={onScroll}
            className="min-h-0 overflow-y-auto p-2"
          >
            {voters.isPending ? (
              <p className="px-2 py-3 text-sm text-muted">{t('poll.votesOf.loading')}</p>
            ) : voters.isError ? (
              <p role="alert" className="px-2 py-3 text-sm text-danger-text">
                {t('poll.votesOf.error')}
              </p>
            ) : people.length === 0 ? (
              <p className="px-2 py-3 text-sm text-muted">{t('poll.votesOf.nobody')}</p>
            ) : (
              <ul className="relative w-full" style={{ height: virtual.getTotalSize() }}>
                {rows.map((row) => {
                  const person = people[row.index];
                  if (!person) return null;
                  return (
                    <li
                      key={person.id}
                      data-animates-images
                      {...onRightClick((x, y) => {
                        openMenu(person, x, y);
                      })}
                      className="absolute left-0 top-0 h-11 w-full rounded-ui hover:bg-surface-hover data-menu-open:bg-surface-hover"
                      style={{ transform: `translateY(${String(row.start)}px)` }}
                    >
                      <button
                        type="button"
                        onClick={() => {
                          setProfile(person);
                        }}
                        className="flex h-full w-full items-center gap-3 rounded-ui px-2 text-left outline-none focus-visible:outline-2 focus-visible:outline-accent-hover"
                      >
                        <Avatar
                          name={person.displayName}
                          src={person.avatarUrl}
                          accentColor={person.accentColor}
                          size="md"
                        />
                        <span className="min-w-0 flex-1 truncate text-base font-medium text-primary">
                          {person.displayName}
                        </span>
                        <span className="hidden min-w-0 truncate text-sm text-muted sm:block">
                          @{person.username}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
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
    </Dialog>
  );
}
