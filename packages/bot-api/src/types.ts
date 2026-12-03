/**
 * The numbers of the bots' API (docs/12, 5.6): types and flags. Klang's are strings or its own
 * bits; these are the integers bots compare. Every value comes from the `discord-api-docs`
 * repository (CC BY-SA, facts only) and the tests check it against `discord-api-types` (MIT).
 */
import {
  MessageFlag,
  type Message,
  type ServerMeta,
  type VerificationLevel,
  UserFlag,
} from '@klang/shared';

import { imageHash } from './cdn.js';

// --- Channels -----------------------------------------------------------------------------

export const ApiChannelType = {
  GUILD_TEXT: 0,
  DM: 1,
  GUILD_VOICE: 2,
  GROUP_DM: 3,
  GUILD_CATEGORY: 4,
  GUILD_ANNOUNCEMENT: 5,
  ANNOUNCEMENT_THREAD: 10,
  PUBLIC_THREAD: 11,
  PRIVATE_THREAD: 12,
  GUILD_STAGE_VOICE: 13,
  GUILD_DIRECTORY: 14,
  GUILD_FORUM: 15,
  GUILD_MEDIA: 16,
} as const;

/** The channel types Klang has: a server's, a thread, and a DM's or a group's only channel. */
export type KlangChannelType = 'text' | 'voice' | 'category' | 'thread' | 'dm' | 'group';

const CHANNEL_TYPE_TO_API = {
  text: ApiChannelType.GUILD_TEXT,
  voice: ApiChannelType.GUILD_VOICE,
  category: ApiChannelType.GUILD_CATEGORY,
  thread: ApiChannelType.PUBLIC_THREAD,
  dm: ApiChannelType.DM,
  group: ApiChannelType.GROUP_DM,
} as const satisfies Record<KlangChannelType, number>;

export function toApiChannelType<T extends KlangChannelType>(
  type: T,
): (typeof CHANNEL_TYPE_TO_API)[T] {
  return CHANNEL_TYPE_TO_API[type];
}

/**
 * A type from a bot → Klang's, or `null` for what Klang doesn't have (announcements, private
 * threads, stages, forums…): the route answers with an error, never invents.
 */
export function fromApiChannelType(type: number): KlangChannelType | null {
  for (const [klang, api] of Object.entries(CHANNEL_TYPE_TO_API)) {
    if (api === type) return klang as KlangChannelType;
  }
  return null;
}

// --- Messages -----------------------------------------------------------------------------

export const ApiMessageType = {
  DEFAULT: 0,
  RECIPIENT_ADD: 1,
  RECIPIENT_REMOVE: 2,
  CALL: 3,
  CHANNEL_NAME_CHANGE: 4,
  CHANNEL_ICON_CHANGE: 5,
  CHANNEL_PINNED_MESSAGE: 6,
  USER_JOIN: 7,
  THREAD_CREATED: 18,
  REPLY: 19,
  CHAT_INPUT_COMMAND: 20,
  THREAD_STARTER_MESSAGE: 21,
  CONTEXT_MENU_COMMAND: 23,
  AUTO_MODERATION_ACTION: 24,
  POLL_RESULT: 46,
} as const;

/**
 * Every Klang type with its number. The panels and the tickets' lines have no pair: they go out
 * as `DEFAULT`, as docs/12 (5.6) decided. The `Record` makes a new Klang type a type error here.
 */
const MESSAGE_TYPE_TO_API: Record<Message['type'], number> = {
  default: ApiMessageType.DEFAULT,
  reply: ApiMessageType.REPLY,
  member_join: ApiMessageType.USER_JOIN,
  call_started: ApiMessageType.CALL,
  pin: ApiMessageType.CHANNEL_PINNED_MESSAGE,
  automod_alert: ApiMessageType.AUTO_MODERATION_ACTION,
  role_panel: ApiMessageType.DEFAULT,
  ticket_panel: ApiMessageType.DEFAULT,
  ticket_event: ApiMessageType.DEFAULT,
  thread_created: ApiMessageType.THREAD_CREATED,
  poll_result: ApiMessageType.POLL_RESULT,
  chat_input_command: ApiMessageType.CHAT_INPUT_COMMAND,
  context_menu_command: ApiMessageType.CONTEXT_MENU_COMMAND,
};

export function toApiMessageType(type: Message['type']): number {
  return MESSAGE_TYPE_TO_API[type];
}

