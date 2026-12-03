/**
 * Drag to reorder: channels, categories and roles.
 *
 * This module is loaded on demand (`React.lazy`) and only for whoever can reorder
 * something: `@dnd-kit` weighs about 25 KB, and nobody else needs to download it.
 *
 * Keyboard included: with focus on a row's handle, Space picks it up, the arrows
 * move it and Space drops it (Escape cancels). The screen reader announcements are
 * in the app's language.
 */
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type Announcements,
  type ClientRect,
  type CollisionDetection,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
  type DraggableAttributes,
  type DraggableSyntheticListeners,
  type KeyboardCoordinateGetter,
  type UniqueIdentifier,
} from '@dnd-kit/core';
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { GuildRole, ServerChannel } from '@klang/shared';
import { cn } from '@klang/ui';
import { GripVertical } from '@klang/ui/icons';
import type { TFunction } from 'i18next';
import { ArrowLeftRight } from 'lucide-react';
import { useCallback, useMemo, useRef, useState, type ReactNode, type SyntheticEvent } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import {
  flattenChannels,
  rowsWithout,
  projectDrop,
  reorderChannels,
  type ReorderItem,
  type ChannelNode,
  type DropProjection,
} from '../lib/channel-reorder.js';
import { toChannelBlocks, type ChannelTreeEntry } from '../lib/servers.js';

/**
 * A `@dnd-kit` listener, shaped as a React handler.
 *
 * It gives them as `Record<string, Function>`, and here they are handed out separately:
 * the pointer one goes to the whole row and the keyboard one only to the handle.
 */
function listener(
  listeners: DraggableSyntheticListeners,
  name: 'onPointerDown' | 'onKeyDown',
): ((event: SyntheticEvent) => void) | undefined {
  return listeners?.[name] as ((event: SyntheticEvent) => void) | undefined;
}

function announcements(nameOf: (id: string) => string, t: TFunction<'servers'>): Announcements {
  return {
    onDragStart: ({ active }) =>
      t('sort.announcement.pickedUp', { name: nameOf(String(active.id)) }),
    onDragOver: ({ active, over }) =>
      over
        ? t('sort.announcement.over', {
            name: nameOf(String(active.id)),
            destination: nameOf(String(over.id)),
          })
        : t('sort.announcement.overNothing', { name: nameOf(String(active.id)) }),
    onDragEnd: ({ active, over }) =>
      over
        ? t('sort.announcement.droppedOver', {
            name: nameOf(String(active.id)),
            destination: nameOf(String(over.id)),
          })
        : t('sort.announcement.dropped', { name: nameOf(String(active.id)) }),
    onDragCancel: ({ active }) =>
      t('sort.announcement.canceled', { name: nameOf(String(active.id)) }),
  };
}

/**
 * The handle: where it is picked up with the keyboard.
 *
 * With the mouse the whole row is picked up. With the keyboard, through here: the row
 * already contains a link and buttons, and turning it into a button would put controls
 * inside a control, which a screen reader can't navigate. It only shows on hover or
 * when tabbing to it.
 */
function Handle({
  label,
  activator,
  attributes,
  listeners,
}: {
  readonly label: string;
  readonly activator: (element: HTMLElement | null) => void;
  readonly attributes: DraggableAttributes;
  readonly listeners: DraggableSyntheticListeners;
}) {
  return (
    <button
      ref={activator}
      type="button"
      aria-label={label}
      {...attributes}
      onKeyDown={listener(listeners, 'onKeyDown')}
      className="absolute -left-2 top-1/2 z-10 flex h-6 w-4 -translate-y-1/2 cursor-grab items-center justify-center rounded-[4px] text-muted opacity-0 outline-none transition-opacity duration-150 group-hover/reorder:opacity-100 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-accent-hover"
    >
      <GripVertical aria-hidden="true" className="size-3.5" />
    </button>
  );
}

