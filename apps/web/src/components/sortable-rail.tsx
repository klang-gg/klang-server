/**
 * The server rail, sortable: drag with the mouse or move with the keyboard.
 *
 * In its own chunk (`React.lazy`), like the channel tree: `@dnd-kit` has no reason to be in
 * what's downloaded to paint the app for the first time. Until it arrives, the rail paints
 * the same, still (`server-rail.tsx`).
 *
 * As in the channel tree (docs/08), nothing moves while dragging: an accent line in the gap
 * says where it'll land, the server being dragged dims in its place and its icon goes in the
 * hand. On drop it stays where it was dropped, without waiting for the network. No folders.
 *
 * Keyboard: with focus on a server, Space picks it up, the arrows move it from gap to gap
 * and Space (or Enter) drops it; Escape cancels. Enter without having picked it up still
 * goes into the server. No handle needed here: the icon is a link and nothing else.
 */
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type ClientRect,
  type CollisionDetection,
  type KeyboardCoordinateGetter,
  type UniqueIdentifier,
} from '@dnd-kit/core';
import { moveToGap } from '@klang/client/sidebar-order';
import type { Server } from '@klang/shared';
import { cn } from '@klang/ui';
import {
  useCallback,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

/** What a server's icon needs to be picked up. */
export interface IconDragHandle {
  /** Goes on the link: it's where the keyboard picks it up. */
  readonly activator: (element: HTMLElement | null) => void;
  readonly onKeyDown: ((event: KeyboardEvent) => void) | undefined;
  readonly describedBy: string | undefined;
  /** Something is in the hand: the others' tooltips don't show on hover. */
  readonly dragging: boolean;
}

/** The spot after the last one: needed to be able to drop at the end. */
const END = 'rail-end';

/**
 * The line marking where it'll land, the same as in the channel tree: accent, with its dot
 * at the start. It sits in the middle of the 8 px gap between two icons and sticks out a bit
 * on the sides, so it shows even if the icon in the hand passes over it.
 */
function DropLine({ where }: { readonly where: 'above' | 'below' }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'pointer-events-none absolute left-1/2 z-10 h-0.5 w-14 -translate-x-1/2 rounded-full bg-accent',
        where === 'above' ? '-top-[5px]' : '-bottom-[5px]',
      )}
    >
      <span className="absolute -left-1.5 top-1/2 size-2 -translate-y-1/2 rounded-full border-2 border-accent bg-surface-ground" />
    </span>
  );
}

interface Drag {
  readonly activeId: string;
  /** The others, top to bottom: the gaps are the ones between them. */
  readonly rows: readonly string[];
  /** How many of `rows` are above where it'll land. */
  readonly slot: number;
}

/** The vertical center of the gap: where the hand has to be taken with the keyboard. */
function slotCenter(
  rows: readonly string[],
  rects: ReadonlyMap<UniqueIdentifier, ClientRect>,
  slot: number,
): number | null {
  const previous = rows[slot - 1];
  const next = rows[slot];
  const above = previous === undefined ? undefined : rects.get(previous);
  const below = next === undefined ? undefined : rects.get(next);
  if (above && below) return (above.bottom + below.top) / 2;
  if (below) return below.top - 2;
  if (above) return above.bottom + 2;
  return null;
}

function listener(
  listeners: Record<string, unknown> | undefined,
  name: 'onPointerDown' | 'onKeyDown',
): ((event: SyntheticEvent) => void) | undefined {
  return listeners?.[name] as ((event: SyntheticEvent) => void) | undefined;
}

function DraggableIcon({
  id,
  dimmed,
  line,
  dragging,
  children,
}: {
  readonly id: string;
  readonly dimmed: boolean;
  readonly line: 'above' | 'below' | null;
  readonly dragging: boolean;
  readonly children: (handle: IconDragHandle) => ReactNode;
}) {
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
    <div
      ref={ref}
      className={cn('relative transition-opacity duration-150', dimmed && 'opacity-30')}
      onPointerDown={listener(listeners, 'onPointerDown')}
    >
      {line === 'above' ? <DropLine where="above" /> : null}
      {children({
        activator: setActivatorNodeRef,
        onKeyDown: listener(listeners, 'onKeyDown'),
        // Only the instructions: the rest of @dnd-kit's attributes (a `role="button"`)
        // would take away from the icon what it is, a link.
        describedBy: attributes['aria-describedby'],
        dragging,
      })}
      {line === 'below' ? <DropLine where="below" /> : null}
    </div>
  );
}

function End() {
  const { setNodeRef } = useDroppable({ id: END });
  // No height and no gap of its own (the `-mt-2` eats the rail's): it only marks the end.
  return <div ref={setNodeRef} aria-hidden="true" className="-mt-2 h-0 w-full shrink-0" />;
}

