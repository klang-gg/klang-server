/**
 * The two orders of the left column, without DOM or store:
 *
 * - the rail's, which each person chooses and is saved in their account (docs/02,
 *   `rail_position`);
 * - the direct messages': the conversation with the most recent last message goes on top,
 *   except the ones you pin (docs/02, pinned conversations), which go above all of them,
 *   the last one you pinned first.
 */

/**
 * Compares two snowflakes from most recent to oldest, for `sort`.
 *
 * As text and not with BigInt: without leading zeros, a number with more digits is bigger,
 * and at equal length the character order decides. It's the same, without creating two
 * BigInts per comparison in a list that's sorted with every message.
 */
export function newestFirst(a: string, b: string): number {
  if (a.length !== b.length) return b.length - a.length;
  return a < b ? 1 : a > b ? -1 : 0;
}

/** What's needed from a conversation to sort it. */
export interface SortableConversation {
  readonly channelId: string;
  readonly lastMessageId?: string | null;
}

/**
 * When a conversation last moved: its last message or, if it has none, when it was opened
 * (the snowflake of its channel, which carries the date inside). Both are snowflakes and
 * compare the same way.
 */
export function lastActivityOf(conversation: SortableConversation): string {
  return conversation.lastMessageId ?? conversation.channelId;
}

/**
 * The conversations, from the one with the most recent message to the quietest.
 *
 * On a tie (there shouldn't be one: each message has its snowflake), the newest channel
 * first, so that the order doesn't depend on how they came.
 */
export function conversationOrder(conversations: readonly SortableConversation[]): string[] {
  return [...conversations]
    .sort(
      (a, b) =>
        newestFirst(lastActivityOf(a), lastActivityOf(b)) || newestFirst(a.channelId, b.channelId),
    )
    .map((conversation) => conversation.channelId);
}

/** The direct messages list in its two sections, by channel id. */
export interface DmListOrder {
  /** The pinned ones, from the last one you pinned to the first. */
  readonly pinned: readonly string[];
  /** The rest, by activity (`conversationOrder`). */
  readonly rest: readonly string[];
}

/**
 * The conversations in their two sections: on top the pinned ones (`pinned`: since when, in
 * milliseconds, per guild), from the most recent to the oldest; and below the others, by
 * activity, as always. What's pinned for a conversation that isn't in the list doesn't count.
 */
export function orderWithPinned(
  conversations: readonly (SortableConversation & { readonly guildId: string })[],
  pinned: Readonly<Record<string, number>>,
): DmListOrder {
  const top: (SortableConversation & { readonly since: number })[] = [];
  const rest: SortableConversation[] = [];
  for (const conversation of conversations) {
    const since = pinned[conversation.guildId];
    if (since === undefined) rest.push(conversation);
    else top.push({ channelId: conversation.channelId, since });
  }
  return {
    pinned: top
      // On a date tie (two pinned in the same millisecond), the newest channel first.
      .sort((a, b) => b.since - a.since || newestFirst(a.channelId, b.channelId))
      .map((conversation) => conversation.channelId),
    rest: conversationOrder(rest),
  };
}

/**
 * The order shown while the pointer is over the list: the one from when it entered.
 *
 * If a row moved up while you're about to click it, you'd click the one next to it. What has
 * gone, goes (you can't click something that no longer exists); what's new shows on top,
 * which is where the real order will put it when you leave.
 */
export function holdOrder(held: readonly string[], current: readonly string[]): string[] {
  const present = new Set(current);
  const before = new Set(held);
  return [...current.filter((id) => !before.has(id)), ...held.filter((id) => present.has(id))];
}

/** Two lists with the same things in the same order. */
export function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/**
 * The same as `holdOrder`, with the list's two sections. The pinned ones aren't held:
 * they only change when you pin or unpin (here or in another tab), and that has to be seen
 * at once, with the one coming in on top and the one leaving back in its place. If they've
 * changed, the whole current order applies (and whoever holds takes it as the new starting
 * point); if not, the rest stays as it was when the pointer entered.
 */
export function holdDmListOrder(held: DmListOrder, current: DmListOrder): DmListOrder {
  if (!sameOrder(held.pinned, current.pinned)) return current;
  return { pinned: current.pinned, rest: holdOrder(held.rest, current.rest) };
}

/**
 * The servers in the saved order.
 *
 * Those that aren't in it (just created or just joined, or one that arrived in another tab
 * while this order was being saved) go on top, in the order they were in: it's where `READY`
 * puts them and where they're seen when entering (docs/02). Returns the same list if nothing
 * changes, so as not to repaint the rail.
 */
export function applyRailOrder<T extends { readonly id: string }>(
  servers: readonly T[],
  order: readonly string[],
): readonly T[] {
  const position = new Map(order.map((id, index) => [id, index]));
  const loose = servers.filter((server) => !position.has(server.id));
  const placed = servers
    .filter((server) => position.has(server.id))
    .sort((a, b) => (position.get(a.id) ?? 0) - (position.get(b.id) ?? 0));
  const result = [...loose, ...placed];
  return result.every((server, index) => server === servers[index]) ? servers : result;
}

/**
 * Moves `id` to gap `gap` of the list **without it**: 0 is the very top and
 * `ids.length - 1`, the end. Null if it stays where it was.
 */
export function moveToGap(ids: readonly string[], id: string, gap: number): string[] | null {
  const from = ids.indexOf(id);
  if (from === -1) return null;
  const without = ids.filter((other) => other !== id);
  const target = Math.max(0, Math.min(gap, without.length));
  if (target === from) return null;
  return [...without.slice(0, target), id, ...without.slice(target)];
}
