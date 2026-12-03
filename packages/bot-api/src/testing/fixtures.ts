/**
 * Klang objects for the tests: a server with its @everyone, a person, a bot, a webhook and a
 * message with everything. Ids are real internal snowflakes of November 2026. Not built
 * (tsconfig.build.json leaves `src/testing` out).
 */
import { fromTimestamp, type Message, type PublicUser, type Thread } from '@klang/shared';

import type { ChannelSource, GuildSource, RoleSource } from '../guilds.js';
import type { GuildIdContext } from '../ids.js';
import type { MemberSource } from '../users.js';

export const NOW = Date.parse('2026-11-14T12:00:00.000Z');

/** The n-th internal id of the fixtures' minute (all distinct, all internal). */
export function idAt(n: number, at: number = NOW - 60_000): string {
  return (fromTimestamp(at) + BigInt(n)).toString();
}

export const GUILD_ID = idAt(1, Date.parse('2026-01-10T10:00:00Z'));
export const EVERYONE_ID = idAt(2, Date.parse('2026-01-10T10:00:00Z'));
export const MOD_ROLE_ID = idAt(3, Date.parse('2026-01-10T10:00:00Z'));
export const BOT_ROLE_ID = idAt(4, Date.parse('2026-11-01T10:00:00Z'));
export const CATEGORY_ID = idAt(5, Date.parse('2026-01-10T10:00:00Z'));
export const CHANNEL_ID = idAt(6, Date.parse('2026-01-10T10:00:00Z'));
export const VOICE_ID = idAt(7, Date.parse('2026-01-10T10:00:00Z'));
export const ANA_ID = idAt(8, Date.parse('2025-06-01T10:00:00Z'));
export const BOB_ID = idAt(9, Date.parse('2025-07-01T10:00:00Z'));
export const BOT_ID = idAt(10, Date.parse('2026-11-01T09:00:00Z'));
export const WEBHOOK_ID = idAt(11, Date.parse('2026-03-01T10:00:00Z'));
export const EMOJI_ID = idAt(12, Date.parse('2026-02-01T10:00:00Z'));
export const STICKER_ID = idAt(13, Date.parse('2026-02-01T10:00:00Z'));
export const MESSAGE_ID = idAt(20);
export const REPLIED_ID = idAt(21, NOW - 3_600_000);
export const THREAD_ID = idAt(22, NOW - 86_400_000);
export const ATTACHMENT_ID = idAt(23);

export const CONTEXT: GuildIdContext = { guildId: GUILD_ID, everyoneRoleId: EVERYONE_ID };

const R2 = 'https://cdn.klangcdn.com';

export const ana: PublicUser = {
  id: ANA_ID,
  username: 'ana',
  displayName: 'Ana',
  avatarUrl: `${R2}/avatars/${ANA_ID}/a_${idAt(30)}.webp`,
  bannerUrl: null,
  accentColor: 0x3366ff,
  bio: 'Hola',
  isAnonymous: false,
  email: 'ana@example.com',
  emailVerified: true,
  status: 'online',
  flags: '5',
  overture: null,
  createdAt: '2025-06-01T10:00:00.000Z',
};

export const bob: PublicUser = {
  ...ana,
  id: BOB_ID,
  username: 'bob',
  displayName: 'Bob',
  avatarUrl: null,
  flags: '0',
  email: null,
};

export const botUser: PublicUser = {
  ...ana,
  id: BOT_ID,
  username: 'pingbot',
  displayName: 'Ping Bot',
  avatarUrl: `${R2}/app-icons/${BOT_ID}/${idAt(31)}.png`,
  flags: '0',
  email: null,
  bot: true,
};

export const everyoneRole: RoleSource = {
  id: EVERYONE_ID,
  name: '@everyone',
  color: 0,
  // Seeing, writing and using commands: an @everyone after migration 0074 (0.0.26).
  permissions: String(1n | (1n << 1n) | (1n << 17n)),
  position: 0,
  hoist: false,
  mentionable: false,
  isEveryone: true,
};

export const modRole: RoleSource = {
  id: MOD_ROLE_ID,
  name: 'Mods',
  color: 0xff0000,
  permissions: String((1n << 2n) | (1n << 21n)),
  position: 2,
  hoist: true,
  mentionable: true,
  isEveryone: false,
  compatPermissions: null,
};

export const botRole: RoleSource = {
  id: BOT_ROLE_ID,
  name: 'Ping Bot',
  color: 0,
  permissions: String(1n << 1n),
  position: 1,
  hoist: false,
  mentionable: false,
  isEveryone: false,
  compatPermissions: String(1n << 12n),
  applicationId: BOT_ID,
};

export const roles: RoleSource[] = [everyoneRole, modRole, botRole];

export const guild: GuildSource = {
  id: GUILD_ID,
  name: 'Klang fans',
  iconUrl: `${R2}/iconos/${GUILD_ID}/a_${idAt(32)}.gif`, // spanish-ok: R2 prefix of the objects already stored
  bannerUrl: `${R2}/banners-de-servidor/${GUILD_ID}/${idAt(33)}.png`, // spanish-ok: R2 prefix of the objects already stored
  ownerId: ANA_ID,
  systemChannelId: CHANNEL_ID,
  welcomeMessages: true,
  memberCount: 3,
  tier: 1,
  verificationLevel: 'email',
  raidAlerts: true,
  joinsPause: null,
  roles,
  emojis: [{ id: EMOJI_ID, name: 'klangy', animated: false }],
  stickers: [{ id: STICKER_ID, name: 'wave', emoji: '👋', animated: true }],
};

export const textChannel: ChannelSource = {
  id: CHANNEL_ID,
  guildId: GUILD_ID,
  type: 'text',
  name: 'general',
  topic: 'Hello',
  position: 0,
  parentId: CATEGORY_ID,
  lastMessageId: MESSAGE_ID,
  userLimit: null,
  rateLimitPerUser: 5,
  overwrites: [{ id: MOD_ROLE_ID, type: 'role', allow: 1n << 2n, deny: 0n }],
  categoryOverwrites: [
    { id: EVERYONE_ID, type: 'role', allow: 0n, deny: (1n << 1n) | (1n << 17n) },
  ],
};

export const THREAD_LAST_ID = idAt(40, NOW - 3_600_000);

export const thread: Thread = {
  id: THREAD_ID,
  guildId: GUILD_ID,
  parentId: CHANNEL_ID,
  name: 'A thread',
  ownerId: ANA_ID,
  locked: false,
  messageCount: 4,
  lastMessageId: THREAD_LAST_ID,
};

export function member(user: PublicUser, roleIds: string[] = []): MemberSource {
  return {
    user,
    roleIds,
    nickname: null,
    joinedAt: '2026-02-01T10:00:00.000Z',
    communicationDisabledUntil: null,
  };
}

/** A plain message by Ana, with every list empty. */
export function message(overrides: Partial<Message> = {}): Message {
  return {
    id: MESSAGE_ID,
    channelId: CHANNEL_ID,
    guildId: GUILD_ID,
    author: ana,
    type: 'default',
    content: 'hello',
    replyToId: null,
    mentionsEveryone: false,
    mentionUserIds: [],
    mentionRoleIds: [],
    flags: 0,
    attachments: [],
    reactions: [],
    embeds: [],
    editedAt: null,
    deletedAt: null,
    createdAt: '2026-11-14T11:59:00.000Z',
    call: null,
    pinnedAt: null,
    automod: null,
    ...overrides,
  };
}