function useSortSensors() {
  return useSensors(
    // Six pixels before dragging starts: a click is still a click.
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
}

/** An item of a flat list that can be dragged (the roles). */
function SortableItem({
  id,
  name,
  disabled = false,
  children,
}: {
  readonly id: string;
  /** What is read on the handle: "Move Moderation". */
  readonly name: string;
  readonly disabled?: boolean;
  readonly children: ReactNode;
}) {
  const { t } = useTranslation('servers');
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled });

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn('group/reorder relative rounded-ui', isDragging && 'opacity-30')}
      onPointerDown={listener(listeners, 'onPointerDown')}
    >
      {disabled ? null : (
        <Handle
          label={t('sort.move', { name })}
          activator={setActivatorNodeRef}
          attributes={attributes}
          listeners={listeners}
        />
      )}
      {children}
    </li>
  );
}

// --- Channel tree ---

/** How far the hand has to move horizontally to go from outside to inside. */
const INDENT = 16;
/** The slot after the last row: needed to be able to drop at the end. */
const END = 'end';

/**
 * The line that marks where it will land.
 *
 * Inside a category it is indented (and the category lights up); outside, from edge to
 * edge. That is the difference that has to be seen at a glance.
 */
function DropLine({ inside, className }: { readonly inside: boolean; readonly className: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'pointer-events-none absolute right-1 z-20 h-0.5 -translate-y-1/2 rounded-full bg-accent',
        inside ? 'left-5' : 'left-0',
        className,
      )}
    >
      <span className="absolute -left-1.5 top-1/2 size-2 -translate-y-1/2 rounded-full border-2 border-accent bg-surface-ground" />
    </span>
  );
}

/** A channel row that is dragged and dropped onto. */
function DraggableRow({
  id,
  name,
  dimmed,
  lineAbove,
  children,
}: {
  readonly id: string;
  readonly name: string;
  readonly dimmed: boolean;
  /** Whether the drop line goes right above this row, and whether it goes inside or outside. */
  readonly lineAbove: { readonly inside: boolean } | null;
  readonly children: ReactNode;
}) {
  const { t } = useTranslation('servers');
  const { attributes, listeners, setNodeRef, setActivatorNodeRef } = useDraggable({ id });
  const { setNodeRef: setDroppable } = useDroppable({ id });
  const ref = useCallback(
    (element: HTMLElement | null) => {
      setNodeRef(element);
      setDroppable(element);
    },
    [setNodeRef, setDroppable],
  );

  return (
    <li
      ref={ref}
      className={cn(
        'group/reorder relative rounded-ui transition-opacity duration-150',
        dimmed && 'opacity-30',
      )}
      onPointerDown={listener(listeners, 'onPointerDown')}
    >
      <Handle
        label={t('sort.move', { name })}
        activator={setActivatorNodeRef}
        attributes={attributes}
        listeners={listeners}
      />
      {lineAbove ? <DropLine inside={lineAbove.inside} className="-top-px" /> : null}
      {children}
    </li>
  );
}

/**
 * A category: picked up by its header, and with its channels inside.
 *
 * What is dragged and what measures where it is dropped is only the header: measuring
 * the whole section would make the hand "be" half a category away from where it is seen.
 */
