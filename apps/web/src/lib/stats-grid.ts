/**
 * The grid of a stats dashboard (docs/08, stats): 12 columns, fixed-height rows,
 * and the widgets placed by `x`, `y`, `w`, `h`. Pure, so it can be tested.
 *
 * What happens when one is moved or resized (like react-grid-layout with vertical
 * compaction, but our own):
 *
 * 1. The one being moved goes where it's dropped (inside the grid and with its minimum size).
 * 2. What it overlaps moves aside. When **moving**, each one it overlaps first tries to go up
 *    right above the arriving one (if it fits without overlapping anyone: that's what makes
 *    dragging one down over another swap them) and then to stay in the place the arriving one
 *    has left free (the side-to-side swap). If not, it goes down right below the arriving
 *    one, and what it overlaps on the way down goes down too (in cascade). When
 *    **resizing**, it only goes down.
 * 3. Everything goes up until no gaps are left (without jumping over anyone), the moved one
 *    too: the ghost placeholder shows where it really ends up.
 *
 * It's always computed from the layout before the drag started, never on top of the previous
 * one: going back to the starting place leaves everything as it was.
 */
import { GRID_COLUMNS, MIN_WIDGET_SIZE, type WidgetLayout, type WidgetType } from '@klang/shared';

export interface PlacedWidget {
  readonly id: string;
  readonly type: WidgetType;
  readonly layout: WidgetLayout;
}

/** The biggest height of a widget, in rows (the one in `widgetLayoutSchema`). */
const MAX_HEIGHT = 12;
/** The lowest row one can be taken to (the one in `widgetLayoutSchema`). */
const MAX_ROW = 1000;

export function overlaps(a: WidgetLayout, b: WidgetLayout): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** The place inside the grid and with the minimum size of its chart. */
export function clampLayout(type: WidgetType, position: WidgetLayout): WidgetLayout {
  const min = MIN_WIDGET_SIZE[type];
  const w = Math.min(GRID_COLUMNS, Math.max(min.w, Math.round(position.w)));
  const h = Math.min(MAX_HEIGHT, Math.max(min.h, Math.round(position.h)));
  const x = Math.min(GRID_COLUMNS - w, Math.max(0, Math.round(position.x)));
  const y = Math.min(MAX_ROW, Math.max(0, Math.round(position.y)));
  return { x, y, w, h };
}

/** In reading order: top to bottom and, in the same row, left to right. */
export function inReadingOrder<T extends PlacedWidget>(widgets: readonly T[]): T[] {
  return [...widgets].sort((a, b) => a.layout.y - b.layout.y || a.layout.x - b.layout.x);
}

function same(a: WidgetLayout, b: WidgetLayout): boolean {
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
}

/**
 * Moves each widget up as far as it can without overlapping another or jumping over anyone,
 * in reading order (with `first` ahead on a row tie: the one just moved). Before that it
 * undoes any overlap there was, moving down the one that comes later.
 */
export function compactLayout<T extends PlacedWidget>(widgets: readonly T[], first?: string): T[] {
  const sorted = [...widgets].sort(
    (a, b) =>
      a.layout.y - b.layout.y ||
      (a.id === first ? -1 : b.id === first ? 1 : 0) ||
      a.layout.x - b.layout.x,
  );
  const placed: T[] = [];
  for (const widget of sorted) {
    let layout = widget.layout;
    // If it overlaps any of those already placed (a broken saved layout), it goes down.
    for (;;) {
      const overlapped = placed.find((other) => overlaps(layout, other.layout));
      if (!overlapped) break;
      layout = { ...layout, y: overlapped.layout.y + overlapped.layout.h };
    }
    // And goes up while it fits.
    while (layout.y > 0) {
      const above = { ...layout, y: layout.y - 1 };
      if (placed.some((other) => overlaps(above, other.layout))) break;
      layout = above;
    }
    placed.push(same(layout, widget.layout) ? widget : { ...widget, layout });
  }
  // In the order they arrived: React doesn't reorder anything in the DOM.
  const byId = new Map(placed.map((w) => [w.id, w]));
  return widgets.map((w) => byId.get(w.id) ?? w);
}

/**
 * Pushes down in cascade what overlaps the fixed ones: each one, right below the lowest of
 * those it overlaps, and from there it's also fixed for the ones that come after.
 */
