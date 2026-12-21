/**
 * The app's addresses take both ids (Klang 0.0.25; docs/12, 11.1): the internal one, which the
 * app writes in the address bar, and the compatible one, which "Copy ID" copies and a bot or a
 * webhook builds links with. A compatible id is swapped for the internal one before the route
 * loads, so the screens only ever see internal ids, as the API and the gateway expect.
 *
 * Also the addresses bots build in Discord's shape, `/channels/<server>/<channel>[/<message>]`
 * and `/channels/@me/<conversation>[/<message>]`: they lead to the same place in ours
 * (`/servers/…` and `/messages/…`), jumping to the message if there's one.
 *
 * Pure, so it can be tested.
 */
import { fromAnyId } from '@klang/shared';

/**
 * The id that "Copy ID" copies: always the **compatible** one (N8; docs/12, 11.1), and a role's
 * (`@everyone`'s is the server's). @klang/client's, shared with the phone (docs/19).
 */
export { copyableId, copyableRoleId } from '@klang/client/copyable-ids';

/** A decimal id, as the URL brings it. Up to 20 digits: a `bigint` doesn't hold more. */
const ID = /^\d{1,20}$/;

/**
 * An id from the address, internal or compatible → the internal one, or `null` if it isn't an
 * id at all (then the route deals with it as before).
 */
export function internalIdOf(raw: string): string | null {
  if (!ID.test(raw)) return null;
  const internal = fromAnyId(BigInt(raw));
  return internal === null ? null : internal.toString();
}

export interface ResolvedAddress {
  /** Where to go, with internal ids. */
  readonly pathname: string;
  /** The message to jump to, from a `/channels/…/<message>` link. */
  readonly jumpTo?: { readonly channelId: string; readonly messageId: string };
}

/** The same id, or its internal one if it was compatible; `undefined` if it isn't an id. */
function swap(raw: string): string | undefined {
  return internalIdOf(raw) ?? undefined;
}

/**
 * Where an address that carries ids leads, if it has to change: a compatible id in one of the
 * app's routes, or a Discord-shaped `/channels/…` link. `null` if it stays as it is (internal
 * ids already, or a route without ids).
 */
export function resolveIdAddress(pathname: string): ResolvedAddress | null {
  const parts = pathname.replace(/\/+$/, '').split('/').slice(1);

  // `/channels/<server or @me>/<channel>[/<message>]`: always moves to our shape.
  if (parts[0] === 'channels' && (parts.length === 3 || parts.length === 4)) {
    const [, place = '', channel = '', message] = parts;
    const channelId = swap(channel);
    const guildId = place === '@me' ? '@me' : swap(place);
    if (channelId === undefined || guildId === undefined) return null;
    const target =
      guildId === '@me' ? `/messages/${channelId}` : `/servers/${guildId}/${channelId}`;
    if (message === undefined) return { pathname: target };
    const messageId = swap(message);
    if (messageId === undefined) return { pathname: target };
    return { pathname: target, jumpTo: { channelId, messageId } };
  }

  // Our routes: only if one of their ids was a compatible one.
  const idsAt: Readonly<Record<string, readonly number[]>> = {
    servers: [1, 2],
    messages: [1],
  };
  const positions = parts[0] === undefined ? undefined : idsAt[parts[0]];
  if (positions === undefined) return null;
  const next = parts.map((part, index) => {
    if (!positions.includes(index)) return part;
    const internal = internalIdOf(part);
    return internal ?? part;
  });
  const changed = next.some((part, index) => part !== parts[index]);
  return changed ? { pathname: `/${next.join('/')}` } : null;
}
