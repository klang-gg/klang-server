/**
 * "Is typing": the three pulsing dots and, in the rows of the lists, who (docs/08, typing in
 * lists). Used by the line above the composer and by the rows of the
 * conversation list and of a server's channel list.
 *
 * Each row subscribes to who is typing in **its** channel (`useWhoIsTyping`) and nothing else:
 * a notice in another channel doesn't repaint it, nor does the whole list repaint for any.
 */
import { useGatewayStore, useWhoIsTyping } from '@klang/client/gateway-store';
import type { GuildMember, PublicProfile } from '@klang/shared';
import { Avatar, Tooltip, cn } from '@klang/ui';
import { UserRound } from 'lucide-react';
import { memo } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';

import { useFormatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';

/** How many faces at most in a row: with more, the dots and the tooltip already say it. */
const MAX_FACES = 2;

/** The three pulsing dots, in the colour of the surrounding text. */
export function TypingDots({ className }: { readonly className?: string | undefined }) {
  return (
    <span aria-hidden="true" className={cn('flex items-center gap-[3px]', className)}>
      {[0, 1, 2].map((dot) => (
        <span
          key={dot}
          className="size-1 animate-[typing-dot_1.2s_ease-in-out_infinite] rounded-full bg-current"
          style={{ animationDelay: `${String(dot * 150)}ms` }}
        />
      ))}
    </span>
  );
}

/**
 * The phrase: "Ana is typing", "Ana and Luis are typing" or, with more than three, "Several
 * people are typing". The same inside the conversation, for the screen reader of a row and in
 * its tooltip.
 */
export function TypingPhrase({ names }: { readonly names: readonly string[] }) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  return names.length <= 3 ? (
    <SafeTrans
      t={t}
      i18nKey="typing.people"
      count={names.length}
      values={{ names: f.list(names) }}
      components={{ strong: <strong className="font-semibold text-primary" /> }}
    />
  ) : (
    t('typing.multiple')
  );
}

/**
 * Who someone typing is, with whatever is known about them: their member entry in the server
 * (with their nickname), their current profile or, in a DM or a group, the conversation's copy.
 */
function typistOf(
  member: GuildMember | undefined,
  profile: PublicProfile | undefined,
  fromConversation: PublicProfile | undefined,
): { readonly name: string; readonly user: PublicProfile } | null {
  const user = profile ?? member?.user ?? fromConversation ?? null;
  if (user === null) return null;
  return { name: member?.nickname ?? user.displayName, user };
}

/** The face of whoever is typing, which subscribes to its own and nothing else. */
function TypingFace({
  guildId,
  userId,
  people,
}: {
  readonly guildId: string;
  readonly userId: string;
  readonly people: readonly PublicProfile[] | undefined;
}) {
  const member = useGatewayStore((state) => state.members[guildId]?.[userId]);
  const profile = useGatewayStore((state) => state.profiles[userId]);
  const typist = typistOf(
    member,
    profile,
    people?.find((person) => person.id === userId),
  );

  return (
    // The ring in the row's colour separates one face from the other, like the presence
    // cutout (`--avatar-cutout`), and follows the row when its background changes.
    <span
      className="flex rounded-full"
      style={{ boxShadow: '0 0 0 1.5px var(--avatar-cutout, var(--surface-ground))' }}
    >
      {typist === null ? (
        // Still without their member entry (a big server): the silhouette, not made-up initials.
        <span className="flex size-4 items-center justify-center rounded-full bg-surface-hover text-muted">
          <UserRound className="size-2.5" />
        </span>
      ) : (
        <Avatar
          name={typist.name}
          src={typist.user.avatarUrl}
          accentColor={typist.user.accentColor}
          size="xs"
          className="size-4 text-[9px]"
        />
      )}
    </span>
  );
}

function Typists({
  typists,
  guildId,
  people,
  withFaces,
  id,
}: {
  readonly typists: readonly string[];
  readonly guildId: string;
  readonly people: readonly PublicProfile[] | undefined;
  readonly withFaces: boolean;
  readonly id: string | undefined;
}) {
  const { t } = useTranslation('chat');
  const someone = t('private.someone');
  // The names, at once and as a list of strings: it only changes if one of them changes.
  const names = useGatewayStore(
    useShallow((state) =>
      typists.map(
        (userId) =>
          typistOf(
            state.members[guildId]?.[userId],
            state.profiles[userId],
            people?.find((person) => person.id === userId),
          )?.name ?? someone,
      ),
    ),
  );
  const phrase = <TypingPhrase names={names} />;

  const mark = (
    <span
      data-typing={typists.join(' ')}
      // It comes in growing a little, like the unread dot (docs/08, nothing pops in),
      // and leaves without more: once gone there's nothing left to look at.
      className="flex shrink-0 animate-[pop-in_200ms_var(--ease-out)] items-center gap-1.5"
    >
      <TypingDots />
      {withFaces ? (
        <span aria-hidden="true" className="flex items-center -space-x-1">
          {typists.slice(0, MAX_FACES).map((userId) => (
            <TypingFace key={userId} guildId={guildId} userId={userId} people={people} />
          ))}
        </span>
      ) : null}
      <span id={id} className="sr-only">
        {phrase}
      </span>
    </span>
  );

  // With faces, who each one is goes in its tooltip, like whoever handles a ticket.
  return withFaces ? (
    <Tooltip content={phrase} side="top">
      {mark}
    </Tooltip>
  ) : (
    mark
  );
}

/**
 * "Is typing" in the row of a conversation or a channel: the dots and, if the row doesn't
 * already say who it is (a server channel), up to two faces. With nobody typing, nothing. It
 * goes after the name, which doesn't move: at most it's truncated earlier.
 */
export const TypingInRow = memo(function TypingInRow({
  channelId,
  guildId,
  people,
  withFaces = false,
  id,
}: {
  readonly channelId: string;
  readonly guildId: string;
  /** In a DM or a group, the people of the conversation: the names come from there. */
  readonly people?: readonly PublicProfile[] | undefined;
  readonly withFaces?: boolean | undefined;
  /** The id of the screen reader text, for an `aria-describedby`. */
  readonly id?: string | undefined;
}) {
  const typists = useWhoIsTyping(channelId);
  if (typists.length === 0) return null;
  return (
    <Typists typists={typists} guildId={guildId} people={people} withFaces={withFaces} id={id} />
  );
});