function DraggableCategory({
  id,
  name,
  header,
  dimmed,
  highlighted,
  lineAbove,
  lineAtEnd,
  children,
}: {
  readonly id: string;
  readonly name: string;
  readonly header: ReactNode;
  readonly dimmed: boolean;
  /** What is being dragged will land inside this category. */
  readonly highlighted: boolean;
  readonly lineAbove: boolean;
  readonly lineAtEnd: boolean;
  readonly children: ReactNode;
}) {
  const { t } = useTranslation('servers');
  const { attributes, listeners, setNodeRef, setActivatorNodeRef } = useDraggable({ id });
  const { setNodeRef: setDroppable } = useDroppable({ id });
  const ref = useCallback(
    (element: HTMLElement | null) => {
      setNodeRef(element);
      setDroppable(element);
    },
    [setNodeRef, setDroppable],
  );

  return (
    <section
      className={cn('relative pt-4 transition-opacity duration-150', dimmed && 'opacity-30')}
    >
      {/* Above the category, in the gap that separates it from what comes before: outside. */}
      {lineAbove ? <DropLine inside={false} className="top-2" /> : null}
      <div
        className={cn(
          'relative rounded-card transition-[background-color,box-shadow] duration-150 ease-out',
          highlighted &&
            'bg-accent-soft/70 shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--accent)_45%,transparent)]',
        )}
      >
        <div
          ref={ref}
          className="group/reorder relative"
          onPointerDown={listener(listeners, 'onPointerDown')}
        >
          <Handle
            label={t('sort.moveCategory', { name })}
            activator={setActivatorNodeRef}
            attributes={attributes}
            listeners={listeners}
          />
          {header}
        </div>
        {children}
        {lineAtEnd ? (
          <div className="relative h-0">
            <DropLine inside className="top-0" />
          </div>
        ) : null}
      </div>
    </section>
  );
}

function End() {
  const { setNodeRef } = useDroppable({ id: END });
  return <div ref={setNodeRef} className="h-px" />;
}

interface Drag {
  readonly active: ChannelNode;
  /** The rows between which it can be dropped, fixed when picked up. */
  readonly rows: readonly ChannelNode[];
  readonly projection: DropProjection;
}

/** Where the line is drawn: above a row, or at the end of a category or of everything. */
type Place =
  { readonly above: string; readonly inside: boolean } | { readonly endOf: string | null };

function placeOf({ rows, projection }: Drag): Place {
  if (projection.level === 1 && projection.parent !== null) {
    const next = rows.find((row) => row.id === projection.beforeId);
    return next?.parent === projection.parent
      ? { above: next.id, inside: true }
      : { endOf: projection.parent };
  }
  return projection.beforeId === null
    ? { endOf: null }
    : { above: projection.beforeId, inside: false };
}

/** The vertical centre of slot `slot`: where the hand has to be taken with the keyboard. */
function slotHeight(
  rows: readonly ChannelNode[],
  rects: ReadonlyMap<UniqueIdentifier, ClientRect>,
  slot: number,
): number | null {
  const previous = rows[slot - 1];
  const next = rows[slot];
  const top = previous === undefined ? undefined : rects.get(previous.id);
  const bottom = next === undefined ? undefined : rects.get(next.id);
  if (top && bottom) return (top.bottom + bottom.top) / 2;
  if (bottom) return bottom.top - 2;
  if (top) return top.bottom + 2;
  return null;
}

/**
 * The channel tree, sortable.
 *
 * While dragging nothing moves: a line marks where it will land. Inside a category, the
 * line is indented and the category lights up; outside, it goes from edge to edge. On
 * the edge of a category (below its last channel, or right under its header) it is
 * chosen with a sideways move: to the right, inside; to the left, outside. What is in
 * the hand says at all times where it is going.
 *
 * The rules of where each thing lands are in `lib/channel-reorder.ts`, without DOM.
 */
