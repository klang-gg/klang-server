import { useMemo } from 'react';

import { cn } from '../cn.js';
import { encodeQr } from '../qr.js';

/** Quiet zone of light modules around it: the standard asks for four to read it well. */
const QUIET_ZONE = 4;

/**
 * A QR code in SVG: a single `path`, sharp at any size and with no image to load (the CSP
 * doesn't have to open anything, docs/09).
 *
 * Always dark on light, also in the dark theme: some readers can't read an inverted QR.
 * That's why the background is white and not a theme surface.
 */
export function QrCode({
  value,
  label,
  className,
}: {
  readonly value: string;
  /** What the screen reader says: the QR itself can't be read aloud. */
  readonly label: string;
  readonly className?: string;
}) {
  const { size, d } = useMemo(() => {
    const qr = encodeQr(value);
    let path = '';
    qr.modules.forEach((row, y) => {
      row.forEach((dark, x) => {
        if (dark) path += `M${String(x + QUIET_ZONE)} ${String(y + QUIET_ZONE)}h1v1h-1z`;
      });
    });
    return { size: qr.size + QUIET_ZONE * 2, d: path };
  }, [value]);

  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${String(size)} ${String(size)}`}
      shapeRendering="crispEdges"
      className={cn('rounded-ui bg-white text-black', className)}
    >
      <path d={d} fill="currentColor" />
    </svg>
  );
}
