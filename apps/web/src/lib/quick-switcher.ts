/**
 * The quick switcher (Ctrl+K, ⌘K on macOS; docs/08, quick switcher): jump to any server,
 * channel, DM, group or friend by typing, as in Discord.
 *
 * Only over what's already in memory: the servers as you see them (only the channels with
 * `VIEW_CHANNEL`, already filtered by the gateway), your conversations and your friends. No
 * request until you pick a friend you have no DM with. Here, without React or DOM: what the
 * list contains (`switcherItems`), how a query is read (`parseQuery`) and how it's ranked
 * (`rankSwitcher`), so it can all be tested alone.
 */

import type { PrivateChannel, ReadState } from '@klang/client/gateway-store';
import { newestFirst, lastActivityOf } from '@klang/client/sidebar-order';
import { isMutedNow, type Relationship, type Server } from '@klang/shared';

export type SwitcherKind = 'server' | 'channel' | 'dm' | 'group' | 'friend';

export interface SwitcherItem {
  /** Unique in the list: `channel:<id>`, `server:<id>`, `dm:<channelId>`, `friend:<userId>`. */
  readonly key: string;
  readonly kind: SwitcherKind;
  /** What's shown and what's matched first. */
  readonly name: string;
  /** Also matched, with less weight: a person's username. */
  readonly alias: string | null;
  /** Where it is: a channel's server. */
  readonly context: string | null;
  /** The server (server and channel), or null. */
  readonly guildId: string | null;
  /** The channel (server channel, DM, group), or null. */
  readonly channelId: string | null;
  /** The person (DM and friend), or null. */
  readonly userId: string | null;
  readonly channelType: 'text' | 'voice' | null;
  /** Something unread that calls you: never in what's muted. */
  readonly unread: boolean;
  readonly mentions: number;
  readonly muted: boolean;
  /** Its place in the lists you know (the rail, the DM list, the channel list): ties. */
  readonly order: number;
}

/** What `switcherItems` reads from the gateway store (and nothing else). */
export interface SwitcherSource {
  readonly servers: readonly Server[];
  readonly privateChannels: readonly PrivateChannel[];
  readonly relationships: readonly Relationship[];
  readonly readStates: Readonly<Record<string, ReadState>>;
  readonly lastMessages: Readonly<Record<string, string>>;
  readonly mutedGuilds: Readonly<Record<string, number>>;
  readonly mutedChannels: Readonly<Record<string, number>>;
}

function isUnread(lastMessageId: string | null | undefined, read: ReadState | undefined): boolean {
  if (lastMessageId == null) return false;
  if (!read?.lastReadMessageId) return true;
  return BigInt(lastMessageId) > BigInt(read.lastReadMessageId);
}

/**
 * Everything the switcher can take you to, in the order of the lists: the conversations by
 * activity, then the servers in your rail's order with their channels, then the friends
 * you have no DM with. Unread and muted are said as the lists say them: what's muted
 * doesn't claim (its mentions do).
 */