export const ApiMessageFlag = {
  CROSSPOSTED: 1 << 0,
  IS_CROSSPOST: 1 << 1,
  SUPPRESS_EMBEDS: 1 << 2,
  SOURCE_MESSAGE_DELETED: 1 << 3,
  URGENT: 1 << 4,
  HAS_THREAD: 1 << 5,
  EPHEMERAL: 1 << 6,
  LOADING: 1 << 7,
  FAILED_TO_MENTION_SOME_ROLES_IN_THREAD: 1 << 8,
  SUPPRESS_NOTIFICATIONS: 1 << 12,
  IS_VOICE_MESSAGE: 1 << 13,
  HAS_SNAPSHOT: 1 << 14,
  IS_COMPONENTS_V2: 1 << 15,
} as const;

/**
 * The Klang flags that mean the same and have the same number (`SUPPRESS_EMBEDS`,
 * `HAS_THREAD`, from 0.0.26 `EPHEMERAL`, which only an ephemeral answer read with the
 * interaction's token carries, and from 0.0.27 `IS_COMPONENTS_V2`). Klang's own (`REMOVED`,
 * `HAS_POLL`) never go out.
 */
const SHARED_MESSAGE_FLAGS =
  MessageFlag.SUPPRESS_EMBEDS |
  MessageFlag.HAS_THREAD |
  MessageFlag.EPHEMERAL |
  MessageFlag.IS_COMPONENTS_V2;

export function toApiMessageFlags(klangFlags: number): number {
  return klangFlags & SHARED_MESSAGE_FLAGS;
}

/**
 * The flags a bot can set on a message it sends or edits, as Klang's: `SUPPRESS_EMBEDS` and,
 * from 0.0.27, `IS_COMPONENTS_V2` (the same numbers). The rest are ignored
 * (`SUPPRESS_NOTIFICATIONS` and the voice messages don't exist in Klang; the others aren't the
 * sender's to set). `EPHEMERAL` is read apart, by the interactions' answers.
 */
export function fromApiMessageFlags(apiFlags: number): number {
  return apiFlags & (ApiMessageFlag.SUPPRESS_EMBEDS | ApiMessageFlag.IS_COMPONENTS_V2);
}

export const ApiMessageReferenceType = { DEFAULT: 0, FORWARD: 1 } as const;

export const ApiStickerFormat = { PNG: 1, APNG: 2, LOTTIE: 3, GIF: 4 } as const;

/**
 * Klang's stickers are PNG, APNG, GIF or WebP, and the message only says whether it moves:
 * a static one goes out as PNG and an animated one as GIF. The future compatible CDN (0.0.27)
 * serves the format there is, whatever the extension asked (docs/12, 12.6).
 */
export function toApiStickerFormat(animated: boolean): number {
  return animated ? ApiStickerFormat.GIF : ApiStickerFormat.PNG;
}

// --- Users and members ----------------------------------------------------------------

export const ApiUserFlag = {
  STAFF: 1 << 0,
  PARTNER: 1 << 1,
  PREMIUM_EARLY_SUPPORTER: 1 << 9,
  VERIFIED_BOT: 1 << 16,
  VERIFIED_DEVELOPER: 1 << 17,
  BOT_HTTP_INTERACTIONS: 1 << 19,
} as const;

/**
 * A user's public flags from Klang's badges (`users.flags`), only where they fit (docs/12,
 * 11.2): the team's badge is staff, the early supporter is the early supporter, and a bot whose
 * application the team verified is a verified bot. `VERIFIED` (a person's) and `SUBSCRIBER`
 * have no public pair and go out as nothing.
 */
export function toApiUserFlags(
  klangFlags: string | bigint,
  options: { readonly verifiedBot?: boolean | undefined } = {},
): number {
  const flags = BigInt(klangFlags);
  let out = 0;
  if ((flags & UserFlag.STAFF) !== 0n) out |= ApiUserFlag.STAFF;
  if ((flags & UserFlag.EARLY_SUPPORTER) !== 0n) out |= ApiUserFlag.PREMIUM_EARLY_SUPPORTER;
  // The staff's verification (Klang 0.0.28, D.10) travels as a badge of the bot's own user, so
  // every copy of it carries the flag; `verifiedBot` still forces it.
  if ((flags & UserFlag.VERIFIED_BOT) !== 0n || options.verifiedBot === true) {
    out |= ApiUserFlag.VERIFIED_BOT;
  }
  return out;
}