function pushDown(
  fixed: WidgetLayout[],
  rest: readonly { id: string; layout: WidgetLayout }[],
): Map<string, WidgetLayout> {
  const moved = new Map<string, WidgetLayout>();
  const inRows = [...rest].sort((a, b) => a.layout.y - b.layout.y || a.layout.x - b.layout.x);
  for (const widget of inRows) {
    let layout = widget.layout;
    for (;;) {
      const overlapped = fixed.filter((f) => overlaps(layout, f));
      if (overlapped.length === 0) break;
      layout = { ...layout, y: Math.max(...overlapped.map((f) => f.y + f.h)) };
    }
    fixed.push(layout);
    moved.set(widget.id, layout);
  }
  return moved;
}

/**
 * Moves (`mode: 'move'`) or resizes (`'resize'`) one and rearranges the others. `widgets`
 * is the layout before starting: the result doesn't depend on the path taken.
 */
export function placeWidget<T extends PlacedWidget>(
  widgets: readonly T[],
  id: string,
  position: WidgetLayout,
  mode: 'move' | 'resize' = 'move',
): T[] {
  const chosen = widgets.find((w) => w.id === id);
  if (!chosen) return [...widgets];
  const from = chosen.layout;
  const target = clampLayout(chosen.type, position);
  const others = widgets.filter((w) => w.id !== id);
  const place = new Map<string, WidgetLayout>(others.map((w) => [w.id, w.layout]));

  if (mode === 'move') {
    // The ones the arriving one overlaps, from the highest to the lowest.
    const overlapped = inReadingOrder(others.filter((w) => overlaps(target, w.layout)));
    const isFree = (layout: WidgetLayout, except: string): boolean =>
      layout.y >= 0 &&
      !overlaps(layout, target) &&
      others.every((o) => o.id === except || !overlaps(layout, place.get(o.id) ?? o.layout));
    for (const hit of overlapped) {
      const above = { ...hit.layout, y: target.y - hit.layout.h };
      if (isFree(above, hit.id)) {
        place.set(hit.id, above);
        continue;
      }
      // To the place the arriving one leaves, if it fits there as is (side to side).
      const intoGap = clampLayout(hit.type, { ...hit.layout, x: from.x, y: from.y });
      if (isFree(intoGap, hit.id)) place.set(hit.id, intoGap);
    }
  }

  // What still overlaps the arriving one goes down, and in cascade what it overlaps on the way.
  const pushed = pushDown(
    [target],
    others.map((w) => ({ id: w.id, layout: place.get(w.id) ?? w.layout })),
  );

  const next = widgets.map((w) => {
    if (w.id === id) return { ...w, layout: target };
    const layout = pushed.get(w.id) ?? w.layout;
    return same(layout, w.layout) ? w : { ...w, layout };
  });
  return compactLayout(next, id);
}

/**
 * A keyboard step: one column or one row (or one of size with Shift). If a step changes
 * nothing (moving one down over a taller one puts it back in its place when compacting), it
 * keeps going until something changes: that way each key press does something.
 */
export function keyboardStep<T extends PlacedWidget>(
  widgets: readonly T[],
  id: string,
  step: { readonly dx: number; readonly dy: number },
  mode: 'move' | 'resize',
): T[] {
  const chosen = widgets.find((w) => w.id === id);
  if (!chosen) return [...widgets];
  const l = chosen.layout;
  let previous: WidgetLayout | null = null;
  for (let n = 1; n <= MAX_HEIGHT + 1; n += 1) {
    const requested =
      mode === 'resize'
        ? { ...l, w: l.w + step.dx * n, h: l.h + step.dy * n }
        : { ...l, x: l.x + step.dx * n, y: l.y + step.dy * n };
    const target = clampLayout(chosen.type, requested);
    // Against the edge (or the minimum size): there's nothing beyond.
    if (previous && same(target, previous)) break;
    previous = target;
    const result = placeWidget(widgets, id, target, mode);
    const landed = result.find((w) => w.id === id)?.layout;
    if (landed && !same(landed, l)) return result;
    // Upwards or sideways, if it hasn't changed, it won't change by taking more steps.
    if (mode === 'resize' || step.dy <= 0) return result;
  }
  return [...widgets];
}

/** Where a new one fits: at the very bottom, on the left. */
export function freeSlot(widgets: readonly PlacedWidget[], w: number, h: number): WidgetLayout {
  const bottom = widgets.reduce((max, other) => Math.max(max, other.layout.y + other.layout.h), 0);
  return { x: 0, y: bottom, w, h };
}

/** The rows the whole grid takes up. */
export function gridHeight(widgets: readonly PlacedWidget[]): number {
  return widgets.reduce((max, w) => Math.max(max, w.layout.y + w.layout.h), 0);
}
