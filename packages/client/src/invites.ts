/**
 * Inviting people to a server (docs/02, invites): creating the link and choosing which one to
 * offer. Shared by the web (its Invite dialog) and the phone (the menus' "Invite people", which
 * hands the link to the system's share sheet) (docs/19).
 */
import {
  getEntitlements,
  type CustomInvite,
  type Invite,
  type Server,
  type ServerChannel,
  type ServerTier,
} from '@klang/shared';

import { api } from './api.js';

/** The usual link: seven days, no limit on uses (what the web's dialog creates on opening). */
export const DEFAULT_INVITE = { maxUses: 0, maxAgeSeconds: 7 * 24 * 3600 } as const;

/**
 * The link that shows when Invite opens, per channel and settings: opening the dialog again
 * (or React's double mount in development) doesn't create another invite, which would spend
 * the server's quota (10 every 10 min) on identical links. Valid for a day: the default ones
 * last seven, so the reused one is never about to expire.
 */
const RECENT_LINKS = new Map<
  string,
  { readonly invite: Promise<Invite>; readonly since: number }
>();
const REUSE_MS = 24 * 3600 * 1000;

export interface CreateInviteInput {
  readonly channelId: string;
  readonly maxUses: number;
  readonly maxAgeSeconds: number;
  /** When the dialog opens, yes; when asking for one with other settings, no: a new one is wanted. */
  readonly reuse?: boolean;
}

/** `POST /channels/:id/invites`, or the same link asked for less than a day ago (`reuse`). */
export function createInvite({
  channelId,
  maxUses,
  maxAgeSeconds,
  reuse = false,
}: CreateInviteInput): Promise<Invite> {
  const key = [channelId, maxUses, maxAgeSeconds].join(':');
  const recent = RECENT_LINKS.get(key);
  if (reuse && recent && Date.now() - recent.since < REUSE_MS) {
    return recent.invite;
  }
  const invite = api.post<Invite>(`/api/v1/channels/${channelId}/invites`, {
    maxUses,
    maxAgeSeconds,
  });
  RECENT_LINKS.set(key, { invite, since: Date.now() });
  // If it fails, it isn't kept: next time it's tried again.
  invite.catch(() => {
    if (RECENT_LINKS.get(key)?.invite === invite) RECENT_LINKS.delete(key);
  });
  return invite;
}

/** A server's custom invite link (Tier 2, docs/06), in the query cache. */
export const customInviteKey = (guildId: string) => ['servers', guildId, 'custom-invite'] as const;

/** `GET /guilds/:id/custom-invite`: whoever manages the server or can invite in it. */
export function fetchCustomInvite(guildId: string): Promise<CustomInvite> {
  return api.get<CustomInvite>(`/api/v1/guilds/${guildId}/custom-invite`);
}

/**
 * Whether the server's custom link is the one to offer: the server has what it takes, and the
 * invite isn't to a voice channel (that one has to lead to the channel: whoever accepts joins it).
 */
export function offersCustomInvite(
  server: ServerTier & Pick<Server, 'channels'>,
  channelId: string | null,
): boolean {
  return (
    getEntitlements(server).customInvite &&
    !server.channels.some((channel) => channel.id === channelId && channel.type === 'voice')
  );
}

/**
 * The code to share in one go, as the web's dialog picks it on opening: the server's custom one
 * if it's offered and set, or else the usual link to `channelId` (reused if it was asked for
 * recently). If the custom one can't be read, the usual one, as the dialog does.
 */
export async function inviteCodeToShare(
  server: ServerTier & Pick<Server, 'id' | 'channels'>,
  channel: Pick<ServerChannel, 'id'>,
): Promise<string> {
  if (offersCustomInvite(server, channel.id)) {
    const custom = await fetchCustomInvite(server.id).catch(() => null);
    if (custom?.code != null) return custom.code;
  }
  const invite = await createInvite({ channelId: channel.id, ...DEFAULT_INVITE, reuse: true });
  return invite.code;
}