export function SortableChannelTree({
  entries,
  isCollapsed,
  renderRow,
  renderHeader,
  onReorder,
}: {
  readonly entries: readonly ChannelTreeEntry[];
  readonly isCollapsed: (categoryId: string) => boolean;
  /** A channel's row, or null if it is collapsed and must not be shown. */
  readonly renderRow: (channel: ServerChannel, collapsed: boolean) => ReactNode | null;
  readonly renderHeader: (category: ServerChannel) => ReactNode;
  readonly onReorder: (items: ReorderItem[]) => void;
}) {
  const { t } = useTranslation('servers');
  const flat = useMemo(() => flattenChannels(entries), [entries]);
  const byId = new Map<string, ServerChannel>();
  const contents = new Map<string, ReactNode>();
  for (const entry of entries) {
    if (entry.kind === 'channel') {
      byId.set(entry.channel.id, entry.channel);
      contents.set(entry.channel.id, renderRow(entry.channel, false));
      continue;
    }
    byId.set(entry.category.id, entry.category);
    const closed = isCollapsed(entry.category.id);
    for (const channel of entry.channels) {
      byId.set(channel.id, channel);
      contents.set(channel.id, renderRow(channel, closed));
    }
  }
  const visible = flat.filter((n) => n.isCategory || contents.get(n.id) != null);

  const [drag, setDrag] = useState<Drag | null>(null);
  // The same, for @dnd-kit's handlers: they are called outside the render.
  const dragRef = useRef<Drag | null>(null);
  const slotRef = useRef(0);
  const stepsRef = useRef(0);

  const commit = (next: Drag | null): void => {
    dragRef.current = next;
    setDrag(next);
  };

  const nameOf = (id: string): string => {
    const channel = byId.get(id);
    if (!channel) return t('sort.name.end');
    return channel.type === 'category'
      ? t('sort.name.category', { name: channel.name })
      : t('sort.name.channel', { name: channel.name });
  };
  /** The bare name, without the "category" wording around it: the one on the chip in the hand. */
  const bareName = (id: string): string => byId.get(id)?.name ?? '';

  /**
   * Which slot the hand is over: how many rows it has above its centre. The row below
   * (or the end) is returned as "what is below".
   */
  const detection = useCallback<CollisionDetection>(({ collisionRect, droppableRects }) => {
    const rows = dragRef.current?.rows ?? [];
    const y = collisionRect.top + collisionRect.height / 2;
    let slot = 0;
    for (const row of rows) {
      const rect = droppableRects.get(row.id);
      if (rect && rect.top + rect.height / 2 < y) slot++;
    }
    return [{ id: rows[slot]?.id ?? END }];
  }, []);

  /**
   * With the keyboard: up and down jump from slot to slot (a category skips another's
   * channels in one go); left and right decide outside or inside.
   */
  const coordinates = useCallback<KeyboardCoordinateGetter>(
    (event, { context, currentCoordinates }) => {
      const current = dragRef.current;
      const { collisionRect, droppableRects } = context;
      if (!current || !collisionRect) return undefined;

      if (event.code === 'ArrowLeft' || event.code === 'ArrowRight') {
        const target = event.code === 'ArrowLeft' ? -1 : 1;
        const { projection } = current;
        const alreadyThere = target === -1 ? projection.level === 0 : projection.level === 1;
        if (!projection.ambiguous || alreadyThere) return undefined;
        return {
          ...currentCoordinates,
          x: currentCoordinates.x + (target - stepsRef.current) * INDENT,
        };
      }

      if (event.code !== 'ArrowUp' && event.code !== 'ArrowDown') return undefined;
      const { rows, projection, active } = current;
      const step = event.code === 'ArrowDown' ? 1 : -1;
      let slot =
        (projection.beforeId === null
          ? rows.length
          : rows.findIndex((row) => row.id === projection.beforeId)) + step;
      if (active.isCategory) {
        while (rows[slot]?.level === 1) slot += step;
      }
      if (slot < 0 || slot > rows.length) return undefined;

      const height = slotHeight(rows, droppableRects, slot);
      if (height === null) return undefined;
      const centre = collisionRect.top + collisionRect.height / 2;
      return { x: currentCoordinates.x, y: currentCoordinates.y + height - centre };
    },
    [],
  );

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: coordinates }),
  );

  const onPickUp = ({ active }: DragStartEvent): void => {
    const picked = flat.find((n) => n.id === String(active.id));
    if (!picked) return;
    const rows = rowsWithout(visible, picked);
    // Where it is now: as many rows above as it has in front.
    const slot = visible.findIndex((n) => n.id === picked.id);
    slotRef.current = slot;
    stepsRef.current = 0;
    commit({ active: picked, rows, projection: projectDrop(rows, picked, slot, 0) });
  };

  const onMove = ({ over, delta }: DragMoveEvent): void => {
    const current = dragRef.current;
    if (!current) return;
    const { rows, active } = current;

    if (over) {
      slotRef.current =
        over.id === END
          ? rows.length
          : Math.max(
              0,
              rows.findIndex((f) => f.id === over.id),
            );
    }
    stepsRef.current = Math.max(-1, Math.min(1, Math.round(delta.x / INDENT)));

    const next = projectDrop(rows, active, slotRef.current, stepsRef.current);
    const old = current.projection;
    if (next.beforeId !== old.beforeId || next.level !== old.level || next.parent !== old.parent) {
      commit({ ...current, projection: next });
    }
  };

  const onDrop = (_event: DragEndEvent): void => {
    const current = dragRef.current;
    commit(null);
    if (!current) return;
    const items = reorderChannels(flat, current.active, current.projection);
    if (items) onReorder(items);
  };

  const place = drag ? placeOf(drag) : null;
  const above = (id: string) => (place && 'above' in place && place.above === id ? place : null);
  const atEndOf = (id: string | null) => place !== null && 'endOf' in place && place.endOf === id;
  const highlighted = drag?.projection.level === 1 ? drag.projection.parent : null;

  const row = (channel: ServerChannel) => {
    const content = contents.get(channel.id);
    if (content == null) return null;
    const line = above(channel.id);
    return (
      <DraggableRow
        key={channel.id}
        id={channel.id}
        name={t('sort.name.channel', { name: channel.name })}
        dimmed={drag?.active.id === channel.id}
        lineAbove={line ? { inside: line.inside } : null}
      >
        {content}
      </DraggableRow>
    );
  };

  const inHand = drag ? byId.get(drag.active.id) : undefined;

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={detection}
      onDragStart={onPickUp}
      onDragMove={onMove}
      onDragOver={onMove}
      onDragEnd={onDrop}
      onDragCancel={() => {
        commit(null);
      }}
      accessibility={{
        announcements: {
          onDragStart: ({ active }) =>
            t('sort.announcement.pickedUp', { name: nameOf(String(active.id)) }),
          // Where it will land is said by the region below, which knows about inside and outside.
          onDragOver: () => undefined,
          onDragEnd: ({ active }) =>
            t('sort.announcement.dropped', { name: nameOf(String(active.id)) }),
          onDragCancel: ({ active }) =>
            t('sort.announcement.canceled', { name: nameOf(String(active.id)) }),
        },
        screenReaderInstructions: { draggable: t('sort.instructions.tree') },
      }}
    >
      <div className="relative pt-1">
        {toChannelBlocks(entries).map((block) =>
          block.kind === 'loose' ? (
            <ul
              key={`loose:${block.channels[0]?.id ?? ''}`}
              className={cn('flex flex-col gap-0.5', block.afterCategory && 'pt-4')}
            >
              {block.channels.map(row)}
            </ul>
          ) : (
            <DraggableCategory
              key={block.category.id}
              id={block.category.id}
              name={block.category.name}
              header={renderHeader(block.category)}
              dimmed={drag?.active.id === block.category.id}
              highlighted={highlighted === block.category.id}
              lineAbove={above(block.category.id) !== null}
              lineAtEnd={atEndOf(block.category.id)}
            >
              <ul className="flex flex-col gap-0.5">{block.channels.map(row)}</ul>
            </DraggableCategory>
          ),
        )}
        {atEndOf(null) ? (
          <div className="relative h-4">
            <DropLine inside={false} className="top-2" />
          </div>
        ) : null}
        <End />
      </div>

      {/* Fixed and not absolute, like dnd-kit's. `sr-only` makes it `absolute`, and the
          scrolling list is not its containing block: the announcement came out of its scroll,
          at the end of a long channel list, and stretched the whole page (with zoom, you
          could scroll down past the app). */}
      <p aria-live="assertive" className="sr-only" style={{ position: 'fixed' }}>
        {drag
          ? describe(
              drag,
              place,
              nameOf,
              flat.some((n) => n.isCategory),
              t,
            )
          : ''}
      </p>

      {/* What is in the hand: floats with a shadow and says where it is going. No animation
          on drop: the channel is already in its new place, and flying to the old one would
          mislead. */}
      <DragOverlay dropAnimation={null}>
        {inHand && drag ? <ChipInHand channel={inHand} drag={drag} nameOf={bareName} /> : null}
      </DragOverlay>
    </DndContext>
  );
}

