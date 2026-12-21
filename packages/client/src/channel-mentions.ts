/**
 * Channel mentions (`<#id>`, docs/00): a link to a channel inside a message. The pure part the
 * web and the phone share.
 *
 * The name is set by whoever paints it with the servers they have in the gateway, which only
 * bring the channels they can see (docs/02, per-person view): of a channel they don't see
 * they don't even know the name, so a mention leaks nothing.
 */
import { tokenizeChannelMentions, type Server, type ServerChannel } from '@klang/shared';

import { useGatewayStore } from './gateway-store.js';
import type { MentionCandidateBase } from './suggestions.js';

export interface MentionedChannel {
  readonly server: Server;
  readonly channel: ServerChannel;
}

/** The channel of a mention, if it's from one of your servers and you can see it. */
export function channelById(servers: readonly Server[], id: string): MentionedChannel | null {
  for (const server of servers) {
    const channel = server.channels.find((c) => c.id === id && c.type !== 'category');
    if (channel) return { server, channel };
  }
  return null;
}

/**
 * The text with the `<#id>` as `#name`, for where it goes in a line without formatting (a
 * reply's quote, pins, search and system notifications).
 */
export function withReadableChannels(text: string, unknown: string): string {
  if (!text.includes('<#')) return text;
  const { servers } = useGatewayStore.getState();
  return tokenizeChannelMentions(text)
    .map((piece) =>
      piece.type === 'text'
        ? piece.text
        : `#${channelById(servers, piece.id)?.channel.name ?? unknown}`,
    )
    .join('');
}

const normalize = (text: string): string =>
  text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/**
 * The name without what comes in front of it that's neither a letter nor a number: "🙋help"
 * is "help". Many servers put an emoji in front of each channel, and nobody types it when
 * searching for it.
 */
const withoutDecoration = (name: string): string => name.replace(/^[^\p{L}\p{N}]+/u, '');

/**
 * How many channels it suggests at most. With just the `#` they all show in the sidebar's
 * order (the list scrolls), and a normal server doesn't go beyond a few dozen: with 8 it
 * looked like the ones below couldn't be mentioned.
 */
export const MAX_SUGGESTED_CHANNELS = 50;

/**
 * What the composer suggests after a `#`: the server's channels (text and voice) whose name
 * contains what's typed, first those that start with it (not counting the emoji in front),
 * in the order given (each app passes them in its sidebar's order).
 */
export function channelsToMention(
  ordered: readonly ServerChannel[],
  query: string,
): ServerChannel[] {
  const searched = normalize(query);
  const channels = ordered.filter((c) => normalize(c.name).includes(searched));
  const startsWith = (c: ServerChannel): boolean =>
    normalize(withoutDecoration(c.name)).startsWith(searched) ||
    normalize(c.name).startsWith(searched);
  const starting = channels.filter(startsWith);
  const rest = channels.filter((c) => !startsWith(c));
  return [...starting, ...rest].slice(0, MAX_SUGGESTED_CHANNELS);
}

/** A `#name` typed by hand: after the start, a space or a parenthesis. */
const TYPED_CHANNEL = /(^|[\s(])#([\p{L}\p{N}_-]{1,100})(?=$|[\s.,;:!?)])/gu;

/** What goes between backticks (code) isn't touched. */
const CODE = /(```[\s\S]*?```|`[^`\n]*`)/;

/**
 * The `#name`s typed without picking them from the list: if the server has a channel called
 * exactly that, or that with an emoji in front ("#help" for "🙋help") and there aren't two,
 * they become `<#id>`; if not, they stay as text. What's inside code, as is.
 */
export function convertTypedChannels(
  text: string,
  search: ((query: string) => readonly MentionCandidateBase[]) | undefined,
): string {
  if (!search || !text.includes('#')) return text;
  return text
    .split(CODE)
    .map((piece, index) =>
      // With a group in the pattern, `split` leaves the code pieces at the odd positions.
      index % 2 === 1
        ? piece
        : piece.replace(TYPED_CHANNEL, (whole, before: string, name: string) => {
            const searched = name.toLowerCase();
            const channels = search(name).filter((candidate) => candidate.kind === 'channel');
            const exact = channels.find((c) => c.name.toLowerCase() === searched);
            const decorated = channels.filter(
              (c) => withoutDecoration(c.name).toLowerCase() === searched,
            );
            const chosen = exact ?? (decorated.length === 1 ? decorated[0] : undefined);
            return chosen ? `${before}<#${chosen.id}>` : whole;
          }),
    )
    .join('');
}
