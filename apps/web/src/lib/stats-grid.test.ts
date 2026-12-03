import { GRID_COLUMNS, MIN_WIDGET_SIZE, type WidgetType } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  clampLayout,
  gridHeight,
  placeWidget,
  compactLayout,
  inReadingOrder,
  keyboardStep,
  freeSlot,
  type PlacedWidget,
} from './stats-grid.js';

const w = (
  id: string,
  x: number,
  y: number,
  width: number,
  height: number,
  type: WidgetType = 'line',
): PlacedWidget => ({ id, type, layout: { x, y, w: width, h: height } });

function placeOf(widgets: readonly PlacedWidget[], id: string) {
  return widgets.find((x) => x.id === id)?.layout;
}

/** Nothing on top of anything, nothing outside the 12 columns and nothing hanging with a gap below. */
function assertValid(widgets: readonly PlacedWidget[]): void {
  for (const a of widgets) {
    expect(a.layout.x).toBeGreaterThanOrEqual(0);
    expect(a.layout.x + a.layout.w).toBeLessThanOrEqual(GRID_COLUMNS);
    expect(a.layout.w).toBeGreaterThanOrEqual(MIN_WIDGET_SIZE[a.type].w);
    expect(a.layout.h).toBeGreaterThanOrEqual(MIN_WIDGET_SIZE[a.type].h);
    for (const b of widgets) {
      if (a === b) continue;
      const overlap =
        a.layout.x < b.layout.x + b.layout.w &&
        b.layout.x < a.layout.x + a.layout.w &&
        a.layout.y < b.layout.y + b.layout.h &&
        b.layout.y < a.layout.y + a.layout.h;
      expect(overlap, `${a.id} overlaps ${b.id}`).toBe(false);
    }
    // Compact: either it's at the very top or it has someone right above in its columns.
    if (a.layout.y > 0) {
      const supported = widgets.some(
        (b) =>
          b !== a &&
          b.layout.y + b.layout.h === a.layout.y &&
          b.layout.x < a.layout.x + a.layout.w &&
          a.layout.x < b.layout.x + b.layout.w,
      );
      expect(supported, `${a.id} hangs`).toBe(true);
    }
  }
}

