/**
 * The per-server profile and the per-server DM setting (Klang 0.0.28, P3 and R3; docs/02,
 * "Perfil y privacidad", `guild_members`).
 *
 * Avatar, banner and bio of each server: where something of that server shows (messages,
 * members, mentions, the profile opened from there) the server's one goes, and the global one
 * where there's none. The images use the global ones' formats and sizes (user.ts,
 * `createAvatarUploadSchema` and `createBannerUploadSchema`); animated, with Plus or Pro.
 */
import { z } from 'zod';

import { BIO_MAX_LENGTH } from './user.js';

/** The per-server bio: the same cap as the global one. */
export const GUILD_BIO_MAX_LENGTH = BIO_MAX_LENGTH;
export const guildBioSchema = z
  .string()
  .trim()
  .max(GUILD_BIO_MAX_LENGTH, {
    message: `The bio can’t be longer than ${String(GUILD_BIO_MAX_LENGTH)} characters.`,
  });

/**
 * "Allow direct messages from server members" (R3): on by default. Off, that server doesn't count
 * as a shared server for "Who can send you direct messages" nor for friend requests (R1), and with
 * "everyone" the first DM of someone whose only link is that server goes to the requests (Q1).
 */
export const DEFAULT_GUILD_ALLOW_DMS = true;

/**
 * What wins where: the server's own image or bio if it has one, the global one otherwise. Empty
 * strings never get stored (the API saves null), but a copy is read defensively.
 */
export function guildProfileValue(
  perServer: string | null | undefined,
  global: string | null,
): string | null {
  return perServer === undefined || perServer === null || perServer === '' ? global : perServer;
}

/**
 * `PATCH /guilds/:id/members/@me/profile`: your bio in this server. `null` or empty removes it
 * (the global one shows again). Closed: the images have their own routes (upload, confirm,
 * remove), like the global ones.
 */
export const updateGuildProfileSchema = z.strictObject({
  bio: guildBioSchema.nullable().transform((text) => (text === null || text === '' ? null : text)),
});

export type UpdateGuildProfile = z.output<typeof updateGuildProfileSchema>;

/** A person's own avatar, banner and bio in one server: null where the global one shows. */
export interface GuildProfile {
  readonly avatarUrl: string | null;
  readonly bannerUrl: string | null;
  readonly bio: string | null;
}

/**
 * The same as it travels in a member or in `me`: each one may be missing (a server or a gateway
 * from before 0.0.28, or `me` without one of its own), which is the global one.
 */
export type GuildProfileFields = {
  readonly [K in keyof GuildProfile]?: GuildProfile[K] | undefined;
};

/**
 * Someone's profile as it shows in one server: each piece the server's one if they have it, the
 * global one otherwise (`guildProfileValue`). `perServer` null is "nothing of this server known"
 * (outside a server, or their member not loaded yet): the global one, untouched.
 */
export function withGuildProfile<
  T extends {
    readonly avatarUrl: string | null;
    readonly bannerUrl: string | null;
    readonly bio: string | null;
  },
>(user: T, perServer: GuildProfileFields | null | undefined): T {
  if (perServer === null || perServer === undefined) return user;
  const avatarUrl = guildProfileValue(perServer.avatarUrl, user.avatarUrl);
  const bannerUrl = guildProfileValue(perServer.bannerUrl, user.bannerUrl);
  const bio = guildProfileValue(perServer.bio, user.bio);
  if (avatarUrl === user.avatarUrl && bannerUrl === user.bannerUrl && bio === user.bio) return user;
  return { ...user, avatarUrl, bannerUrl, bio };
}
