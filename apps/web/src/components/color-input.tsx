/**
 * The system colour picker (`<input type="color">`) with two moments: while dragging
 * (`onPreview`, on every step) and when it closes (`onCommit`, once). React only gives the
 * first one (its `onChange` is the browser's `input`), so the second one is listened to by
 * hand: it's the one that saves, and saving on every step would be dozens of requests.
 */
import { useEffect, useRef, type CSSProperties } from 'react';

/**
 * How far a slider with the `slider` class (theme.css) has travelled, to paint that part
 * of the track in the accent. It lives here, with the other appearance control.
 */
export function sliderFill(value: number, min: number, max: number): CSSProperties {
  const filled = max === min ? 0 : ((value - min) / (max - min)) * 100;
  return { '--fill': `${String(filled)}%` } as CSSProperties;
}

export function ColorInput({
  value,
  label,
  onPreview,
  onCommit,
  className,
}: {
  readonly value: string;
  readonly label: string;
  readonly onPreview: (color: string) => void;
  readonly onCommit: (color: string) => void;
  readonly className?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const commit = useRef(onCommit);

  useEffect(() => {
    commit.current = onCommit;
  }, [onCommit]);

  useEffect(() => {
    const element = input.current;
    if (!element) return;
    const onClose = (): void => {
      commit.current(element.value);
    };
    element.addEventListener('change', onClose);
    return () => {
      element.removeEventListener('change', onClose);
    };
  }, []);

  return (
    <input
      ref={input}
      type="color"
      aria-label={label}
      value={value}
      onChange={(event) => {
        onPreview(event.target.value);
      }}
      className={className}
    />
  );
}
