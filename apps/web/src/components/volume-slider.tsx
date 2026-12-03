import { cn } from '@klang/ui';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { useVoice } from '../lib/voice.js';
import { snapToHundred, VOLUME_STEP, MAX_VOLUME, NORMAL_VOLUME } from '../lib/volume.js';

import { sliderFill } from './color-input.js';

const SLIDER_KEYS = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

/**
 * The volume slider for a person or for their screen's sound: from 0 to 500 % where going
 * past 100 is allowed (docs/05, per-person volume), and from 0 to 100 where not.
 * 100 % has a mark, snaps when dragging with the mouse (from 90 to 110 it stays at 100) and a
 * double click goes back to it. The keys move in steps of 5, without snapping.
 */
export function VolumeSlider({
  id,
  label,
  value,
  onChange,
  className,
  onDark = false,
}: {
  readonly id?: string;
  /** If no `<label>` names it. */
  readonly label?: string;
  readonly value: number;
  readonly onChange: (percent: number) => void;
  readonly className?: string;
  /** In a screen's viewer, over black: the mark, in white. */
  readonly onDark?: boolean;
}) {
  const { t } = useTranslation('voice');
  const boost = useVoice((s) => s.boostAvailable);
  const max = boost ? MAX_VOLUME : NORMAL_VOLUME;
  // Whether it's being dragged with the pointer: only then does 100 % snap. With the arrows,
  // every step counts (from 100, the arrow has to reach 95 and 105).
  const dragging = useRef(false);
  const shown = Math.min(value, max);
  return (
    <div className={cn('relative flex items-center', className)}>
      {max > NORMAL_VOLUME ? (
        // The 100 % mark: a notch peeking above and below the track (it goes before the
        // `<input>`, which paints the track and the thumb on top), where the centre of the
        // thumb falls at 100. The thumb is 16 px and its centre goes from 8 px to 8 px from
        // the end (`.slider`, theme.css).
        <span
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute top-1 left-[calc(8px+(100%-16px)*0.2)] h-3 w-0.5 -translate-x-1/2 rounded-full',
            onDark ? 'bg-white/60' : 'bg-muted',
          )}
        />
      ) : null}
      <input
        id={id}
        type="range"
        min={0}
        max={max}
        step={VOLUME_STEP}
        value={shown}
        aria-label={label}
        aria-valuetext={t('volume.percentage', { value: shown })}
        title={max > NORMAL_VOLUME ? t('volume.resetTo100') : undefined}
        // The menu uses the arrows to move between options: here they belong to the control.
        // Only those: Escape and Tab must still reach the menu, or it couldn't be closed.
        onKeyDown={(event) => {
          dragging.current = false;
          if (SLIDER_KEYS.has(event.key)) event.stopPropagation();
        }}
        onPointerDown={() => {
          dragging.current = true;
        }}
        onPointerUp={() => {
          dragging.current = false;
        }}
        onPointerCancel={() => {
          dragging.current = false;
        }}
        onDoubleClick={() => {
          onChange(NORMAL_VOLUME);
        }}
        onChange={(event) => {
          const next = Number(event.target.value);
          onChange(dragging.current && max > NORMAL_VOLUME ? snapToHundred(next) : next);
        }}
        style={sliderFill(shown, 0, max)}
        // The interface's slider (theme.css), like the appearance ones.
        className="slider relative w-full"
      />
    </div>
  );
}