export function switcherItems(source: SwitcherSource, now: number): SwitcherItem[] {
  const items: SwitcherItem[] = [];
  let order = 0;

  const conversations = [...source.privateChannels].sort((a, b) =>
    newestFirst(lastActivityOf(a), lastActivityOf(b)),
  );
  const withDm = new Set<string>();
  for (const conversation of conversations) {
    const muted = isMutedNow(source.mutedGuilds[conversation.guildId], now);
    const read = source.readStates[conversation.channelId];
    const other = conversation.type === 'dm' ? conversation.recipients[0] : undefined;
    if (other) withDm.add(other.id);
    items.push({
      key: `${conversation.type}:${conversation.channelId}`,
      kind: conversation.type,
      name:
        conversation.name ?? conversation.recipients.map((person) => person.displayName).join(', '),
      alias: other?.username ?? null,
      context: null,
      guildId: conversation.guildId,
      channelId: conversation.channelId,
      userId: other?.id ?? null,
      channelType: null,
      unread: !muted && isUnread(conversation.lastMessageId, read),
      mentions: read?.mentionCount ?? 0,
      muted,
      order: order++,
    });
  }

  for (const server of source.servers) {
    const serverMuted = isMutedNow(source.mutedGuilds[server.id], now);
    let serverUnread = false;
    let serverMentions = 0;
    const channels: SwitcherItem[] = [];
    for (const channel of server.channels) {
      if (channel.type === 'category') continue;
      const read = source.readStates[channel.id];
      // Its own mute or its category's (Klang 0.0.24).
      const muted =
        serverMuted ||
        isMutedNow(source.mutedChannels[channel.id], now) ||
        (channel.parentId != null && isMutedNow(source.mutedChannels[channel.parentId], now));
      const unread = !muted && isUnread(source.lastMessages[channel.id], read);
      const mentions = read?.mentionCount ?? 0;
      serverUnread ||= unread;
      serverMentions += mentions;
      channels.push({
        key: `channel:${channel.id}`,
        kind: 'channel',
        name: channel.name,
        alias: null,
        context: server.name,
        guildId: server.id,
        channelId: channel.id,
        userId: null,
        channelType: channel.type,
        unread,
        mentions,
        muted,
        order: 0,
      });
    }
    items.push({
      key: `server:${server.id}`,
      kind: 'server',
      name: server.name,
      alias: null,
      context: null,
      guildId: server.id,
      channelId: null,
      userId: null,
      channelType: null,
      unread: serverUnread,
      mentions: serverMentions,
      muted: serverMuted,
      order: order++,
    });
    for (const channel of channels) items.push({ ...channel, order: order++ });
  }

  for (const relationship of source.relationships) {
    if (relationship.type !== 'friend' || withDm.has(relationship.user.id)) continue;
    items.push({
      key: `friend:${relationship.user.id}`,
      kind: 'friend',
      name: relationship.user.displayName,
      alias: relationship.user.username,
      context: null,
      guildId: null,
      channelId: null,
      userId: relationship.user.id,
      channelType: null,
      unread: false,
      mentions: 0,
      muted: false,
      order: order++,
    });
  }
  return items;
}

// --- The query ---

/**
 * What a prefix narrows the list to, as in Discord: `#` channels, `!` voice channels, `@`
 * people (DMs, groups and friends) and `*` servers.
 */
export type SwitcherScope = 'all' | 'channels' | 'voice' | 'people' | 'servers';

export const SCOPE_PREFIXES = {
  '#': 'channels',
  '!': 'voice',
  '@': 'people',
  '*': 'servers',
} as const;

export function parseQuery(query: string): {
  readonly scope: SwitcherScope;
  readonly text: string;
} {
  const trimmed = query.trimStart();
  const prefix = trimmed.charAt(0);
  if (Object.hasOwn(SCOPE_PREFIXES, prefix)) {
    return {
      scope: SCOPE_PREFIXES[prefix as keyof typeof SCOPE_PREFIXES],
      text: trimmed.slice(1).trim(),
    };
  }
  return { scope: 'all', text: trimmed.trim() };
}

function inScope(item: SwitcherItem, scope: SwitcherScope): boolean {
  switch (scope) {
    case 'all':
      return true;
    case 'channels':
      return item.kind === 'channel';
    case 'voice':
      return item.kind === 'channel' && item.channelType === 'voice';
    case 'people':
      return item.kind === 'dm' || item.kind === 'group' || item.kind === 'friend';
    case 'servers':
      return item.kind === 'server';
  }
}

// --- Matching ---

/**
 * A text without accents or case, with where each of its characters came from: `Él` and `el`
 * are the same, and the highlighted letters are those of the original name.
 */
