import { Check, CircleAlert } from 'lucide-react';
import { useSyncExternalStore } from 'react';

import { cn } from '../cn.js';
import { toasts as appToasts, type ToastStore } from '../toasts.js';

/**
 * Where the floating toasts appear (docs/08, toasts): a stack at the bottom centre, above
 * the composer and not over it, that can't be clicked (what's below keeps receiving the
 * pointer) and that is read aloud without taking focus (`aria-live`).
 *
 * Mounted once, at the root. The region is always there, empty or not: a screen reader
 * only announces what changes inside a region that already existed. And since it carries
 * `aria-live`, an open dialog doesn't hide it (Radix leaves those regions out when hiding
 * the rest of the page).
 */
export function Toasts({ store = appToasts }: { readonly store?: ToastStore }) {
  const list = useSyncExternalStore(store.subscribe, store.list, store.list);

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed inset-x-0 bottom-[calc(6rem+env(safe-area-inset-bottom))] z-[70] flex flex-col items-center gap-2 px-4"
    >
      {list.map((toast) => (
        <div
          key={toast.id}
          data-toast-kind={toast.kind}
          data-still-icons
          className={cn(
            'flex min-h-9 max-w-full items-center gap-2 rounded-card bg-surface-overlay py-2 pl-3 pr-4 text-base font-medium text-primary shadow-overlay',
            toast.leaving
              ? 'animate-[fade-out_140ms_var(--ease-out)_forwards]'
              : 'animate-[toast-in_180ms_var(--ease-out)]',
          )}
        >
          {toast.kind === 'error' ? (
            <CircleAlert aria-hidden="true" className="size-4 shrink-0 text-danger-text" />
          ) : (
            <Check aria-hidden="true" className="size-4 shrink-0 text-success" />
          )}
          <span className="min-w-0 text-pretty">{toast.text}</span>
        </div>
      ))}
    </div>
  );
}
