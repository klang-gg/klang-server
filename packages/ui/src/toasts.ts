/**
 * Floating toasts (docs/08, toasts): "ID copied", "Couldn’t copy. Try again." A phrase that
 * confirms something that leaves no other visible trace, and goes away on its own.
 *
 * A minimal store, without React, so anyone can call it (a menu that has already closed, a
 * mutation that failed) and so it can be tested with fake timers. `<Avisos />` paints it.
 */

export type ToastKind = 'success' | 'error';

export interface Toast {
  readonly id: number;
  readonly text: string;
  readonly kind: ToastKind;
  /** It's leaving: the component fades it out and the store removes it when done. */
  readonly leaving: boolean;
}

/** How long it stays on screen: just enough to read two or three words at a glance. */
export const TOAST_DURATION = 2500;
/** How long it takes to leave (the exit, faster than the entrance: docs/08). */
export const TOAST_EXIT = 140;
/** More than three at once can't be read anymore: the oldest one goes. */
export const MAX_TOASTS = 3;

export interface Timer {
  readonly set: (run: () => void, ms: number) => unknown;
  readonly clear: (id: unknown) => void;
}

const browserTimer: Timer = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (id) => {
    clearTimeout(id as ReturnType<typeof setTimeout>);
  },
};

export interface ToastStore {
  /** Shows a toast. The same text again, while it's visible, only renews its time. */
  readonly show: (text: string, options?: { readonly kind?: ToastKind }) => void;
  /** What there is now, from oldest to newest. The same list while it doesn't change. */
  readonly list: () => readonly Toast[];
  readonly subscribe: (listener: () => void) => () => void;
}

export function createToasts({
  duration = TOAST_DURATION,
  exit = TOAST_EXIT,
  max = MAX_TOASTS,
  timer = browserTimer,
}: {
  readonly duration?: number;
  readonly exit?: number;
  readonly max?: number;
  readonly timer?: Timer;
} = {}): ToastStore {
  let toasts: readonly Toast[] = [];
  let nextId = 1;
  const listeners = new Set<() => void>();
  const clocks = new Map<number, unknown>();

  const change = (next: readonly Toast[]): void => {
    toasts = next;
    for (const listener of listeners) listener();
  };

  const schedule = (id: number, ms: number, run: () => void): void => {
    const previous = clocks.get(id);
    if (previous !== undefined) timer.clear(previous);
    clocks.set(
      id,
      timer.set(() => {
        clocks.delete(id);
        run();
      }, ms),
    );
  };

  const remove = (id: number): void => {
    const clock = clocks.get(id);
    if (clock !== undefined) timer.clear(clock);
    clocks.delete(id);
    change(toasts.filter((toast) => toast.id !== id));
  };

  const leave = (id: number): void => {
    if (!toasts.some((toast) => toast.id === id && !toast.leaving)) return;
    change(toasts.map((toast) => (toast.id === id ? { ...toast, leaving: true } : toast)));
    schedule(id, exit, () => {
      remove(id);
    });
  };

  return {
    show(text, { kind = 'success' } = {}) {
      // The same toast in a row (copying twice) doesn't stack: the existing one stays, with
      // its time renewed, and if it was leaving, it comes back.
      const same = toasts.find((toast) => toast.text === text && toast.kind === kind);
      if (same) {
        if (same.leaving) {
          change(
            toasts.map((toast) => (toast.id === same.id ? { ...toast, leaving: false } : toast)),
          );
        }
        schedule(same.id, duration, () => {
          leave(same.id);
        });
        return;
      }

      const id = nextId++;
      let next = [...toasts, { id, text, kind, leaving: false }];
      // The extra ones go at once: the one arriving is newer and says more.
      while (next.length > max) {
        const oldest = next[0];
        if (!oldest) break;
        const clock = clocks.get(oldest.id);
        if (clock !== undefined) timer.clear(clock);
        clocks.delete(oldest.id);
        next = next.slice(1);
      }
      change(next);
      schedule(id, duration, () => {
        leave(id);
      });
    },
    list: () => toasts,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** The app's: one for all of it, which is what `<Avisos />` paints. */
export const toasts = createToasts();

/** `avisar('ID copiado')`; a failure, with `{ tipo: 'error' }`. */
export function showToast(text: string, options?: { readonly kind?: ToastKind }): void {
  toasts.show(text, options);
}
