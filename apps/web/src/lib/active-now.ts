/**
 * "Active now" (docs/00, docs/08): which friends are playing and who is in a call, taken
 * from what already arrives through the gateway, without requesting anything.
 *
 * - **The calls** come from `voiceStates`, which only brings the channels this person sees
 *   (the gateway filters by `VIEW_CHANNEL`; DMs and groups, only their own). So there's
 *   nothing to hide here: what you don't see isn't there. A call shows if there's some friend
 *   **in view** inside (neither offline nor invisible).
 * - **The games** come from `activities`, which the gateway only spreads if their owner shows
 *   what they play and isn't invisible. A friend who's playing and in a call shows in the
 *   call's entry, with their game, and not twice.
 *
 * The column subscribes to the list of **keys** (`activeNowKeys`, strings: with
 * `useShallow`, a new message or a change of something else doesn't repaint it) and each card
 * to its own.
 */
import type { Activity, PresenceStatus, Relationship, VoiceState } from '@klang/shared';

export type ActiveNowEntry =
  | { readonly kind: 'voice'; readonly guildId: string; readonly channelId: string }
  | { readonly kind: 'game'; readonly userId: string };

/** What's needed from the store. */
export interface ActiveNowSource {
  readonly relationships: readonly Relationship[];
  readonly presences: Readonly<Record<string, PresenceStatus>>;
  readonly activities: Readonly<Record<string, Activity>>;
  readonly voiceStates: Readonly<Record<string, Readonly<Record<string, VoiceState>>>>;
}

export function activeNowKey(entry: ActiveNowEntry): string {
  return entry.kind === 'voice'
    ? `voice:${entry.guildId}:${entry.channelId}`
    : `game:${entry.userId}`;
}

export function activeNowEntry(key: string): ActiveNowEntry | null {
  const [type, a, b] = key.split(':');
  if (type === 'voice' && a && b) return { kind: 'voice', guildId: a, channelId: b };
  if (type === 'game' && a) return { kind: 'game', userId: a };
  return null;
}

/** The friends in view: neither offline nor invisible. */
export function visibleFriends(source: ActiveNowSource): Set<string> {
  const visible = new Set<string>();
  for (const relationship of source.relationships) {
    if (relationship.type !== 'friend') continue;
    const status = source.presences[relationship.user.id] ?? relationship.user.status;
    if (status !== 'offline' && status !== 'invisible') visible.add(relationship.user.id);
  }
  return visible;
}

/**
 * The entries, in order: first the calls (those with more friends on top and, on a tie, the
 * one that's been going longest), then the games (the one that started earliest on top: the
 * new ones come in at the bottom and what's on top doesn't jump).
 */
export function activeNowKeys(source: ActiveNowSource): string[] {
  const friends = visibleFriends(source);
  if (friends.size === 0) return [];

  const calls = new Map<string, { friends: number; since: string }>();
  const inCall = new Set<string>();
  for (const ofGuild of Object.values(source.voiceStates)) {
    for (const state of Object.values(ofGuild)) {
      if (!friends.has(state.userId)) continue;
      inCall.add(state.userId);
      const key = activeNowKey({
        kind: 'voice',
        guildId: state.guildId,
        channelId: state.channelId,
      });
      const before = calls.get(key);
      const since = state.channelSince;
      calls.set(key, {
        friends: (before?.friends ?? 0) + 1,
        since: before && before.since < since ? before.since : since,
      });
    }
  }

  const voice = [...calls]
    .sort(
      ([keyA, a], [keyB, b]) =>
        b.friends - a.friends || a.since.localeCompare(b.since) || keyA.localeCompare(keyB),
    )
    .map(([key]) => key);

  const games = [...friends]
    .flatMap((userId) => {
      const activity = source.activities[userId];
      return activity && !inCall.has(userId) ? [{ userId, since: activity.startedAt }] : [];
    })
    .sort((a, b) => a.since.localeCompare(b.since) || a.userId.localeCompare(b.userId))
    .map(({ userId }) => activeNowKey({ kind: 'game', userId }));

  return [...voice, ...games];
}

/**
 * Who is named in a call: the friends in view who are inside, by order of arrival in the room
 * (the state doesn't keep when each one joined: it goes by their id, stable).
 */
export function friendsInCall(
  participants: readonly VoiceState[],
  friends: ReadonlySet<string>,
): VoiceState[] {
  return participants
    .filter((state) => friends.has(state.userId))
    .sort((a, b) => a.userId.localeCompare(b.userId));
}

/**
 * Whose screen "Watch screen" opens: a friend's if any is sharing; if not, anyone's in the
 * call. Null if nobody is sharing.
 */
export function screenToWatch(
  participants: readonly VoiceState[],
  friends: ReadonlySet<string>,
  me: string | null,
): VoiceState | null {
  const sharing = participants.filter((state) => state.selfStream && state.userId !== me);
  return sharing.find((state) => friends.has(state.userId)) ?? sharing[0] ?? null;
}

/** The ids of the friends in view, in order: strings, for a selector with `useShallow`. */
export function visibleFriendIds(source: ActiveNowSource): string[] {
  return [...visibleFriends(source)].sort();
}
