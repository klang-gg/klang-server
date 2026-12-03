import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_TOASTS, TOAST_DURATION, TOAST_EXIT, createToasts } from './toasts.js';

describe('floating toasts', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const texts = (store: ReturnType<typeof createToasts>) => store.list().map((toast) => toast.text);

  it('appears, fades out when its time is up and disappears', () => {
    const store = createToasts();
    store.show('ID copiado');
    expect(store.list()).toMatchObject([{ text: 'ID copiado', kind: 'success', leaving: false }]);

    vi.advanceTimersByTime(TOAST_DURATION - 1);
    expect(store.list()[0]?.leaving).toBe(false);
    vi.advanceTimersByTime(1);
    expect(store.list()[0]?.leaving).toBe(true);
    vi.advanceTimersByTime(TOAST_EXIT);
    expect(store.list()).toEqual([]);
  });

  it('the same toast in a row does not stack: it renews its time', () => {
    const store = createToasts();
    store.show('ID copiado');
    vi.advanceTimersByTime(2000);
    store.show('ID copiado');
    expect(store.list()).toHaveLength(1);

    // It counts again from the second one.
    vi.advanceTimersByTime(TOAST_DURATION - 1);
    expect(store.list()[0]?.leaving).toBe(false);
    vi.advanceTimersByTime(1);
    expect(store.list()[0]?.leaving).toBe(true);
  });

  it('if it was leaving, it comes back', () => {
    const store = createToasts();
    store.show('Enlace copiado');
    vi.advanceTimersByTime(TOAST_DURATION + TOAST_EXIT / 2);
    expect(store.list()[0]?.leaving).toBe(true);

    store.show('Enlace copiado');
    expect(store.list()).toMatchObject([{ text: 'Enlace copiado', leaving: false }]);
    // The exit that was under way no longer removes it.
    vi.advanceTimersByTime(TOAST_EXIT);
    expect(store.list()).toHaveLength(1);
  });

  it('the same text as an error is another toast', () => {
    const store = createToasts();
    store.show('Copiar');
    store.show('Copiar', { kind: 'error' });
    expect(store.list().map((toast) => toast.kind)).toEqual(['success', 'error']);
  });

  it('at most three at once: the oldest goes', () => {
    const store = createToasts();
    for (const text of ['uno', 'dos', 'tres', 'cuatro']) store.show(text);
    expect(MAX_TOASTS).toBe(3);
    expect(texts(store)).toEqual(['dos', 'tres', 'cuatro']);
    // The clock of the one that left leaves nothing hanging.
    vi.runAllTimers();
    expect(store.list()).toEqual([]);
  });

  it('notifies listeners, and the list keeps its identity while it does not change', () => {
    const store = createToasts();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    const before = store.list();
    expect(store.list()).toBe(before);

    store.show('Hecho');
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    store.show('Otro');
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
