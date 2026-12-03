/**
 * Dragging someone from one voice channel to another, like in Discord (docs/05, drag to
 * move). It's another way to do the right-click "Move to": the same request
 * (`moderateVoice`) and the same rules, which the server checks again.
 *
 * With pointer events and no dependencies. Not with native HTML drag and drop: each person's
 * row is the trigger of their menu (Radix), which cancels the `pointerdown` so it doesn't open
 * on left click, and that stops the browser from starting a native drag. It doesn't clash with
 * channel reordering either (`@dnd-kit`): the people list stops the `pointerdown` before it
 * reaches the channel's row.
 *
 * Each voice channel in the list carries its mark (`data-voice-drop`, with the server and
 * whether I can move people there); while dragging, we check which channel is under the
 * pointer and, if it's valid, highlight it. Escape cancels.
 */
import { canMoveTo, type ServerChannel } from '@klang/shared';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { create } from 'zustand';

import { moderateVoice } from '../lib/voice.js';

export interface VoiceDrag {
  readonly guildId: string;
  readonly userId: string;
  /** The channel they're in: dropping them there does nothing. */
  readonly fromChannelId: string;
}

/** Who is being dragged right now and which channel they're over. */
const useDragStore = create<{
  readonly current: VoiceDrag | null;
  readonly over: string | null;
}>(() => ({ current: null, over: null }));

/** How far the pointer has to move for a click to become a drag. */
const THRESHOLD_PX = 5;

/**
 * Whether someone can be dropped on a channel: another voice channel of the same server in
 * which the dragger can move people and join themselves (`canMoveTo`). If the person can't
 * join there, or ranks above, the server says so on drop.
 */
export function canDropOn(
  drag: VoiceDrag | null,
  guildId: string,
  channel: Pick<ServerChannel, 'id' | 'type' | 'permissions'>,
): drag is VoiceDrag {
  return (
    drag !== null &&
    drag.guildId === guildId &&
    channel.type === 'voice' &&
    channel.id !== drag.fromChannelId &&
    canMoveTo(BigInt(channel.permissions))
  );
}

/** A copy of the row that follows the pointer while dragging. */
function ghostOf(row: HTMLElement): HTMLElement {
  const box = row.getBoundingClientRect();
  const copy = row.cloneNode(true) as HTMLElement;
  copy.removeAttribute('id');
  copy.setAttribute('aria-hidden', 'true');
  copy.className = `${row.className} pointer-events-none fixed left-0 top-0 z-50 bg-surface-overlay opacity-90 shadow-overlay`;
  copy.style.width = `${String(box.width)}px`;
  document.body.appendChild(copy);
  return copy;
}

/**
 * (Maybe) starts dragging someone from their row, on its `pointerdown`. Until the pointer
 * moves a few pixels it's a normal click (their profile); from there on, a drag, and the
 * click that arrives on release is discarded.
 */
export function startVoiceDrag(source: VoiceDrag | null, start: ReactPointerEvent<HTMLElement>) {
  if (source === null || start.button !== 0) return;
  const row = start.currentTarget;
  const x0 = start.clientX;
  const y0 = start.clientY;
  let ghost: HTMLElement | null = null;

  const place = (x: number, y: number): void => {
    if (ghost) ghost.style.transform = `translate(${String(x + 8)}px, ${String(y + 8)}px)`;
  };

  const onMove = (event: PointerEvent): void => {
    if (!ghost) {
      if (Math.hypot(event.clientX - x0, event.clientY - y0) < THRESHOLD_PX) return;
      ghost = ghostOf(row);
      document.documentElement.dataset['draggingVoice'] = '';
      useDragStore.setState({ current: source, over: null });
    }
    place(event.clientX, event.clientY);
    const over = channelUnder(event.clientX, event.clientY);
    if (useDragStore.getState().over !== over) useDragStore.setState({ over });
  };

  /** The channel under that point where whoever I'm dragging can be dropped, or `null`. */
  const channelUnder = (x: number, y: number): string | null => {
    const target = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-voice-drop]');
    if (!target) return null;
    const id = target.dataset['voiceDrop'] ?? null;
    const valid =
      target.dataset['guild'] === source.guildId &&
      id !== source.fromChannelId &&
      target.dataset['canMove'] !== undefined;
    return valid ? id : null;
  };

  const finish = (dropping: boolean): void => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onDrop);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('keydown', onKey, true);
    if (!ghost) return;
    ghost.remove();
    delete document.documentElement.dataset['draggingVoice'];
    const { over } = useDragStore.getState();
    useDragStore.setState({ current: null, over: null });
    // The click that follows the drop isn't a click: it doesn't open anyone's profile.
    // That click arrives right after the `pointerup`, before any timer: if it doesn't arrive
    // (dropped outside the row), the next real click isn't lost.
    const swallowClick = (event: MouseEvent): void => {
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener('click', swallowClick, true);
    setTimeout(() => {
      window.removeEventListener('click', swallowClick, true);
    }, 0);
    if (dropping && over !== null) {
      void moderateVoice(source.guildId, source.userId, { channelId: over });
    }
  };
  const onDrop = (event: PointerEvent): void => {
    // Where it's dropped wins, even if the last movement wasn't read.
    if (ghost) useDragStore.setState({ over: channelUnder(event.clientX, event.clientY) });
    finish(true);
  };
  const onCancel = (): void => {
    finish(false);
  };
  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    finish(false);
  };

  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onDrop);
  window.addEventListener('pointercancel', onCancel);
  window.addEventListener('keydown', onKey, true);
}

/**
 * A voice channel where someone can be dropped: `highlighted` while hovering over it with
 * someone who can be moved there, and the props for its container (its mark, with the server
 * and whether I can move people there).
 */
export function useVoiceDropTarget(guildId: string, channel: ServerChannel) {
  const highlighted = useDragStore(
    (state) => state.over === channel.id && canDropOn(state.current, guildId, channel),
  );
  return {
    highlighted,
    props: {
      'data-voice-drop': channel.id,
      'data-guild': guildId,
      'data-can-move': canMoveTo(BigInt(channel.permissions)) ? '' : undefined,
    },
  };
}
