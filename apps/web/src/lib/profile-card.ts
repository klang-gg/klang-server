/**
 * The profile card (October 2026, as in Discord and Fluxer): clicking
 * someone in a message, a mention, the member list or voice opens a small card next to what
 * was clicked, not the whole profile. The full profile is one click away from it, and it's
 * what opens from a menu or on a narrow screen.
 *
 * A single card for the whole app (`ActiveProfileCard`, in the frame): whoever opens it
 * says whose it is, where to anchor it, which server (for their roles and nickname) and how to
 * open the full profile, which is still theirs.
 */
import type { PublicUser } from '@klang/shared';
import { useRouter } from '@tanstack/react-router';
import { useCallback } from 'react';
import { create } from 'zustand';

/**
 * See someone's profile. With `anchor` (what was clicked), the card next to it; without it
 * (from a menu, a list in a dialog), the full profile.
 */
export type OpenProfile = (user: PublicUser, anchor?: HTMLElement) => void;

export interface OpenProfileCard {
  readonly user: PublicUser;
  readonly anchor: HTMLElement;
  readonly guildId: string | null;
  readonly openFull: () => void;
  /** Where it was opened: when going to another page it stops showing, without an effect that closes it. */
  readonly route: string;
}

export const useProfileCard = create<{ readonly open: OpenProfileCard | null }>(() => ({
  open: null,
}));

export const closeProfileCard = (): void => {
  useProfileCard.setState({ open: null });
};

/** The subscription that closes the open card on going to another page, if there's one. */
let stopWatchingNavigation: (() => void) | null = null;

/** When narrow (the phone) the card has nowhere to go: the full profile. */
const MIN_WIDTH = '(min-width: 48rem)';

function cardFits(): boolean {
  return typeof window !== 'undefined' && window.matchMedia(MIN_WIDTH).matches;
}

/**
 * The `OpenProfile` of whoever is in charge of the full profile: with an anchor and room, the
 * card; otherwise, their full profile, as always.
 */
export function useOpenProfile(
  openFull: (user: PublicUser) => void,
  guildId?: string | null,
): OpenProfile {
  // Without subscribing to the route: it's only read when opening.
  const router = useRouter();
  return useCallback(
    (user, anchor) => {
      if (!anchor || !cardFits()) {
        openFull(user);
        return;
      }
      // Clicking the same person again in the same place closes the card, as in Discord. That
      // click doesn't count as "outside" (the card lets it through), so it gets here.
      const previous = useProfileCard.getState().open;
      if (previous?.user.id === user.id && previous.anchor === anchor) {
        closeProfileCard();
        return;
      }
      const card: OpenProfileCard = {
        user,
        anchor,
        guildId: guildId ?? null,
        openFull: () => {
          openFull(user);
        },
        route: router.state.location.pathname,
      };
      useProfileCard.setState({ open: card });
      // Going to another page closes it for good. Only hiding it brought it back on returning,
      // in the top left corner: what had been clicked was no longer on the page.
      stopWatchingNavigation?.();
      stopWatchingNavigation = router.subscribe('onBeforeNavigate', (event) => {
        if (!event.pathChanged) return;
        stopWatchingNavigation?.();
        stopWatchingNavigation = null;
        if (useProfileCard.getState().open === card) closeProfileCard();
      });
    },
    [openFull, guildId, router],
  );
}
