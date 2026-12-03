/**
 * Translation of database rows into what goes out on the wire.
 *
 * This is where snowflakes become strings: at the API's edge and never earlier
 * (docs/02-modelo-de-datos.md).
 */
import type { schema } from '@klang/db';
import {
  appearanceFromSettings,
  isLanguage,
  readNotificationPreferences,
  storedCustomStatus,
  storedProfileColors,
  storedProfileLinks,
  timestampOf,
  type PublicUser,
  type UserSettingsPayload,
} from '@klang/shared';

/**
 * A user as seen by **someone else**: a message's author, a friend, a member.
 *
 * Without their email, which is theirs and nobody else's, and without giving away whoever
 * went invisible: their chosen status goes out as `offline`, which is what they ask for by
 * choosing it. What really counts for rendering presence is the latest `PRESENCE_UPDATE`;
 * this is just the copy that goes inside the object, and it can't tell more than that.
 */
export function toPublicUser(row: typeof schema.users.$inferSelect): PublicUser {
  // The custom status is presence, not profile (docs/03, "More profile"): it only goes in your own
  // copy; everyone else's travels with the presence, which follows "Who can see your status".
  const { customStatus: _presence, ...profile } = toOwnUser(row);
  return {
    ...profile,
    email: null,
    status: 'offline',
  };
}

/**
 * You, for you: with your email and the status you chose (`invisible` too).
 * Only for what goes to that same user: `/users/@me` and their `USER_UPDATE`.
 */
export function toOwnUser(row: typeof schema.users.$inferSelect): PublicUser {
  return {
    id: row.id.toString(),
    username: row.username,
    displayName: row.displayName,
    avatarUrl: row.avatarUrl,
    bannerUrl: row.bannerUrl,
    accentColor: row.accentColor,
    bio: row.bio,
    isAnonymous: row.isAnonymous,
    // The placeholder email of an unclaimed account is never shown.
    email: row.isAnonymous ? null : row.email,
    emailVerified: row.emailVerified,
    status: row.status,
    flags: row.flags.toString(),
    overture: row.overtureBadge,
    createdAt: row.createdAt.toISOString(),
    // Only for a bot (0.0.25, docs/03): a person's copy doesn't grow a byte.
    ...(row.bot ? { bot: true } : {}),
    // Klang 0.0.28 (docs/03, "More profile"): pronouns, the two colours and the links.
    pronouns: row.pronouns,
    profileColors: storedProfileColors(row.profileColors),
    profileLinks: storedProfileLinks(row.profileLinks),
    // Yours, only in your copy; one already expired doesn't count.
    customStatus: storedCustomStatus(row, Date.now()),
  };
}

/** Your settings, as they go out through the API, in `READY` and in `USER_SETTINGS_UPDATE` (`userSettingsSchema`). */
export function toUserSettings(row: typeof schema.userSettings.$inferSelect): UserSettingsPayload {
  return {
    userId: row.userId.toString(),
    theme: row.theme,
    density: row.density,
    // One of ours or "like the device" (the route validates it; this is just in case).
    locale: isLanguage(row.locale) ? row.locale : null,
    inputDeviceId: row.inputDeviceId,
    outputDeviceId: row.outputDeviceId,
    inputVolume: row.inputVolume,
    outputVolume: row.outputVolume,
    pttEnabled: row.pttEnabled,
    pttKeybind: row.pttKeybind,
    noiseSuppression: row.noiseSuppression,
    developerMode: row.developerMode,
    showActivity: row.showActivity,
    showRecentGames: row.showRecentGames,
    showInServerStats: row.showInServerStats,
    directMessagesFrom: row.directMessagesFrom,
    // Klang 0.0.28 (R1, R2, R6, R5).
    friendRequestsFrom: row.friendRequestsFrom,
    messageRequests: row.messageRequests,
    presenceAudience: row.presenceAudience,
    showMutuals: row.showMutuals,
    notificationPreferences: readNotificationPreferences(row.notificationPreferences),
    ...appearanceFromSettings(row),
  };
}

/** The creation date comes from the id itself, so there's no column to query. */
export function createdAtOf(id: bigint): string {
  return new Date(timestampOf(id)).toISOString();
}