describe('a dashboard grid', () => {
  it('nothing leaves the 12 columns nor goes below its minimum size', () => {
    expect(clampLayout('line', { x: 10, y: -2, w: 6, h: 1 })).toEqual({ x: 6, y: 0, w: 6, h: 3 });
    expect(clampLayout('heatmap', { x: 0, y: 0, w: 2, h: 2 })).toEqual({ x: 0, y: 0, w: 6, h: 4 });
    expect(clampLayout('number', { x: 3.4, y: 2.6, w: 20, h: 30 })).toEqual({
      x: 0,
      y: 3,
      w: 12,
      h: 12,
    });
    expect(clampLayout('number', { x: -5, y: 2000, w: 1, h: 1 })).toEqual({
      x: 0,
      y: 1000,
      w: 2,
      h: 2,
    });
  });

  describe('compactar', () => {
    it('moves up what hangs and leaves nothing on top of anything', () => {
      const r = compactLayout([
        w('a', 0, 5, 6, 3),
        w('b', 6, 9, 6, 3),
        w('c', 0, 20, 12, 2, 'number'),
      ]);
      expect(placeOf(r, 'a')?.y).toBe(0);
      expect(placeOf(r, 'b')?.y).toBe(0);
      expect(placeOf(r, 'c')?.y).toBe(3);
      assertValid(r);
    });

    it('does not jump over anyone to get into a gap further up', () => {
      // a top left, b below with a two-row gap in between that doesn't count (b goes up to
      // a); c, small and further down, doesn't sneak in above b.
      const r = compactLayout([
        w('a', 0, 0, 6, 2, 'number'),
        w('b', 0, 4, 6, 3),
        w('c', 0, 9, 3, 2, 'number'),
      ]);
      expect(placeOf(r, 'b')?.y).toBe(2);
      expect(placeOf(r, 'c')?.y).toBe(5);
      assertValid(r);
    });

    it('undoes a broken layout (two on top) by moving the second one down', () => {
      const r = compactLayout([w('a', 0, 0, 6, 3), w('b', 2, 1, 6, 3)]);
      expect(placeOf(r, 'a')).toEqual({ x: 0, y: 0, w: 6, h: 3 });
      expect(placeOf(r, 'b')).toEqual({ x: 2, y: 3, w: 6, h: 3 });
      assertValid(r);
    });

    it('returns the widgets in the order they arrived and with the same objects if they do not move', () => {
      const a = w('a', 0, 0, 6, 3);
      const b = w('b', 6, 0, 6, 3);
      const r = compactLayout([b, a]);
      expect(r.map((x) => x.id)).toEqual(['b', 'a']);
      expect(r[0]).toBe(b);
      expect(r[1]).toBe(a);
    });
  });

  describe('moving', () => {
    it('over one above: it stays and the other goes down', () => {
      const before = [w('a', 0, 0, 6, 3), w('b', 6, 0, 6, 3), w('c', 0, 3, 12, 3)];
      const r = placeWidget(before, 'c', { x: 0, y: 0, w: 12, h: 3 });
      expect(placeOf(r, 'c')).toEqual({ x: 0, y: 0, w: 12, h: 3 });
      expect(placeOf(r, 'a')?.y).toBe(3);
      expect(placeOf(r, 'b')?.y).toBe(3);
      assertValid(r);
    });

    it('downwards over the one below: they swap when it covers it', () => {
      const before = [w('a', 0, 0, 6, 2, 'number'), w('b', 0, 2, 6, 2, 'number')];
      // One row: not yet (when compacting it goes back to its place).
      expect(placeOf(placeWidget(before, 'a', { x: 0, y: 1, w: 6, h: 2 }), 'a')?.y).toBe(0);
      // Two: they swap places.
      const r = placeWidget(before, 'a', { x: 0, y: 2, w: 6, h: 2 });
      expect(placeOf(r, 'b')?.y).toBe(0);
      expect(placeOf(r, 'a')?.y).toBe(2);
      assertValid(r);
    });

    it('side to side: the overlapped one moves to the place the arriving one leaves', () => {
      const before = [w('a', 0, 0, 6, 3), w('b', 6, 0, 6, 3), w('c', 0, 3, 12, 3)];
      const r = placeWidget(before, 'a', { x: 6, y: 0, w: 6, h: 3 });
      expect(placeOf(r, 'a')).toEqual({ x: 6, y: 0, w: 6, h: 3 });
      expect(placeOf(r, 'b')).toEqual({ x: 0, y: 0, w: 6, h: 3 });
      expect(placeOf(r, 'c')?.y).toBe(3);
      assertValid(r);
    });

    it('what it overlaps on the way down also goes down (in cascade) and nothing stays on top of anything', () => {
      const before = [
        w('a', 0, 0, 12, 3),
        w('b', 0, 3, 4, 3),
        w('c', 4, 3, 8, 3),
        w('d', 0, 6, 6, 3),
        w('e', 6, 6, 6, 4),
      ];
      const r = placeWidget(before, 'e', { x: 2, y: 2, w: 6, h: 4 });
      assertValid(r);
      // The moved one stays as high as it can in its column.
      expect(placeOf(r, 'e')?.x).toBe(2);
    });

    it('going back to the starting place leaves everything as it was', () => {
      const before = [w('a', 0, 0, 6, 3), w('b', 6, 0, 6, 3), w('c', 0, 3, 12, 3)];
      const r = placeWidget(before, 'a', { x: 0, y: 0, w: 6, h: 3 });
      expect(r.map((x) => x.layout)).toEqual(before.map((x) => x.layout));
    });

    it('dropping it far down moves it up until no gap is left', () => {
      const r = placeWidget([w('a', 0, 0, 6, 3), w('b', 6, 0, 6, 3)], 'a', {
        x: 0,
        y: 40,
        w: 6,
        h: 3,
      });
      expect(placeOf(r, 'a')?.y).toBe(0);
    });

    it('outside the grid, it stays at the edge', () => {
      const r = placeWidget([w('a', 0, 0, 6, 3)], 'a', { x: 9, y: -3, w: 6, h: 3 });
      expect(placeOf(r, 'a')).toEqual({ x: 6, y: 0, w: 6, h: 3 });
    });

    it('anywhere in the grid, the layout is valid', () => {
      const before = [
        w('n1', 0, 0, 3, 2, 'number'),
        w('n2', 3, 0, 3, 2, 'number'),
        w('n3', 6, 0, 3, 2, 'number'),
        w('n4', 9, 0, 3, 2, 'number'),
        w('l', 0, 2, 8, 4),
        w('r', 8, 2, 4, 4, 'ranking'),
        w('h', 0, 6, 6, 4, 'heatmap'),
      ];
      for (const id of ['n2', 'l', 'h', 'r']) {
        for (let x = 0; x < 12; x += 1) {
          for (let y = 0; y < 12; y += 1) {
            const moved = before.find((a) => a.id === id)?.layout;
            if (!moved) throw new Error('no widget');
            assertValid(placeWidget(before, id, { ...moved, x, y }));
          }
        }
      }
    });
  });

  describe('resizing', () => {
    it('pushes what is below', () => {
      const r = placeWidget(
        [w('a', 0, 0, 6, 3), w('b', 0, 3, 6, 3)],
        'a',
        { x: 0, y: 0, w: 6, h: 6 },
        'resize',
      );
      expect(placeOf(r, 'b')?.y).toBe(6);
      expect(gridHeight(r)).toBe(9);
      assertValid(r);
    });

    it('widening over the one beside moves it down (does not swap it)', () => {
      const r = placeWidget(
        [w('a', 0, 0, 6, 3), w('b', 6, 0, 6, 3)],
        'a',
        { x: 0, y: 0, w: 8, h: 3 },
        'resize',
      );
      expect(placeOf(r, 'a')).toEqual({ x: 0, y: 0, w: 8, h: 3 });
      expect(placeOf(r, 'b')).toEqual({ x: 6, y: 3, w: 6, h: 3 });
      assertValid(r);
    });

    it('does not go below its chart minimum size nor beyond the grid width', () => {
      const heatmap = placeWidget(
        [w('h', 0, 0, 6, 4, 'heatmap')],
        'h',
        { x: 0, y: 0, w: 2, h: 1 },
        'resize',
      );
      expect(placeOf(heatmap, 'h')).toEqual({ x: 0, y: 0, w: 6, h: 4 });
      const wide = placeWidget([w('a', 4, 0, 6, 3)], 'a', { x: 4, y: 0, w: 20, h: 3 }, 'resize');
      expect(placeOf(wide, 'a')).toEqual({ x: 0, y: 0, w: 12, h: 3 });
    });

    it('shrinking lets what is below move up', () => {
      const r = placeWidget(
        [w('a', 0, 0, 6, 6), w('b', 0, 6, 6, 3)],
        'a',
        { x: 0, y: 0, w: 6, h: 3 },
        'resize',
      );
      expect(placeOf(r, 'b')?.y).toBe(3);
    });
  });

  describe('with the keyboard', () => {
    it('moving one down over a taller one puts it below in a single key press', () => {
      const before = [w('a', 0, 0, 6, 3), w('b', 0, 3, 6, 4)];
      const r = keyboardStep(before, 'a', { dx: 0, dy: 1 }, 'move');
      expect(placeOf(r, 'b')?.y).toBe(0);
      expect(placeOf(r, 'a')?.y).toBe(4);
      assertValid(r);
    });

    it('moving up puts it above the one on top', () => {
      const before = [w('a', 0, 0, 6, 3), w('b', 0, 3, 6, 4)];
      const r = keyboardStep(before, 'b', { dx: 0, dy: -1 }, 'move');
      expect(placeOf(r, 'b')?.y).toBe(0);
      expect(placeOf(r, 'a')?.y).toBe(4);
    });

    it('to one side, one column; against the edge, nothing', () => {
      const before = [w('a', 0, 0, 6, 3)];
      expect(placeOf(keyboardStep(before, 'a', { dx: 1, dy: 0 }, 'move'), 'a')?.x).toBe(1);
      expect(placeOf(keyboardStep(before, 'a', { dx: -1, dy: 0 }, 'move'), 'a')?.x).toBe(0);
    });

    it('at the very bottom, moving down does nothing', () => {
      const before = [w('a', 0, 0, 6, 3), w('b', 0, 3, 6, 3)];
      expect(keyboardStep(before, 'b', { dx: 0, dy: 1 }, 'move').map((x) => x.layout)).toEqual(
        before.map((x) => x.layout),
      );
    });

    it('Shift changes the size one by one, with its minimum', () => {
      const before = [w('a', 0, 0, 3, 3)];
      expect(placeOf(keyboardStep(before, 'a', { dx: 1, dy: 0 }, 'resize'), 'a')?.w).toBe(4);
      expect(placeOf(keyboardStep(before, 'a', { dx: -1, dy: 0 }, 'resize'), 'a')?.w).toBe(3);
    });
  });

  it('on mobile they are read in order: top to bottom and left to right', () => {
    expect(
      inReadingOrder([w('c', 0, 3, 12, 3), w('b', 6, 0, 6, 3), w('a', 0, 0, 6, 3)]).map(
        (x) => x.id,
      ),
    ).toEqual(['a', 'b', 'c']);
  });

  it('a new one goes at the very bottom', () => {
    expect(freeSlot([w('a', 0, 0, 6, 3), w('b', 6, 0, 6, 5)], 4, 3)).toEqual({
      x: 0,
      y: 5,
      w: 4,
      h: 3,
    });
  });
});
