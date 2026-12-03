/**
 * Whether the screen is wide (`md`, 768 px, as in Tailwind): what changes shape and not
 * just style between mobile and computer, like the reports inbox (on mobile, the queue and
 * the report separately). The rest goes with `md:` classes.
 */
import { useSyncExternalStore } from 'react';

const WIDE = '(min-width: 768px)';

function subscribe(notify: () => void): () => void {
  const query = window.matchMedia(WIDE);
  query.addEventListener('change', notify);
  return () => {
    query.removeEventListener('change', notify);
  };
}

export function useWideScreen(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(WIDE).matches,
    () => true,
  );
}