export const ApiGuildMemberFlag = {
  DID_REJOIN: 1 << 0,
  COMPLETED_ONBOARDING: 1 << 1,
  BYPASSES_VERIFICATION: 1 << 2,
  STARTED_ONBOARDING: 1 << 3,
} as const;

/**
 * A member's flags: a bot never goes through the server's verification level (docs/12, 11.4),
 * which is what `BYPASSES_VERIFICATION` says. Klang has no onboarding and doesn't track rejoins.
 */
export function toApiMemberFlags(member: { readonly bot: boolean }): number {
  return member.bot ? ApiGuildMemberFlag.BYPASSES_VERIFICATION : 0;
}

// --- Applications and intents' flags ----------------------------------------------------

/**
 * The application flags Klang uses (docs/12, 12.5): the privileged intents, switched on in the
 * portal (`_LIMITED`, free below 100 servers) or after the team's review (without `_LIMITED`).
 * They're stored as they are in `applications.flags`.
 */
export const ApiApplicationFlag = {
  GATEWAY_PRESENCE: 1 << 12,
  GATEWAY_PRESENCE_LIMITED: 1 << 13,
  GATEWAY_GUILD_MEMBERS: 1 << 14,
  GATEWAY_GUILD_MEMBERS_LIMITED: 1 << 15,
  GATEWAY_MESSAGE_CONTENT: 1 << 18,
  GATEWAY_MESSAGE_CONTENT_LIMITED: 1 << 19,
} as const;

// --- Guilds -------------------------------------------------------------------------------

/**
 * Klang's verification levels as Discord's (0-4). `registered` (an account that isn't a guest)
 * has no pair: it goes out as `LOW`, the closest one that isn't nothing. `member_age` is `HIGH`;
 * Discord's `VERY_HIGH` (a phone) doesn't exist here.
 */
const VERIFICATION_TO_API: Record<VerificationLevel, number> = {
  none: 0,
  registered: 1,
  email: 1,
  account_age: 2,
  member_age: 3,
};

export function toApiVerificationLevel(level: VerificationLevel): number {
  return VERIFICATION_TO_API[level];
}

/** The guild features Klang can say something true about. */
export const ApiGuildFeature = {
  ANIMATED_BANNER: 'ANIMATED_BANNER',
  ANIMATED_ICON: 'ANIMATED_ICON',
  BANNER: 'BANNER',
  INVITES_DISABLED: 'INVITES_DISABLED',
  PIN_PERMISSION_MIGRATION_COMPLETE: 'PIN_PERMISSION_MIGRATION_COMPLETE',
  RAID_ALERTS_DISABLED: 'RAID_ALERTS_DISABLED',
} as const;

export type ApiGuildFeature = (typeof ApiGuildFeature)[keyof typeof ApiGuildFeature];

/**
 * A server's features, only the true ones: Klang already split pinning from managing messages
 * (so `PIN_MESSAGES` decides, as the migration feature says); a banner or an animated icon if it
 * has them; joins paused (Discord's paused invites); and the raid alerts switched off.
 * `now` decides whether a timed pause is still on.
 */
export function toApiGuildFeatures(
  guild: Pick<ServerMeta, 'iconUrl' | 'bannerUrl' | 'raidAlerts' | 'joinsPause'>,
  now: number = Date.now(),
): ApiGuildFeature[] {
  const features: ApiGuildFeature[] = [ApiGuildFeature.PIN_PERMISSION_MIGRATION_COMPLETE];
  if (isAnimatedImage(guild.iconUrl)) features.push(ApiGuildFeature.ANIMATED_ICON);
  if (guild.bannerUrl !== null) {
    features.push(ApiGuildFeature.BANNER);
    if (isAnimatedImage(guild.bannerUrl)) features.push(ApiGuildFeature.ANIMATED_BANNER);
  }
  if (joinsPausedNow(guild.joinsPause, now)) features.push(ApiGuildFeature.INVITES_DISABLED);
  if (!guild.raidAlerts) features.push(ApiGuildFeature.RAID_ALERTS_DISABLED);
  return features;
}

/** Whether a joins pause is on at `now` (`until: null` is until someone resumes them). */
export function joinsPausedNow(pause: ServerMeta['joinsPause'], now: number): boolean {
  if (pause === null) return false;
  return pause.until === null || Date.parse(pause.until) > now;
}

/** `a_` in front of the hash if it moves (cdn.ts; the same convention as Discord's, docs/12, 5.4). */
function isAnimatedImage(url: string | null): boolean {
  return imageHash(url)?.startsWith('a_') === true;
}
