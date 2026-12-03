/**
 * The grid of a stats dashboard and its widgets (docs/08, stats).
 *
 * 12 columns and 72 px rows, with each widget placed by hand (`transform` and size in px)
 * instead of with CSS grid: that way whatever moves aside slides to its new place instead
 * of jumping. In edit mode:
 *
 * - **Move**: it's grabbed by the handle (⋮⋮) or by the header, never by its buttons or by
 *   the content, and starts moving after a few px. The widget lifts and follows the
 *   pointer; in the grid, a ghost slot says where it's going to land, and the others move
 *   aside live (stats-grid.ts: push and compaction). On release it settles
 *   into the slot. Escape puts it back in its place.
 * - **Resize**: by the corner or by the right and bottom edges, the same way: the widget
 *   follows the pointer, the ghost takes the size in cells it's going to end up with (with
 *   its chart's minimum) and the others move aside.
 * - **Keyboard**: the focused widget moves with the arrows and resizes with Shift +
 *   arrows, with the same algorithm, and where it ends up is announced.
 *
 * Performance: during a drag, the pointer moves the widget in the DOM directly (without
 * React), and the layout is only recomputed when the target cell changes. The cards are
 * memoised: the only thing repainted when the cell changes is the boxes that place them,
 * never their charts.
 *
 * On mobile, two columns in reading order, and no editing.
 */
import {
  GRID_COLUMNS,
  METRICS,
  MIN_WIDGET_SIZE,
  type WidgetLayout,
  type PeriodResult,
  type Widget,
} from '@klang/shared';
import {
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  Skeleton,
  cn,
} from '@klang/ui';
import { Copy, Download, GripVertical, MoreHorizontal, Pencil, Trash2 } from 'lucide-react';
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../../i18n/format.js';
import { gridHeight, placeWidget, inReadingOrder, keyboardStep } from '../../lib/stats-grid.js';
import { downloadCsv } from '../../lib/stats.js';

import { Chart } from './charts.js';
import { useWidgetTitle } from './widget-title.js';

/** Height of a row and gap between cells, in px. */
export const GRID_ROW_HEIGHT = 72;
const GAP = 12;
/** How far the pointer has to move before a drag starts: a click moves nothing. */
const THRESHOLD_PX = 4;
/** Near the edge of the scrolling area, the grid scrolls by itself. */
const AUTOSCROLL_EDGE_PX = 56;

const MOBILE = '(max-width: 767px)';

/** Whether the window is mobile-sized: there the grid is one column and isn't edited. */
export function useIsMobile(): boolean {
  return useSyncExternalStore(
    (notify) => {
      const query = window.matchMedia(MOBILE);
      query.addEventListener('change', notify);
      return () => {
        query.removeEventListener('change', notify);
      };
    },
    () => window.matchMedia(MOBILE).matches,
    () => false,
  );
}

/** Where a widget is grabbed: the header, the corner or an edge. */
export type GrabHandle = 'move' | 'corner' | 'right' | 'bottom';