export function foldWithMap(text: string): { readonly folded: string; readonly from: number[] } {
  let folded = '';
  const from: number[] = [];
  let index = 0;
  for (const char of text) {
    const simple = char.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    from.push(...new Array<number>(simple.length).fill(index));
    folded += simple;
    index += char.length;
  }
  return { folded, from };
}

/** Without accents or case, for the query. */
export function fold(text: string): string {
  return foldWithMap(text).folded;
}

const BOUNDARY = /[\s\-_.,:;/()[\]'’]/;

function isWordStart(text: string, index: number): boolean {
  return index === 0 || BOUNDARY.test(text.charAt(index - 1));
}

/** A match: how good it is and which characters of the original matched (start, end). */
export interface Match {
  readonly score: number;
  readonly ranges: readonly (readonly [number, number])[];
}

function rangesOf(positions: readonly number[], from: readonly number[], original: string) {
  const ranges: [number, number][] = [];
  for (const position of positions) {
    const start = from[position] ?? 0;
    // The end: up to the next original character (a `ñ` is one even if it folded to two).
    const char = String.fromCodePoint(original.codePointAt(start) ?? 0);
    const end = start + char.length;
    const last = ranges.at(-1);
    if (last && last[1] >= start) last[1] = Math.max(last[1], end);
    else ranges.push([start, end]);
  }
  return ranges;
}

/**
 * How well the query (already folded) matches a name, in tiers that never overlap: the whole
 * name (1000), its start (800), the start of one of its words (600), anywhere (400) and,
 * last, the letters in order with gaps (up to 300, better the fewer and shorter the gaps and
 * the more word starts they hit, like "gnrl" for "general"). Null, no match. Without
 * `inOrder` (a username: random ones like guest-w5ns9vgr9m hold any three letters), only up
 * to "anywhere".
 */
export function matchName(query: string, name: string, inOrder = true): Match | null {
  if (query === '') return { score: 0, ranges: [] };
  const { folded, from } = foldWithMap(name);
  const span = (start: number): Match => ({
    score: 0,
    ranges: rangesOf(
      Array.from({ length: query.length }, (_, i) => start + i),
      from,
      name,
    ),
  });

  if (folded === query) return { ...span(0), score: 1000 };
  if (folded.startsWith(query)) return { ...span(0), score: 800 - Math.min(folded.length, 100) };

  let anywhere = -1;
  for (let at = folded.indexOf(query); at !== -1; at = folded.indexOf(query, at + 1)) {
    if (isWordStart(folded, at)) return { ...span(at), score: 600 - Math.min(at, 100) };
    if (anywhere === -1) anywhere = at;
  }
  if (anywhere !== -1) return { ...span(anywhere), score: 400 - Math.min(anywhere, 100) };
  if (!inOrder) return null;

  // The letters in order. Greedy, but a word start a little ahead is preferred over a
  // loose letter (not over the one that continues a run).
  const positions: number[] = [];
  let at = 0;
  let score = 300;
  for (const char of query) {
    if (char === ' ') continue;
    let found = folded.indexOf(char, at);
    if (found === -1) return null;
    // Right after the previous one, it's taken: a run of letters beats a word start.
    const run = found === at && positions.length > 0;
    for (let ahead = found; !run && ahead !== -1 && ahead < found + 12;) {
      if (isWordStart(folded, ahead)) {
        found = ahead;
        break;
      }
      ahead = folded.indexOf(char, ahead + 1);
    }
    const previous = positions.at(-1);
    if (previous !== undefined && found !== previous + 1)
      score -= 8 + Math.min(found - previous, 20);
    if (isWordStart(folded, found)) score += 6;
    positions.push(found);
    at = found + 1;
  }
  // Letters scattered over a long name are noise, not a match: either they hold together
  // (within three times as many characters as were typed) or each jump lands on a word start
  // (an acronym: `cdl` for `Club de lectura`).
  const first = positions[0] ?? 0;
  const last = positions.at(-1) ?? 0;
  const acronym = positions.every(
    (position, i) =>
      i === 0 || position === (positions[i - 1] ?? 0) + 1 || isWordStart(folded, position),
  );
  if (!acronym && last - first + 1 > positions.length * 3) return null;
  if (first !== 0) score -= 10;
  return { score: Math.max(101, Math.min(score, 300)), ranges: rangesOf(positions, from, name) };
}

// --- Ranking ---

/** Recently visited places, by item key, with when (milliseconds). */
export type Recents = Readonly<Record<string, number>>;

export interface RankedItem {
  readonly item: SwitcherItem;
  /** The letters of the name to highlight. */
  readonly ranges: readonly (readonly [number, number])[];
}

/** How many come out at most: past that, typing one more letter is quicker than scrolling. */
export const MAX_RESULTS = 200;

/** On top of the match, what calls you or you've been to lately: less than a tier. */
function bonus(item: SwitcherItem, recents: Recents, now: number, current: string | null): number {
  let points = 0;
  if (item.mentions > 0) points += 60;
  else if (item.unread) points += 30;
  const visited = recents[item.key];
  if (visited !== undefined) {
    // Today, up to 50; it fades in a week.
    const days = (now - visited) / 86_400_000;
    points += Math.max(0, 50 - days * 7);
  }
  if (item.muted) points -= 20;
  if (item.key === current) points -= 80;
  // A DM over a server with the same name: you usually go to people.
  if (item.kind === 'dm' || item.kind === 'friend') points += 5;
  return points;
}

/**
 * The list for a query, best first.
 *
 * Without text (or only a prefix), no ranking by letters: first what calls you (mentions,
 * then unread), then where you've been lately, then the rest in the order of the lists.
 * Without a prefix, the empty list doesn't bring every channel (that's what typing is for):
 * your conversations and servers, plus the channels that call you or you visited. The place
 * you're in goes last: you're already there.
 */
export function rankSwitcher(
  items: readonly SwitcherItem[],
  query: string,
  recents: Recents,
  now: number,
  current: string | null,
): RankedItem[] {
  const { scope, text } = parseQuery(query);
  const folded = fold(text).replace(/\s+/g, ' ');
  const candidates = items.filter((item) => inScope(item, scope));

  if (folded === '') {
    const browsing = scope !== 'all';
    const tier = (item: SwitcherItem): number =>
      // Without a prefix, a server doesn't claim nor count as visited: its channels already do.
      !browsing && item.kind === 'server'
        ? 3
        : item.mentions > 0
          ? 0
          : item.unread
            ? 1
            : recents[item.key] !== undefined
              ? 2
              : 3;
    return candidates
      .filter((item) => browsing || item.kind !== 'channel' || tier(item) < 3)
      .filter((item) => browsing || item.kind !== 'friend')
      .map((item) => ({ item, tier: item.key === current ? 4 : tier(item) }))
      .sort(
        (a, b) =>
          a.tier - b.tier ||
          (a.tier === 0 ? b.item.mentions - a.item.mentions : 0) ||
          (a.tier === 2 ? (recents[b.item.key] ?? 0) - (recents[a.item.key] ?? 0) : 0) ||
          a.item.order - b.item.order,
      )
      .slice(0, MAX_RESULTS)
      .map(({ item }) => ({ item, ranges: [] }));
  }

  const ranked: { item: SwitcherItem; score: number; ranges: Match['ranges'] }[] = [];
  for (const item of candidates) {
    const byName = matchName(folded, item.name);
    // The username, a step below the name, without highlighting (it isn't shown whole) and
    // never by loose letters.
    const byAlias = item.alias === null ? null : matchName(folded, item.alias, false);
    const best =
      byName && (!byAlias || byName.score >= byAlias.score - 50)
        ? byName
        : byAlias
          ? { score: byAlias.score - 50, ranges: [] }
          : null;
    if (!best) continue;
    ranked.push({
      item,
      score: best.score + bonus(item, recents, now, current),
      ranges: best.ranges,
    });
  }
  return ranked
    .sort(
      (a, b) =>
        b.score - a.score || a.item.name.length - b.item.name.length || a.item.order - b.item.order,
    )
    .slice(0, MAX_RESULTS)
    .map(({ item, ranges }) => ({ item, ranges }));
}

// --- Where you've been ---

const RECENTS_KEY = 'klang:quick-switcher-recents';
const MAX_RECENTS = 30;

function readRecents(): Record<string, number> {
  try {
    const stored = localStorage.getItem(RECENTS_KEY);
    const data: unknown = stored ? JSON.parse(stored) : {};
    if (typeof data !== 'object' || data === null) return {};
    return Object.fromEntries(
      Object.entries(data).filter(
        (entry): entry is [string, number] => typeof entry[1] === 'number',
      ),
    );
  } catch {
    return {};
  }
}

let recents: Record<string, number> | null = null;

/** Where you've been lately, in this browser (a per-viewer convenience, like the last channel). */
export function getRecents(): Recents {
  recents ??= readRecents();
  return recents;
}

/**
 * The key of the place at an address: a server channel (and its server), or a DM or group.
 * Null elsewhere.
 */
export function placeOf(
  pathname: string,
  privateChannels: readonly PrivateChannel[],
): readonly string[] {
  const server = /^\/servers\/(\d+)\/(\d+)\/?$/.exec(pathname);
  if (server?.[1] && server[2]) return [`channel:${server[2]}`, `server:${server[1]}`];
  const conversation = /^\/messages\/(\d+)\/?$/.exec(pathname);
  if (conversation?.[1]) {
    const channelId = conversation[1];
    const type = privateChannels.find((c) => c.channelId === channelId)?.type ?? 'dm';
    return [`${type}:${channelId}`];
  }
  return [];
}

/** You've been there now: it goes first among the recent ones. The 30 latest are kept. */
export function rememberVisit(keys: readonly string[], now: number): void {
  if (keys.length === 0) return;
  const next: Record<string, number> = { ...getRecents() };
  for (const key of keys) next[key] = now;
  recents = Object.fromEntries(
    Object.entries(next)
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_RECENTS),
  );
  try {
    localStorage.setItem(RECENTS_KEY, JSON.stringify(recents));
  } catch {
    // No storage (private mode): it's remembered while the tab lasts.
  }
}

