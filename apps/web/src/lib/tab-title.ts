/**
 * The number in the tab's title: "(3) Klang" (18 October 2026). It's the same thing the
 * desktop badge counts (`pendingAttention`): unread mentions and private messages, what asks
 * you to come back, and not every message of every channel.
 *
 * It lives outside React, with a store subscription that only touches `document.title` when
 * the number changes: nothing repaints because of this. In the desktop app it isn't set: the
 * number goes on the taskbar or the Dock, and the window title stays "Klang".
 */
import { pendingAttention, useGatewayStore } from '@klang/client/gateway-store';
import { platform } from '@klang/shared';

const NAME = 'Klang';

export function titleWithPending(pending: number): string {
  return pending > 0 ? `(${String(pending)}) ${NAME}` : NAME;
}

let following = false;

/** Starts carrying the number into the title. Once per page. */
export function followTabTitle(): void {
  if (following || platform.isDesktop()) return;
  following = true;
  let shown = -1;
  const set = (pending: number): void => {
    if (pending === shown) return;
    shown = pending;
    document.title = titleWithPending(pending);
  };
  set(pendingAttention(useGatewayStore.getState()));
  useGatewayStore.subscribe((state) => {
    set(pendingAttention(state));
  });
}