interface Box {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** Where a grid position goes, in px, with this column width. */
function boxOf(p: WidgetLayout, column: number): Box {
  return {
    left: p.x * (column + GAP),
    top: p.y * (GRID_ROW_HEIGHT + GAP),
    width: p.w * column + (p.w - 1) * GAP,
    height: p.h * GRID_ROW_HEIGHT + (p.h - 1) * GAP,
  };
}

function styleOf(box: Box): CSSProperties {
  return {
    width: box.width,
    height: box.height,
    transform: `translate3d(${String(box.left)}px, ${String(box.top)}px, 0)`,
  };
}

function samePlace(a: WidgetLayout, b: WidgetLayout): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

/** Whether what was pressed is something pressable (a button, a link, a menu option). */
function isInteractive(target: EventTarget | null, within: HTMLElement): boolean {
  if (!(target instanceof Element)) return true;
  // An open menu lives in a portal: its event bubbles through React up to the header, but
  // in the DOM it isn't inside. Whatever is outside isn't part of the header.
  if (!within.contains(target)) return true;
  return target.closest('button, a, input, select, textarea, [role="menuitem"]') !== null;
}

interface CardProps {
  readonly widget: Widget;
  readonly result: PeriodResult | undefined;
  readonly loading: boolean;
  readonly editing: boolean;
  readonly lifted: boolean;
  readonly onGrab: (id: string, event: PointerEvent<HTMLElement>, handle: GrabHandle) => void;
  readonly onKeyboard: (id: string, event: KeyboardEvent<HTMLElement>) => void;
  readonly onEdit: (id: string) => void;
  readonly onDuplicate: (id: string) => void;
  readonly onRemove: (id: string) => void;
}

const WidgetCard = memo(function WidgetCard({
  widget,
  result,
  loading,
  editing,
  lifted,
  onGrab,
  onKeyboard,
  onEdit,
  onDuplicate,
  onRemove,
}: CardProps) {
  const { t } = useTranslation('stats');
  const format = useFormatter();
  const title = useWidgetTitle(widget);
  const ownRange = widget.range !== null && result;
  const scrollable = widget.type === 'ranking' || widget.type === 'list';
  const resizeHandle = (handle: GrabHandle) => (event: PointerEvent<HTMLElement>) => {
    onGrab(widget.id, event, handle);
  };
  return (
    <section
      aria-label={title}
      data-widget={widget.id}
      tabIndex={editing ? 0 : undefined}
      onKeyDown={
        editing
          ? (event) => {
              onKeyboard(widget.id, event);
            }
          : undefined
      }
      className={cn(
        'group/widget relative flex size-full min-h-0 min-w-0 flex-col rounded-card bg-surface-raised shadow-raised outline-none',
        'transition-[box-shadow,scale,opacity] duration-150 ease-out',
        'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover',
        editing && !lifted && 'ring-1 ring-inset ring-line hover:ring-line-strong',
        // Lifted: the shadow of what sits on top and a touch bigger (opaque: what was
        // underneath, showing through, read at the same time). With "reduce motion", no growing.
        lifted && 'scale-[1.02] shadow-overlay motion-reduce:scale-100',
      )}
    >
      <header
        data-widget-handle={editing ? '' : undefined}
        className={cn(
          'flex h-10 shrink-0 items-center gap-1.5 pl-4 pr-1.5',
          editing && 'cursor-grab touch-none select-none pl-1.5',
          lifted && 'cursor-grabbing',
        )}
        onPointerDown={
          editing
            ? (event) => {
                if (isInteractive(event.target, event.currentTarget)) return;
                onGrab(widget.id, event, 'move');
              }
            : undefined
        }
      >
        {editing ? (
          // The handle: says this can be grabbed. The whole header works, but here it shows.
          <span
            aria-hidden="true"
            className={cn(
              'flex size-6 shrink-0 items-center justify-center rounded-[6px] text-muted transition-colors duration-150',
              'group-hover/widget:text-secondary',
              lifted && 'bg-surface-hover text-primary',
            )}
          >
            <GripVertical className="size-4" />
          </span>
        ) : null}
        <h3 className="min-w-0 flex-1 truncate text-sm font-medium text-primary">{title}</h3>
        {ownRange ? (
          <span className="shrink-0 text-xs text-muted">
            {t('widget.ownPeriod', {
              from: format.date(`${result.from}T00:00:00Z`, {
                day: 'numeric',
                month: 'short',
                timeZone: 'UTC',
              }),
              until: format.date(`${result.to}T00:00:00Z`, {
                day: 'numeric',
                month: 'short',
                timeZone: 'UTC',
              }),
            })}
          </span>
        ) : null}
        {editing ? (
          <IconButton
            label={t('widget.edit')}
            size="sm"
            animation={false}
            className="reveal opacity-0 transition-[opacity,background-color,color,transform] group-hover/widget:opacity-100 group-focus-within/widget:opacity-100"
            onClick={() => {
              onEdit(widget.id);
            }}
          >
            <Pencil aria-hidden="true" />
          </IconButton>
        ) : null}
        <Menu>
          <MenuTrigger asChild>
            <IconButton
              label={t('widget.options', { title })}
              size="sm"
              tooltip={false}
              className={cn(
                'opacity-0 transition-[opacity,background-color,color,transform] group-hover/widget:opacity-100 group-focus-within/widget:opacity-100 data-[state=open]:opacity-100',
                editing && 'opacity-60',
              )}
            >
              <MoreHorizontal aria-hidden="true" />
            </IconButton>
          </MenuTrigger>
          <MenuContent align="end">
            {editing ? (
              <>
                <MenuItem
                  onSelect={() => {
                    onEdit(widget.id);
                  }}
                >
                  <Pencil aria-hidden="true" />
                  {t('widget.edit')}
                </MenuItem>
                <MenuItem
                  onSelect={() => {
                    onDuplicate(widget.id);
                  }}
                >
                  <Copy aria-hidden="true" />
                  {t('widget.duplicate')}
                </MenuItem>
              </>
            ) : null}
            <MenuItem
              disabled={!result}
              onSelect={() => {
                if (result) downloadCsv(title, result.result);
              }}
            >
              <Download aria-hidden="true" />
              {t('widget.export')}
            </MenuItem>
            {editing ? (
              <>
                <MenuSeparator />
                <MenuItem
                  danger
                  onSelect={() => {
                    onRemove(widget.id);
                  }}
                >
                  <Trash2 aria-hidden="true" />
                  {t('widget.remove')}
                </MenuItem>
              </>
            ) : null}
          </MenuContent>
        </Menu>
      </header>
      <div
        data-widget-body
        className={cn(
          'relative min-h-0 flex-1 px-4 pb-3',
          // Only a list may not fit (ten rows in a short widget): there, and only there,
          // it scrolls. Charts fit to what they have.
          scrollable ? 'overflow-y-auto overscroll-contain px-2' : 'overflow-hidden',
          editing && 'pointer-events-none',
        )}
      >
        {result ? (
          <div className={cn('h-full transition-opacity duration-150', loading && 'opacity-60')}>
            <Chart
              type={widget.type}
              metric={widget.metric}
              groupBy={widget.groupBy}
              result={result.result}
            />
          </div>
        ) : (
          <WidgetSkeleton widget={widget} />
        )}
      </div>
      {editing ? (
        <>
          {/* The right and bottom edges and the corner change the size. */}
          <span
            aria-hidden="true"
            className="absolute inset-y-3 -right-1 w-2 cursor-ew-resize touch-none"
            onPointerDown={resizeHandle('right')}
          />
          <span
            aria-hidden="true"
            className="absolute inset-x-3 -bottom-1 h-2 cursor-ns-resize touch-none"
            onPointerDown={resizeHandle('bottom')}
          />
          <span
            aria-hidden="true"
            className="absolute -bottom-1 -right-1 flex size-6 cursor-nwse-resize touch-none items-end justify-end p-2"
            onPointerDown={resizeHandle('corner')}
          >
            <span
              className={cn(
                'size-2.5 rounded-br-[5px] border-b-2 border-r-2 border-line-strong transition-colors duration-150',
                'group-hover/widget:border-[color:var(--text-muted)]',
              )}
            />
          </span>
        </>
      ) : null}
    </section>
  );
});

/** What shows while it arrives: the shape of its chart, without text. */
function WidgetSkeleton({ widget }: { readonly widget: Widget }) {
  if (widget.type === 'number') {
    return (
      <div className="flex h-full flex-col justify-end gap-2">
        <Skeleton className="h-8 w-28" />
        <Skeleton className="h-3.5 w-36" />
      </div>
    );
  }
  if (widget.type === 'ranking' || widget.type === 'list') {
    return (
      <div className="flex flex-col gap-2 px-2 pt-1">
        {Array.from({ length: 4 }, (_, i) => (
          <Skeleton key={i} className="h-7" />
        ))}
      </div>
    );
  }
  return <Skeleton className="size-full rounded-card" />;
}

/** A drag in progress: what React needs to paint (changes when the cell changes). */
interface Gesture {
  readonly id: string;
  readonly handle: GrabHandle;
  /** How everything would end up if it were released now. */
  readonly view: readonly Widget[];
  /** Where the pointer is now (the widget follows the pointer, not the grid). */
  readonly box: Box;
}

/** The part of the drag that isn't painted: lives in a ref and changes on every `pointermove`. */
interface Grab {
  readonly id: string;
  readonly handle: GrabHandle;
  readonly pointerId: number;
  readonly element: HTMLElement;
  readonly base: readonly Widget[];
  readonly from: WidgetLayout;
  readonly start: { readonly x: number; readonly y: number };
  /** Where it was grabbed, inside the widget (so it doesn't jump to the pointer). */
  readonly offset: { readonly x: number; readonly y: number };
  started: boolean;
  pointer: { x: number; y: number };
  target: WidgetLayout;
  box: Box;
}

function useWidthOf(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = (): void => {
      setWidth(node.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, [ref]);
  return width;
}

export function WidgetGrid({
  widgets,
  results,
  loading,
  editing,
  onChange,
  onEdit,
  onDuplicate,
  onRemove,
}: {
  readonly widgets: readonly Widget[];
  readonly results: Readonly<Record<string, PeriodResult>> | undefined;
  readonly loading: boolean;
  readonly editing: boolean;
  readonly onChange: (widgets: Widget[]) => void;
  readonly onEdit: (widget: Widget) => void;
  readonly onDuplicate: (widget: Widget) => void;
  readonly onRemove: (widget: Widget) => void;
}) {
  const { t } = useTranslation('stats');
  const container = useRef<HTMLDivElement>(null);
  const width = useWidthOf(container);
  const column = Math.max(1, (width - GAP * (GRID_COLUMNS - 1)) / GRID_COLUMNS);
  const [gesture, setGesture] = useState<Gesture | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const grab = useRef<Grab | null>(null);
  const boxes = useRef(new Map<string, HTMLDivElement>());
  const mobile = useIsMobile();

  // The latest of each prop, so the handlers are always the same ones (and the memoised
  // cards don't repaint for receiving new functions).
  const latest = useRef({ widgets, column, onChange, onEdit, onDuplicate, onRemove, t });
  latest.current = { widgets, column, onChange, onEdit, onDuplicate, onRemove, t };

  const announcePlace = useCallback((p: WidgetLayout, handle: GrabHandle): void => {
    const { t: translate } = latest.current;
    setAnnouncement(
      handle === 'move'
        ? translate('grid.announcePosition', { column: p.x + 1, row: p.y + 1 })
        : translate('grid.announceSize', { width: p.w, height: p.h }),
    );
  }, []);

  /** Recomputes with the pointer wherever it is (when it moves or the page scrolls). */
  const follow = useCallback((): void => {
    const g = grab.current;
    const node = container.current;
    if (!g?.started || !node) return;
    const { column: col } = latest.current;
    const frame = node.getBoundingClientRect();
    const x = g.pointer.x - frame.left;
    const y = g.pointer.y - frame.top;
    const stepX = col + GAP;
    const stepY = GRID_ROW_HEIGHT + GAP;
    const widget = g.base.find((w) => w.id === g.id);
    if (!widget) return;
    const minimum = MIN_WIDGET_SIZE[widget.type];
    const initial = boxOf(g.from, col);

    let box: Box;
    let requested: WidgetLayout;
    if (g.handle === 'move') {
      // Follows the pointer, without going off the left, the right or the top.
      const left = Math.min(Math.max(0, x - g.offset.x), frame.width - initial.width);
      const top = Math.max(0, y - g.offset.y);
      box = { ...initial, left, top };
      requested = { ...g.from, x: Math.round(left / stepX), y: Math.round(top / stepY) };
    } else {
      const dx = g.handle === 'bottom' ? 0 : g.pointer.x - g.start.x;
      const dy = g.handle === 'right' ? 0 : g.pointer.y - g.start.y;
      const boxWidth = Math.min(
        Math.max(minimum.w * col + (minimum.w - 1) * GAP, initial.width + dx),
        frame.width - initial.left,
      );
      const boxHeight = Math.min(
        Math.max(minimum.h * GRID_ROW_HEIGHT + (minimum.h - 1) * GAP, initial.height + dy),
        12 * GRID_ROW_HEIGHT + 11 * GAP,
      );
      box = { ...initial, width: boxWidth, height: boxHeight };
      requested = {
        ...g.from,
        w: Math.round((boxWidth + GAP) / stepX),
        h: Math.round((boxHeight + GAP) / stepY),
      };
    }
    g.box = box;
    // Right away, in the DOM: without going through React.
    const element = boxes.current.get(g.id);
    if (element) Object.assign(element.style, styleOf(box));

    const view = placeWidget(g.base, g.id, requested, g.handle === 'move' ? 'move' : 'resize');
    const target = view.find((w) => w.id === g.id)?.layout ?? g.from;
    if (!samePlace(target, g.target)) {
      g.target = target;
      setGesture({ id: g.id, handle: g.handle, view, box });
    }
  }, []);

  const dragging = gesture !== null;
  // Near the edge of the scrolling area, it scrolls by itself while dragging.
  useEffect(() => {
    if (!dragging) return;
    const area = container.current?.closest<HTMLElement>('[data-scrollable]');
    if (!area) return;
    let frameId = 0;
    const step = (): void => {
      const g = grab.current;
      if (g?.started) {
        const frame = area.getBoundingClientRect();
        const fromTop = g.pointer.y - frame.top;
        const fromBottom = frame.bottom - g.pointer.y;
        const speed = (distance: number): number =>
          Math.ceil(((AUTOSCROLL_EDGE_PX - distance) / AUTOSCROLL_EDGE_PX) * 14);
        const before = area.scrollTop;
        if (fromTop < AUTOSCROLL_EDGE_PX) area.scrollTop -= speed(Math.max(0, fromTop));
        else if (fromBottom < AUTOSCROLL_EDGE_PX) area.scrollTop += speed(Math.max(0, fromBottom));
        if (area.scrollTop !== before) follow();
      }
      frameId = requestAnimationFrame(step);
    };
    frameId = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(frameId);
    };
  }, [dragging, follow]);

  // The one just released stays above the others while it settles.
  const [settling, setSettling] = useState<string | null>(null);
  useEffect(() => {
    if (settling === null) return;
    const timer = setTimeout(() => {
      setSettling(null);
    }, 220);
    return () => {
      clearTimeout(timer);
    };
  }, [settling]);

  /**
   * The window listeners during a drag: always the same ones (they're removed with the
   * same reference they were added with), and they read what changes from the refs.
   */
  const listeners = useRef<{
    move: (event: globalThis.PointerEvent) => void;
    release: (event: globalThis.PointerEvent) => void;
    cancel: (event: globalThis.PointerEvent) => void;
    keydown: (event: globalThis.KeyboardEvent) => void;
  } | null>(null);

  const finish = useCallback(
    (drop: boolean): void => {
      const g = grab.current;
      grab.current = null;
      const l = listeners.current;
      if (!g || !l) return;
      window.removeEventListener('pointermove', l.move);
      window.removeEventListener('pointerup', l.release);
      window.removeEventListener('pointercancel', l.cancel);
      window.removeEventListener('keydown', l.keydown, true);
      if (g.element.hasPointerCapture(g.pointerId)) g.element.releasePointerCapture(g.pointerId);
      if (!g.started) return;
      setGesture(null);
      setSettling(g.id);
      if (drop && !samePlace(g.target, g.from)) {
        const view = placeWidget(g.base, g.id, g.target, g.handle === 'move' ? 'move' : 'resize');
        latest.current.onChange(view);
        announcePlace(g.target, g.handle);
      } else if (!drop) {
        setAnnouncement(latest.current.t('grid.canceled'));
      }
    },
    [announcePlace],
  );

  listeners.current ??= {
    move: (event) => {
      const g = grab.current;
      if (g?.pointerId !== event.pointerId) return;
      g.pointer = { x: event.clientX, y: event.clientY };
      if (!g.started) {
        if (Math.hypot(event.clientX - g.start.x, event.clientY - g.start.y) < THRESHOLD_PX) {
          return;
        }
        g.started = true;
        g.element.setPointerCapture(g.pointerId);
        setGesture({ id: g.id, handle: g.handle, view: g.base, box: g.box });
      }
      follow();
    },
    release: (event) => {
      if (event.pointerId === grab.current?.pointerId) finish(true);
    },
    cancel: (event) => {
      if (event.pointerId === grab.current?.pointerId) finish(false);
    },
    keydown: (event) => {
      if (event.key !== 'Escape' || !grab.current) return;
      // So it doesn't also close what's around it (edit mode, a dialog).
      event.preventDefault();
      event.stopPropagation();
      finish(false);
    },
  };

  // If edit mode is left or it unmounts with a drag in progress, it's simply dropped.
  useEffect(() => {
    if (!editing) finish(false);
  }, [editing, finish]);
  useEffect(
    () => () => {
      finish(false);
    },
    [finish],
  );

  const startGrab = useCallback(
    (id: string, event: PointerEvent<HTMLElement>, handle: GrabHandle): void => {
      const l = listeners.current;
      if (event.button !== 0 || grab.current || !l) return;
      const { widgets: base, column: col } = latest.current;
      const widget = base.find((w) => w.id === id);
      const node = container.current;
      if (!widget || !node) return;
      // No text selection and no focus mid-drag.
      event.preventDefault();
      const frame = node.getBoundingClientRect();
      const box = boxOf(widget.layout, col);
      grab.current = {
        id,
        handle,
        pointerId: event.pointerId,
        element: event.currentTarget,
        base,
        from: widget.layout,
        start: { x: event.clientX, y: event.clientY },
        offset: {
          x: event.clientX - frame.left - box.left,
          y: event.clientY - frame.top - box.top,
        },
        started: false,
        pointer: { x: event.clientX, y: event.clientY },
        target: widget.layout,
        box,
      };
      window.addEventListener('pointermove', l.move);
      window.addEventListener('pointerup', l.release);
      window.addEventListener('pointercancel', l.cancel);
      window.addEventListener('keydown', l.keydown, true);
    },
    [],
  );

  const keyboard = useCallback(
    (id: string, event: KeyboardEvent<HTMLElement>): void => {
      if (event.target !== event.currentTarget || grab.current) return;
      const steps: Record<string, { dx: number; dy: number }> = {
        ArrowLeft: { dx: -1, dy: 0 },
        ArrowRight: { dx: 1, dy: 0 },
        ArrowUp: { dx: 0, dy: -1 },
        ArrowDown: { dx: 0, dy: 1 },
      };
      const step = steps[event.key];
      if (!step) return;
      event.preventDefault();
      const { widgets: base, onChange: change } = latest.current;
      const handle: GrabHandle = event.shiftKey ? 'corner' : 'move';
      const next = keyboardStep(base, id, step, event.shiftKey ? 'resize' : 'move');
      const endsAt = next.find((w) => w.id === id)?.layout;
      if (endsAt) announcePlace(endsAt, handle);
      change(next);
    },
    [announcePlace],
  );

  const edit = useCallback((id: string) => {
    const w = latest.current.widgets.find((x) => x.id === id);
    if (w) latest.current.onEdit(w);
  }, []);
  const duplicate = useCallback((id: string) => {
    const w = latest.current.widgets.find((x) => x.id === id);
    if (w) latest.current.onDuplicate(w);
  }, []);
  const remove = useCallback((id: string) => {
    const w = latest.current.widgets.find((x) => x.id === id);
    if (w) latest.current.onRemove(w);
  }, []);

  if (mobile) {
    return (
      <div
        className="grid grid-cols-2 gap-3"
        style={{ gridAutoRows: `${String(GRID_ROW_HEIGHT)}px` }}
      >
        {inReadingOrder(widgets).map((widget) => (
          <div
            key={widget.id}
            className="flex min-h-0 min-w-0"
            style={{
              // Numbers, two by two; the rest, full width (no more than five rows).
              gridColumn: widget.type === 'number' ? 'span 1' : 'span 2',
              gridRow: `span ${String(Math.max(2, Math.min(widget.layout.h, 5)))}`,
            }}
          >
            <WidgetCard
              widget={widget}
              result={results?.[widget.id]}
              loading={loading}
              editing={false}
              lifted={false}
              onGrab={startGrab}
              onKeyboard={keyboard}
              onEdit={edit}
              onDuplicate={duplicate}
              onRemove={remove}
            />
          </div>
        ))}
      </div>
    );
  }

  const view = gesture?.view ?? widgets;
  const placeOf = new Map(view.map((w) => [w.id, w.layout]));
  const target = gesture ? placeOf.get(gesture.id) : undefined;
  // While dragging, an extra row below so it can be taken to the end.
  const rows = Math.max(1, gridHeight(view) + (gesture ? 2 : 0));
  // Outside edit mode, in reading order (the one the screen reader follows).
  // When editing, in list order, which doesn't change when they move: if React moved the
  // nodes, the one being released would lose its animation and its focus.
  const onScreen = editing ? widgets : inReadingOrder(widgets);

  return (
    <>
      <div
        ref={container}
        className="relative"
        style={{ height: rows * (GRID_ROW_HEIGHT + GAP) - GAP }}
        data-dragging={gesture ? '' : undefined}
      >
        {width > 0 ? (
          <>
            {/* The grid's columns, faintly, while dragging: they say what it snaps to. */}
            <div
              aria-hidden="true"
              className={cn(
                'pointer-events-none absolute inset-0 flex gap-3 transition-opacity duration-200 ease-out',
                gesture ? 'opacity-100' : 'opacity-0',
              )}
            >
              {Array.from({ length: GRID_COLUMNS }, (_, i) => (
                <div key={i} className="h-full flex-1 rounded-ui bg-surface-raised/40" />
              ))}
            </div>
            {/* The ghost slot: where it's going to land (and at what size). */}
            {gesture && target ? (
              <div
                aria-hidden="true"
                data-ghost-slot
                className={cn(
                  'pointer-events-none absolute left-0 top-0 rounded-card border-2 border-dashed border-accent-text/45 bg-accent-soft/60',
                  'animate-[fade-in_150ms_var(--ease-out)] transition-[transform,width,height] duration-150 ease-out motion-reduce:transition-none',
                )}
                style={styleOf(boxOf(target, column))}
              />
            ) : null}
            {onScreen.map((widget) => {
              const inHand = gesture?.id === widget.id;
              const box = inHand
                ? gesture.box
                : boxOf(placeOf.get(widget.id) ?? widget.layout, column);
              return (
                <div
                  key={widget.id}
                  ref={(node) => {
                    if (node) boxes.current.set(widget.id, node);
                    else boxes.current.delete(widget.id);
                  }}
                  className={cn(
                    'absolute left-0 top-0 flex',
                    // Whatever moves aside (and the released one, as it settles) slides; the
                    // one in hand sticks to the pointer.
                    inHand
                      ? 'z-30'
                      : cn(
                          'transition-[transform,width,height] duration-200 ease-out motion-reduce:transition-none',
                          settling === widget.id ? 'z-20' : 'z-10',
                        ),
                  )}
                  style={styleOf(box)}
                >
                  <WidgetCard
                    widget={widget}
                    result={results?.[widget.id]}
                    loading={loading}
                    editing={editing}
                    lifted={inHand}
                    onGrab={startGrab}
                    onKeyboard={keyboard}
                    onEdit={edit}
                    onDuplicate={duplicate}
                    onRemove={remove}
                  />
                </div>
              );
            })}
          </>
        ) : null}
      </div>
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>
    </>
  );
}

/** How many columns a new widget of this metric gets, so it's born with a good size. */
export function initialWidgetSize(
  type: Widget['type'],
  metric: Widget['metric'],
): { w: number; h: number } {
  if (type === 'number') return { w: 3, h: 2 };
  if (type === 'heatmap') return { w: 6, h: 4 };
  if (type === 'ranking' || type === 'list' || type === 'donut') return { w: 4, h: 4 };
  return METRICS[metric].aggregate === 'list' ? { w: 4, h: 4 } : { w: 6, h: 4 };
}
