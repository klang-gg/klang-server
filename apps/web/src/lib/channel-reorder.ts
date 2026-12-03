/**
 * Where a dragged channel or category lands, and the order that comes out on drop.
 *
 * All pure, no DOM: the drag component only says which gap the pointer is over and how far
 * it has moved horizontally, and this decides the rest. That way it can be tested without a
 * browser, and the rules live in a single place.
 *
 * The tree has two levels. The first one holds, mixed and in their order, the loose channels
 * and the categories; the second, each category's channels.
 */
import type { ChannelTreeEntry } from './servers.js';

/** A row of the list, already flattened. */
export interface ChannelNode {
  readonly id: string;
  readonly isCategory: boolean;
  readonly level: 0 | 1;
  /** The category it hangs from, or null if it's on the first level. */
  readonly parent: string | null;
}

/** Where what is being dragged will land. */
export interface DropProjection {
  /** Before which of the visible rows, or null if it goes at the very end. */
  readonly beforeId: string | null;
  readonly level: 0 | 1;
  /** The category where it lands, or null if it stays outside all of them. */
  readonly parent: string | null;
  /** Whether in this gap you can choose between inside and outside by moving horizontally. */
  readonly ambiguous: boolean;
}

export interface ReorderItem {
  id: string;
  position: number;
  parentId: string | null;
}

export function flattenChannels(entries: readonly ChannelTreeEntry[]): ChannelNode[] {
  return entries.flatMap((entry): ChannelNode[] =>
    entry.kind === 'channel'
      ? [{ id: entry.channel.id, isCategory: false, level: 0, parent: null }]
      : [
          { id: entry.category.id, isCategory: true, level: 0, parent: null },
          ...entry.channels.map((channel): ChannelNode => ({
            id: channel.id,
            isCategory: false,
            level: 1,
            parent: entry.category.id,
          })),
        ],
  );
}

/** The rows between which you can drop: all except what's being held. */
export function rowsWithout(rows: readonly ChannelNode[], active: ChannelNode): ChannelNode[] {
  return rows.filter((n) => n.id !== active.id && !(active.isCategory && n.parent === active.id));
}

/**
 * What happens if it's dropped in gap `gap` of `rows` (0 is before the first one,
 * `rows.length` after the last one), with the pointer moved `steps` indents to the right
 * (negative, to the left).
 *
 * - A category always goes on the first level, and never in the middle of another one's
 *   channels: if the gap falls there, it jumps to the nearest edge of that block.
 * - A channel in the middle of a category goes inside, and between two first-level things it
 *   goes outside. Only at the bottom edge of a category (or right below its header) can you
 *   choose, and there the horizontal movement decides: to the left, outside; to the right,
 *   inside. Without moving, it stays as it was (inside if it came from a category), except
 *   right below a header, which means putting it in.
 */
export function projectDrop(
  rows: readonly ChannelNode[],
  active: ChannelNode,
  gap: number,
  steps: number,
): DropProjection {
  let h = Math.max(0, Math.min(gap, rows.length));

  if (active.isCategory) {
    if (rows[h]?.level === 1) {
      let up = h;
      while (rows[up]?.level === 1) up--;
      let down = h;
      while (rows[down]?.level === 1) down++;
      h = h - up <= down - h ? up : down;
    }
    return { beforeId: rows[h]?.id ?? null, level: 0, parent: null, ambiguous: false };
  }

  const previous = rows[h - 1];
  const next = rows[h];
  const max = previous !== undefined && (previous.isCategory || previous.level === 1) ? 1 : 0;
  const min = next?.level === 1 ? 1 : 0;
  const preferred = previous?.isCategory === true ? 1 : active.level;
  const shifted = preferred + Math.max(-1, Math.min(1, steps));
  const level = Math.max(min, Math.min(max, shifted)) as 0 | 1;

  let parent: string | null = null;
  if (level === 1) {
    for (let i = h - 1; i >= 0; i--) {
      const row = rows[i];
      if (row?.isCategory) {
        parent = row.id;
        break;
      }
    }
  }

  return { beforeId: next?.id ?? null, level, parent, ambiguous: min !== max };
}

/**
 * The full order after dropping, ready for the API, or null if nothing changes.
 *
 * `flat` is the whole tree, also what's collapsed and not visible: what lands "before" a
 * visible row lands after whatever is hidden before it, and so dropping at the end of a
 * collapsed category leaves it truly at the end.
 */
export function reorderChannels(
  flat: readonly ChannelNode[],
  active: ChannelNode,
  projection: DropProjection,
): ReorderItem[] | null {
  const children = active.isCategory ? flat.filter((n) => n.parent === active.id) : [];
  const rest = rowsWithout(flat, active);
  const index =
    projection.beforeId === null
      ? rest.length
      : rest.findIndex((n) => n.id === projection.beforeId);
  if (index === -1) return null;

  const placed: ChannelNode = { ...active, level: projection.level, parent: projection.parent };
  const next = [...rest.slice(0, index), placed, ...children, ...rest.slice(index)];

  const root: string[] = [];
  const inside = new Map<string, string[]>();
  let open: string | null = null;
  for (const node of next) {
    if (node.isCategory) {
      root.push(node.id);
      inside.set(node.id, []);
      open = node.id;
    } else if (node.level === 1 && open !== null) {
      inside.get(open)?.push(node.id);
    } else {
      root.push(node.id);
      open = null;
    }
  }

  const items: ReorderItem[] = [
    ...root.map((id, position) => ({ id, position, parentId: null })),
    ...[...inside].flatMap(([categoryId, ids]) =>
      ids.map((id, position) => ({ id, position, parentId: categoryId })),
    ),
  ];

  // Same order and same parents as before: dropping it where it was isn't a change.
  const before = flattenedAsItems(flat);
  const same =
    items.length === before.size &&
    items.every((item) => {
      const prior = before.get(item.id);
      return prior?.position === item.position && prior.parentId === item.parentId;
    });
  return same ? null : items;
}

function flattenedAsItems(flat: readonly ChannelNode[]): Map<string, ReorderItem> {
  const positions = new Map<string | null, number>();
  return new Map(
    flat.map((node) => {
      const position = positions.get(node.parent) ?? 0;
      positions.set(node.parent, position + 1);
      return [node.id, { id: node.id, position, parentId: node.parent }];
    }),
  );
}
