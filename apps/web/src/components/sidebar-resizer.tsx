/**
 * The handle on the channel column's edge (lib/sidebar-width.ts): dragging it changes the
 * column's width, double-clicking it goes back to the usual one, and with the keyboard the
 * arrows move it (Home and End, to the limits). Only on wide screens: on a phone the column
 * takes the whole screen.
 *
 * While dragging only the CSS variable changes: neither this component nor the lists repaint
 * on each pixel. The width is saved on letting go.
 */
import { cn } from '@klang/ui';
import { useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';

import {
  SIDEBAR_DEFAULT,
  SIDEBAR_MAX,
  SIDEBAR_MIN,
  applySidebarWidth,
  clampSidebarWidth,
  saveSidebarWidth,
  savedSidebarWidth,
} from '../lib/sidebar-width.js';

/** What an arrow moves it; with Shift, three times as much. */
const STEP = 16;

/**
 * The column's real width, measured: its box is the handle's parent. Dragging starts from what
 * is seen and not from what was remembered, so it can't jump if something else changed it.
 */
function measured(handle: HTMLElement, fallback: number): number {
  const width = handle.parentElement?.getBoundingClientRect().width;
  return width === undefined || width === 0 ? fallback : clampSidebarWidth(width);
}

export function SidebarResizer() {
  const { t } = useTranslation('common');
  const [width, setWidth] = useState(savedSidebarWidth);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ startX: number; startWidth: number; current: number } | null>(null);

  const commit = (next: number): void => {
    const clamped = clampSidebarWidth(next);
    saveSidebarWidth(clamped);
    setWidth(clamped);
  };

  const end = (): void => {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    setDragging(false);
    document.body.style.removeProperty('cursor');
    document.body.style.removeProperty('user-select');
    commit(current.current);
  };

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={t('sidebar.resize')}
      aria-valuemin={SIDEBAR_MIN}
      aria-valuemax={SIDEBAR_MAX}
      aria-valuenow={width}
      tabIndex={0}
      data-sidebar-resizer=""
      className="group/resizer absolute inset-y-0 -right-1 z-10 hidden w-2 cursor-col-resize outline-none md:block"
      onPointerDown={(event: PointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        const from = measured(event.currentTarget, width);
        drag.current = { startX: event.clientX, startWidth: from, current: from };
        setDragging(true);
        // The resize cursor everywhere, and no text selected, while it's being dragged.
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';
      }}
      onPointerMove={(event: PointerEvent<HTMLDivElement>) => {
        const current = drag.current;
        if (!current) return;
        const next = clampSidebarWidth(current.startWidth + event.clientX - current.startX);
        if (next === current.current) return;
        current.current = next;
        applySidebarWidth(next);
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onDoubleClick={() => {
        commit(SIDEBAR_DEFAULT);
      }}
      onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
        const step = event.shiftKey ? STEP * 3 : STEP;
        const from = measured(event.currentTarget, width);
        const next =
          event.key === 'ArrowLeft'
            ? from - step
            : event.key === 'ArrowRight'
              ? from + step
              : event.key === 'Home'
                ? SIDEBAR_MIN
                : event.key === 'End'
                  ? SIDEBAR_MAX
                  : null;
        if (next === null) return;
        event.preventDefault();
        commit(next);
      }}
    >
      {/* The line that shows it: on hover, while dragging and with the keyboard's focus. */}
      <span
        aria-hidden="true"
        className={cn(
          'absolute inset-y-2 left-1/2 w-0.5 -translate-x-1/2 rounded-full bg-accent opacity-0 transition-opacity duration-150',
          'group-hover/resizer:opacity-60 group-focus-visible/resizer:opacity-100',
          dragging && 'opacity-100',
        )}
      />
    </div>
  );
}
