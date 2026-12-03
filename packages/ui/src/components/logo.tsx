import { cn } from '../cn.js';

/**
 * Klang's "K" (assets/logo-k.svg), in its violet. No background: it sits on the frame.
 * It's the brand, not an interface icon: it doesn't take the accent nor change with the theme.
 */
export function Logo({ className }: { readonly className?: string }) {
  return (
    <svg
      viewBox="330 330 594 594"
      aria-hidden="true"
      className={cn('shrink-0', className)}
      fill="#5F5FFC"
    >
      <rect x="427" y="400" width="130" height="435" rx="65" />
      <path d="M713.3 408.3 A66 66 0 0 1 806.7 501.7 L713 595.4 Q693.4 615 668 615 L625 615 Q580 615 580 575 L580 560 Q580 541.6 598 523.6 Z" />
      <path
        transform="matrix(1 0 0 -1 0 1253)"
        d="M713.3 408.3 A66 66 0 0 1 806.7 501.7 L713 595.4 Q693.4 615 668 615 L625 615 Q580 615 580 575 L580 560 Q580 541.6 598 523.6 Z"
      />
    </svg>
  );
}
