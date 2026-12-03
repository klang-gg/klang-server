import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

/**
 * Joins classes and **lets the last one win**.
 *
 * The difference from a `join(' ')` is the one between a component system and a pile
 * of `div`s. Concatenating, `cn('bg-surface-overlay', 'bg-accent')` leaves both classes
 * on and the winner is decided by the order in which Tailwind wrote them in the sheet,
 * not by the caller: passing `className` to tweak a component worked sometimes and
 * sometimes not, with no apparent logic. `twMerge` understands that both are the same
 * property and keeps the last one.
 */
export function cn(...values: ClassValue[]): string {
  return twMerge(clsx(values));
}
