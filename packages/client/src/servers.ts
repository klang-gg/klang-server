/**
 * A server's view as the lists paint it, without DOM or store (shared by the web and the phone):
 * the already-resolved permissions, the channel tree in its order, where you land, and the
 * colour of someone's name.
 *
 * Which channels show is the server's decision: each person's view (`GUILD_CREATE`, docs/04)
 * only carries the channels they see (`VIEW_CHANNEL`) and the categories that group one of them.
 * The client paints that view as it comes; it doesn't filter it again.
 */
import { has, type GuildRole, type Server, type ServerChannel } from '@klang/shared';

// --- Permissions ---

/** Whether some already-resolved permissions (as they come from the server) include a given one. */
export function can(permissions: string | undefined, permission: bigint): boolean {
  return permissions !== undefined && has(BigInt(permissions), permission);
}

// --- Channels ---

/** What goes in the first level of the list: a loose channel, or a category with its own. */
export type ChannelTreeEntry =
  | { readonly kind: 'channel'; readonly channel: ServerChannel }
  | {
      readonly kind: 'category';
      readonly category: ServerChannel;
      readonly channels: readonly ServerChannel[];
    };

/**
 * At equal position, the loose channel goes before the category. Until the first reorder,
 * loose channels and categories were each numbered from 0 on their own, and this way the
 * servers from back then still look the same as they did.
 */
const byPosition = (a: ServerChannel, b: ServerChannel): number =>
  a.position - b.position ||
  Number(a.type === 'category') - Number(b.type === 'category') ||
  (BigInt(a.id) < BigInt(b.id) ? -1 : 1);

/**
 * The channels as they are painted.
 *
 * `position` is the order within the parent (docs/02), and at the first level the parent is
 * the server: loose channels and categories share the order, so a loose channel can go at
 * the very top or below the last category. A channel that hangs from a category that isn't
 * visible goes loose.
 */
export function channelTree(server: Pick<Server, 'channels'>): ChannelTreeEntry[] {
  const categories = new Set(server.channels.filter((c) => c.type === 'category').map((c) => c.id));
  const sorted = [...server.channels].sort(byPosition);
  const isLoose = (c: ServerChannel) => c.parentId === null || !categories.has(c.parentId);

  return sorted
    .filter((c) => c.type === 'category' || isLoose(c))
    .map((c) =>
      c.type === 'category'
        ? {
            kind: 'category',
            category: c,
            channels: sorted.filter(
              (child) => child.type !== 'category' && child.parentId === c.id,
            ),
          }
        : { kind: 'channel', channel: c },
    );
}

export type ChannelBlock =
  | {
      readonly kind: 'loose';
      readonly channels: readonly ServerChannel[];
      /** Whether it goes below a category: it gets space above, so it doesn't look like its own. */
      readonly afterCategory: boolean;
    }
  | Extract<ChannelTreeEntry, { kind: 'category' }>;

/** The entries with consecutive loose channels together in a block: that's how they're painted. */
export function toChannelBlocks(entries: readonly ChannelTreeEntry[]): ChannelBlock[] {
  const blocks: ChannelBlock[] = [];
  for (const entry of entries) {
    if (entry.kind === 'category') {
      blocks.push(entry);
      continue;
    }
    const last = blocks.at(-1);
    if (last?.kind === 'loose') {
      blocks[blocks.length - 1] = { ...last, channels: [...last.channels, entry.channel] };
    } else {
      blocks.push({
        kind: 'loose',
        channels: [entry.channel],
        afterCategory: last !== undefined,
      });
    }
  }
  return blocks;
}

/** The channels (without categories) in the order they're seen. */
export function orderedChannels(server: Pick<Server, 'channels'>): ServerChannel[] {
  return channelTree(server).flatMap((e) => (e.kind === 'channel' ? [e.channel] : e.channels));
}

/** The first text channel that can be read: where you land in a server. */
export function entryChannel(
  server: Pick<Server, 'channels' | 'systemChannelId'>,
): ServerChannel | null {
  const system = server.channels.find((c) => c.id === server.systemChannelId);
  if (system?.type === 'text') return system;
  return orderedChannels(server).find((c) => c.type === 'text') ?? null;
}

// --- Roles ---

/** Someone's highest role with its own color: the one that tints their name. */
export function roleColor(roles: readonly GuildRole[], roleIds: readonly string[]): number | null {
  const theirs = roles.filter((role) => roleIds.includes(role.id) && role.color !== 0);
  if (theirs.length === 0) return null;
  return theirs.reduce((highest, role) => (role.position > highest.position ? role : highest))
    .color;
}

export function hex(color: number): string {
  return `#${color.toString(16).padStart(6, '0')}`;
}