function ChipInHand({
  channel,
  drag,
  nameOf,
}: {
  readonly channel: ServerChannel;
  readonly drag: Drag;
  /** The name of a channel or category, as is. */
  readonly nameOf: (id: string) => string;
}) {
  const { t } = useTranslation('servers');
  const { projection, active } = drag;
  const inside = projection.level === 1 && projection.parent !== null;
  const category = inside && projection.parent ? nameOf(projection.parent) : null;

  return (
    // Moved to the right: underneath stays the start of the drop line, which is what
    // says whether it lands inside (indented) or outside (from the edge).
    <div className="ml-7 flex h-full min-h-8 w-[calc(100%-1.75rem)] items-center gap-2 rounded-ui bg-surface-overlay px-2 shadow-overlay">
      <GripVertical aria-hidden="true" className="size-4 shrink-0 text-muted" />
      <span className="min-w-0 flex-1 truncate text-base font-medium">
        {channel.type === 'category' ? channel.name : `#${channel.name}`}
      </span>
      {active.isCategory ? null : (
        <span
          className={cn(
            'flex max-w-[60%] shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium',
            inside ? 'bg-accent-soft text-accent-text' : 'bg-surface-hover text-secondary',
          )}
        >
          <span className="truncate">
            {category === null ? t('sort.chip.noCategory') : t('sort.chip.in', { category })}
          </span>
          {projection.ambiguous ? (
            <ArrowLeftRight aria-hidden="true" className="size-3 shrink-0 opacity-70" />
          ) : null}
        </span>
      )}
    </div>
  );
}