export function SortableServers({
  servers,
  renderServer,
  renderDragPreview,
  onReorder,
}: {
  readonly servers: readonly Server[];
  readonly renderServer: (server: Server, handle: IconDragHandle) => ReactNode;
  /** The icon that goes in the hand. */
  readonly renderDragPreview: (server: Server) => ReactNode;
  readonly onReorder: (guildIds: string[]) => void;
}) {
  const { t } = useTranslation('servers');
  const ids = servers.map((server) => server.id);
  const nameOf = (id: string): string =>
    servers.find((server) => server.id === id)?.name ?? t('sort.name.end');

  const [drag, setDrag] = useState<Drag | null>(null);
  // The same, for @dnd-kit's handlers: they're called outside the render.
  const dragRef = useRef<Drag | null>(null);
  const setDragState = (next: Drag | null): void => {
    dragRef.current = next;
    setDrag(next);
  };

  /** Which gap the hand is over: how many icons have their center above it. */
  const collisionDetection = useCallback<CollisionDetection>(
    ({ collisionRect, droppableRects }) => {
      const rows = dragRef.current?.rows ?? [];
      const y = collisionRect.top + collisionRect.height / 2;
      let slot = 0;
      for (const row of rows) {
        const rect = droppableRects.get(row);
        if (rect && rect.top + rect.height / 2 < y) slot++;
      }
      return [{ id: rows[slot] ?? END }];
    },
    [],
  );

  /** With the keyboard, up and down jump from gap to gap. */
  const coordinateGetter = useCallback<KeyboardCoordinateGetter>(
    (event, { context, currentCoordinates }) => {
      const current = dragRef.current;
      const { collisionRect, droppableRects } = context;
      if (!current || !collisionRect) return undefined;
      if (event.code !== 'ArrowUp' && event.code !== 'ArrowDown') return undefined;
      event.preventDefault();
      const slot = current.slot + (event.code === 'ArrowDown' ? 1 : -1);
      if (slot < 0 || slot > current.rows.length) return undefined;
      const targetY = slotCenter(current.rows, droppableRects, slot);
      if (targetY === null) return undefined;
      const center = collisionRect.top + collisionRect.height / 2;
      return { x: currentCoordinates.x, y: currentCoordinates.y + targetY - center };
    },
    [],
  );

  const sensors = useSensors(
    // Six pixels before starting to drag: a click is still a click.
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter,
      // Enter goes into the server; only Space picks it up. To drop, either of the two.
      keyboardCodes: { start: ['Space'], cancel: ['Escape'], end: ['Space', 'Enter'] },
    }),
  );

  const onMove = ({ over }: { over: { id: UniqueIdentifier } | null }): void => {
    const current = dragRef.current;
    if (!current || !over) return;
    const slot =
      over.id === END ? current.rows.length : Math.max(0, current.rows.indexOf(String(over.id)));
    if (slot !== current.slot) setDragState({ ...current, slot });
  };

  const target = drag ? moveToGap(ids, drag.activeId, drag.slot) : null;
  /** Where the line goes: above the one that'll end up below or, at the end, below the last. */
  const lineFor = (id: string): 'above' | 'below' | null => {
    if (!drag || target === null) return null;
    const { rows, slot } = drag;
    if (rows[slot] === id) return 'above';
    if (slot === rows.length && rows[rows.length - 1] === id) return 'below';
    return null;
  };

  const describe = (current: Drag): string => {
    const name = nameOf(current.activeId);
    const next = current.rows[current.slot];
    return next === undefined
      ? t('sort.target.atEnd', { name })
      : t('sort.target.before', { name, destination: nameOf(next) });
  };

  const inHand = drag ? servers.find((server) => server.id === drag.activeId) : undefined;

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisionDetection}
      onDragStart={({ active }) => {
        const activeId = String(active.id);
        const slot = ids.indexOf(activeId);
        if (slot === -1) return;
        setDragState({ activeId, rows: ids.filter((id) => id !== activeId), slot });
      }}
      onDragMove={onMove}
      onDragOver={onMove}
      onDragEnd={() => {
        const current = dragRef.current;
        setDragState(null);
        if (!current) return;
        const reordered = moveToGap(ids, current.activeId, current.slot);
        if (reordered) onReorder(reordered);
      }}
      onDragCancel={() => {
        setDragState(null);
      }}
      accessibility={{
        announcements: {
          onDragStart: ({ active }) =>
            t('sort.announcement.pickedUp', { name: nameOf(String(active.id)) }),
          // Where it'll land is said by the region below, which knows about gaps.
          onDragOver: () => undefined,
          onDragEnd: ({ active }) =>
            t('sort.announcement.dropped', { name: nameOf(String(active.id)) }),
          onDragCancel: ({ active }) =>
            t('sort.announcement.canceled', { name: nameOf(String(active.id)) }),
        },
        screenReaderInstructions: { draggable: t('sort.instructions.list') },
      }}
    >
      {servers.map((server) => (
        <DraggableIcon
          key={server.id}
          id={server.id}
          dimmed={drag?.activeId === server.id}
          line={lineFor(server.id)}
          dragging={drag !== null}
        >
          {(handle) => renderServer(server, handle)}
        </DraggableIcon>
      ))}
      <End />

      {/* Fixed and not absolute, as in the channel tree: the rail scrolls, and an `absolute`
          inside it would stretch the page. */}
      <p aria-live="assertive" className="sr-only" style={{ position: 'fixed' }}>
        {drag ? describe(drag) : ''}
      </p>

      {/* No animation on drop: the server is already in its new place, and flying to the old
          one would mislead. Shifted to the right, like the channel tree's chip: underneath
          stays the start of the line, which is what says where it lands. */}
      <DragOverlay dropAnimation={null}>
        {inHand ? (
          <div className="flex size-full translate-x-2.5 cursor-grabbing items-center justify-center">
            {renderDragPreview(inHand)}
          </div>
        ) : null}
      </DragOverlay>
    </DndContext>
  );
}
