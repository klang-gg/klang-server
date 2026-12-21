/**
 * Bots in the panel (Klang 0.0.25, U9), the pure part: an application's state as the panel
 * names it, and who the Developers (beta) form adds.
 */
import { BETA_REMOVED_REASON, OWNER_BLOCKED_REASON, type AdminApplication } from '@klang/shared';

export type ApplicationState = 'active' | 'suspended' | 'betaRemoved' | 'ownerBlocked' | 'deleted';

/**
 * Its state, in a word: deleted (by its owner) goes first; then suspended by the staff (a
 * code of the catalog), because its owner left the beta, which coming back lifts, or because
 * its owner's own account is stopped (U20), which lifting that lifts.
 */
export function applicationState(
  a: Pick<AdminApplication, 'deletedAt' | 'suspension'>,
): ApplicationState {
  if (a.deletedAt !== null) return 'deleted';
  if (a.suspension === null) return 'active';
  if (a.suspension.reason === BETA_REMOVED_REASON) return 'betaRemoved';
  if (a.suspension.reason === OWNER_BLOCKED_REASON) return 'ownerBlocked';
  return 'suspended';
}

/**
 * Who the form adds: an id as is (15 to 20 digits, a snowflake: the internal one or the
 * compatible one the app's "Copy ID" copies, which the API takes too since 0.0.32), or a username
 * with or without its @, which the API looks up (404 if there's none). Empty: nobody.
 */
export function accountOf(who: string): { userId: string } | { username: string } | null {
  const text = who.trim().replace(/^@/, '').trim();
  if (text === '') return null;
  return /^\d{15,20}$/.test(text) ? { userId: text } : { username: text };
}

/**
 * A request's link (U15), to open from the queue: only `http` and `https` (the API already
 * refuses anything else; this is the second lock, the one that renders the `href`), and what the
 * row shows of it, the host and the path without the protocol or a trailing slash.
 */
export function requestLink(link: string | null): { href: string; label: string } | null {
  if (link === null) return null;
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const path = `${url.pathname}${url.search}`.replace(/\/$/, '');
  return { href: url.href, label: `${url.host}${path}` };
}