// --- The shortcut ---

/** What matters of a key press (so it can be tested without a browser). */
export interface ShortcutPress {
  readonly key: string;
  readonly code: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly isComposing: boolean;
}

/**
 * Ctrl+K, or ⌘K on macOS, as in Discord. On macOS not Ctrl+K: in a text field it's "delete
 * to the end of the line". The K is the letter where the layout puts it; in one without Latin
 * letters (Russian), the key where the K would be. With Alt (AltGr on Windows is Ctrl+Alt) or
 * Shift, it's something else.
 */
export function isSwitcherShortcut(press: ShortcutPress, mac: boolean): boolean {
  return isCommandShortcut(press, mac, 'k');
}

/**
 * Ctrl plus a letter, or ⌘ plus it on macOS, with nothing else held: the app's shortcuts
 * (Ctrl+K, the quick switcher; Ctrl+I, the inbox). The letter is the one the layout puts on
 * the key; on a layout without Latin letters, the key where that letter is in QWERTY.
 */
export function isCommandShortcut(press: ShortcutPress, mac: boolean, letter: string): boolean {
  if (press.isComposing || press.altKey || press.shiftKey) return false;
  if (mac ? !press.metaKey || press.ctrlKey : !press.ctrlKey || press.metaKey) return false;
  const key = press.key.toLowerCase();
  return key === letter || (press.code === `Key${letter.toUpperCase()}` && !/^[a-z]$/.test(key));
}
