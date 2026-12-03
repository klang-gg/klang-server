/**
 * Who sees your status (Klang 0.0.28, R6; docs/02, "Perfil y privacidad",
 * `user_settings.presence_audience`; docs/03, who sees your status).
 *
 * Whoever doesn't see you gets you `offline`, without a game and without a custom status. Two
 * ways of asking the same thing, both pure:
 * - **per viewer** (`isPresenceVisibleTo`), for what is built per person anyway: the `READY`, a
 *   profile, a `GUILD_MEMBERS_CHUNK` page;
 * - **per path** (`isPresenceVisibleOnPath`), for the fanout, which never filters per person
 *   (docs/01, "El reparto"): a presence goes once to each guild's channel and once to each
 *   friend's, and each of those is serialised once. The client keeps one presence per path and
 *   shows the most visible (`@klang/protocol`, `mostVisiblePresence`).
 *
 * They agree: a viewer sees you per person exactly when some path they're on shows you (the
 * tests check it for every combination).
 */
import { z } from 'zod';

/** Settings › Privacy › "Who can see your status". The order is the settings screen's. */
export const PRESENCE_AUDIENCES = ['everyone', 'friends', 'mutual_servers'] as const;
export const presenceAudienceSchema = z.enum(PRESENCE_AUDIENCES);
export type PresenceAudience = z.infer<typeof presenceAudienceSchema>;

/** What someone who hasn't touched the setting has: everyone, as before 0.0.28. */
export const DEFAULT_PRESENCE_AUDIENCE: PresenceAudience = 'everyone';

/** What the viewer is to the person whose presence it is. */
export interface PresenceViewer {
  /** It's the person themselves: they always see their own (their chosen status, docs/03). */
  readonly self: boolean;
  readonly friends: boolean;
  /** They share a guild of type `server` (not a DM or a group). */
  readonly sharesServer: boolean;
}

/** Whether `viewer` sees the presence (status, game and custom status) of someone with `audience`. */
export function isPresenceVisibleTo(audience: PresenceAudience, viewer: PresenceViewer): boolean {
  if (viewer.self) return true;
  switch (audience) {
    case 'everyone':
      return true;
    case 'friends':
      return viewer.friends;
    case 'mutual_servers':
      return viewer.sharesServer;
  }
}

/**
 * The paths a presence travels (docs/03): the channel of each guild the person is in (a
 * `server`, a `dm` or a `group`) and the channel of each friend (`friend`). The person's own
 * channel isn't a path: it carries their chosen status, always.
 */
export type PresencePathKind = 'server' | 'dm' | 'group' | 'friend';

/**
 * Whether what goes through a path carries the real presence or `offline`:
 * - `everyone`: every path, as before 0.0.28;
 * - `friends`: only the friends' channels; every guild gets `offline`;
 * - `mutual_servers`: only the servers' channels; DMs, groups and friends get `offline`.
 */
export function isPresenceVisibleOnPath(
  audience: PresenceAudience,
  path: PresencePathKind,
): boolean {
  switch (audience) {
    case 'everyone':
      return true;
    case 'friends':
      return path === 'friend';
    case 'mutual_servers':
      return path === 'server';
  }
}