/** What someone using a screen reader hears while moving. */
function describe(
  { active, projection }: Drag,
  place: Place | null,
  nameOf: (id: string) => string,
  hasCategories: boolean,
  t: TFunction<'servers'>,
): string {
  const name = nameOf(active.id);
  /** One more hint, as a separate sentence. */
  const withHint = (sentence: string, hint: string | null): string =>
    hint === null ? sentence : `${sentence} ${hint}`;

  const goTo = (): string =>
    projection.beforeId === null
      ? t('sort.target.atEnd', { name })
      : t('sort.target.before', { name, destination: nameOf(projection.beforeId) });

  if (active.isCategory) return goTo();

  if (projection.level === 1 && projection.parent !== null) {
    const category = nameOf(projection.parent);
    const sentence =
      place && 'above' in place
        ? t('sort.target.insideBefore', {
            name,
            category,
            destination: nameOf(place.above),
          })
        : t('sort.target.insideAtEnd', { name, category });
    return withHint(sentence, projection.ambiguous ? t('sort.target.hintLeaveOutside') : null);
  }

  if (!hasCategories) return goTo();
  const sentence =
    projection.beforeId === null
      ? t('sort.target.outsideAtEnd', { name })
      : t('sort.target.outsideBefore', { name, destination: nameOf(projection.beforeId) });
  return withHint(sentence, projection.ambiguous ? t('sort.target.hintPutInside') : null);
}

/**
 * The positions shared out among the roles being moved, from highest to lowest and with no
 * repeats: if two were tied (a server from before new roles were born at the bottom), sharing
 * out the same ones changed nothing and the role went back to its place. A tie is resolved by
 * going down one; if there is no room left above @everyone, they are numbered again from 1.
 */
export function distinctPositions(roles: readonly GuildRole[]): number[] {
  const positions = roles.map((role) => role.position).sort((a, b) => b - a);
  for (let i = 1; i < positions.length; i++) {
    const previous = positions[i - 1] ?? 1;
    if ((positions[i] ?? 0) >= previous) positions[i] = previous - 1;
  }
  if ((positions.at(-1) ?? 1) < 1) return positions.map((_, i) => positions.length - i);
  return positions;
}

/**
 * The list of roles, sortable from top (most power) to bottom.
 *
 * Only the ones that can be edited are dragged, which are always the bottom ones (those below
 * yours, or all of them if the server is yours). Those at your height or above go on top,
 * still and **outside the drag area**: nothing can be dropped on them, so what is dropped
 * stays where it is dropped. Before they were places to drop on and the list undid it
 * silently: the role "went back" (reported in October 2026).
 *
 * On drop, the editable ones share out **the same positions** they already held, in the new
 * order: that way one never slips above someone who hasn't moved.
 */
export function SortableRoles({
  roles,
  editable,
  renderRole,
  onReorder,
}: {
  /** Without @everyone, from highest to lowest. */
  readonly roles: readonly GuildRole[];
  readonly editable: (role: GuildRole) => boolean;
  readonly renderRole: (role: GuildRole) => ReactNode;
  readonly onReorder: (items: { id: string; position: number }[]) => void;
}) {
  const { t } = useTranslation('servers');
  const sensors = useSortSensors();
  const [activeId, setActiveId] = useState<string | null>(null);
  const byId = new Map(roles.map((role) => [role.id, role]));

  const untouchable = roles.filter((role) => !editable(role));
  const touchable = roles.filter((role) => editable(role));

  const onDragEnd = ({ active, over }: DragEndEvent): void => {
    setActiveId(null);
    if (!over || active.id === over.id) return;

    const ids = touchable.map((role) => role.id);
    const from = ids.indexOf(String(active.id));
    const to = ids.indexOf(String(over.id));
    if (from < 0 || to < 0) return;
    const reordered = arrayMove(ids, from, to);
    const positions = distinctPositions(touchable);

    onReorder(
      reordered
        .map((id, index) => ({ id, position: positions[index] ?? 1 }))
        .filter((item) => byId.get(item.id)?.position !== item.position),
    );
  };

  const nameOf = (id: string): string => byId.get(id)?.name ?? t('sort.name.role');
  const inHand = activeId === null ? undefined : byId.get(activeId);

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragStart={({ active }) => {
        setActiveId(String(active.id));
      }}
      onDragEnd={onDragEnd}
      onDragCancel={() => {
        setActiveId(null);
      }}
      accessibility={{
        announcements: announcements(nameOf, t),
        screenReaderInstructions: { draggable: t('sort.instructions.list') },
      }}
    >
      <SortableContext
        items={touchable.map((role) => role.id)}
        strategy={verticalListSortingStrategy}
      >
        <ul className="flex flex-col gap-0.5">
          {untouchable.map((role) => (
            <li key={role.id} className="relative rounded-ui">
              {renderRole(role)}
            </li>
          ))}
          {touchable.map((role) => (
            <SortableItem key={role.id} id={role.id} name={role.name}>
              {renderRole(role)}
            </SortableItem>
          ))}
        </ul>
      </SortableContext>
      {/* In a portal: the list lives in the server settings, a dialog centred with
          `translate`, and an ancestor with `transform` makes the `fixed` of the role in the
          hand be measured from the dialog and not from the window: it came out shifted,
          outside the modal. */}
      {createPortal(
        <DragOverlay dropAnimation={{ duration: 180, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' }}>
          {inHand ? (
            <div
              data-role-in-hand
              className="flex h-9 items-center gap-2 rounded-ui bg-surface-overlay px-3 text-base font-medium shadow-overlay"
            >
              <GripVertical aria-hidden="true" className="size-4 text-muted" />
              {inHand.name}
            </div>
          ) : null}
        </DragOverlay>,
        document.body,
      )}
    </DndContext>
  );
}
