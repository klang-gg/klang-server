/**
 * What travels to the API when a server is administered.
 *
 * Zod at the edge, no exceptions. Bitfields arrive as a string of digits
 * and not as a number: one permission lives in bit 62 and `JSON.parse` would silently
 * mangle it long before getting here.
 */
import { z } from 'zod';

import { serverEmojiSchema } from './emojis.js';
import { DEFAULT_LANGUAGE, languageSchema, type Language } from './languages.js';
import { MAX_SLOWMODE } from './moderation.js';
import {
  securityChangesSchema,
  verificationLevelSchema,
  joinsPauseSchema,
} from './raid-protection.js';
import { serverStickerSchema } from './stickers.js';
import { threadSchema } from './threads.js';
import { channelTicketSchema } from './tickets.js';
import { publicUserSchema, snowflakeSchema } from './user.js';

/** A permission bitfield as it travels over the network. */
export const permissionBitsSchema = z
  .string()
  .regex(/^\d+$/, 'Permissions are sent as a string of digits.')
  .transform((value) => BigInt(value));

export const GUILD_NAME_MAX_LENGTH = 100;
export const guildNameSchema = z.string().trim().min(2).max(GUILD_NAME_MAX_LENGTH);
export const channelNameSchema = z.string().trim().min(1).max(100);

/**
 * The name a channel is stored with.
 *
 * Text ones, without spaces or upper case: it's a name that's typed (`#general`), not a
 * title. Categories and voice ones stay as they were written, because they're read as
 * titles and nobody types them.
 */
export function normalizeChannelName(name: string, type: 'text' | 'voice' | 'category'): string {
  return type === 'text' ? name.toLowerCase().replaceAll(/\s+/g, '-') : name;
}

/**
 * Which channels a server is born with. Only that: no roles, no permissions, no messages.
 *
 * An empty server with a single `#general` forces you to set everything up before inviting
 * anyone; with the template you start with something resembling what you wanted. Everything
 * can be renamed, moved and deleted afterwards, like any channel.
 *
 * The names are stored in the creator's language (docs/01, languages): they're data, not
 * app texts, so they don't change if someone later looks at it in another language.
 */
export const SERVER_TEMPLATES = ['scratch', 'friends', 'study', 'community'] as const;
export type ServerTemplate = (typeof SERVER_TEMPLATES)[number];
export const serverTemplateSchema = z.enum(SERVER_TEMPLATES);

export interface TemplateChannel {
  readonly type: 'text' | 'voice';
  readonly name: string;
}

export interface TemplateBlock {
  /** `null`: loose channels, without a category. */
  readonly category: string | null;
  readonly channels: readonly TemplateChannel[];
}

/** Each name that appears in some template, by what it is. */
type TemplateNameKey =
  | 'textCategory'
  | 'voiceCategory'
  | 'infoCategory'
  | 'chatCategory'
  | 'general'
  | 'plans'
  | 'photos'
  | 'notes'
  | 'questions'
  | 'welcome'
  | 'announcements'
  | 'introductions'
  | 'offTopic'
  | 'lounge'
  | 'gaming'
  | 'studyRoom'
  | 'breakRoom'
  | 'generalVoice'
  | 'events';

interface UnnamedBlock {
  readonly category: TemplateNameKey | null;
  readonly channels: readonly {
    readonly type: 'text' | 'voice';
    readonly name: TemplateNameKey;
  }[];
}

/**
 * The channels of each template, in order. The first text channel is the welcome one
 * (`system_channel_id`) and where you land when creating it.
 */
const TEMPLATES: Record<ServerTemplate, readonly UnnamedBlock[]> = {
  scratch: [{ category: null, channels: [{ type: 'text', name: 'general' }] }],
  friends: [
    {
      category: 'textCategory',
      channels: [
        { type: 'text', name: 'general' },
        { type: 'text', name: 'plans' },
        { type: 'text', name: 'photos' },
      ],
    },
    {
      category: 'voiceCategory',
      channels: [
        { type: 'voice', name: 'lounge' },
        { type: 'voice', name: 'gaming' },
      ],
    },
  ],
  study: [
    {
      category: 'textCategory',
      channels: [
        { type: 'text', name: 'general' },
        { type: 'text', name: 'notes' },
        { type: 'text', name: 'questions' },
      ],
    },
    {
      category: 'voiceCategory',
      channels: [
        { type: 'voice', name: 'studyRoom' },
        { type: 'voice', name: 'breakRoom' },
      ],
    },
  ],
  community: [
    {
      category: 'infoCategory',
      channels: [
        { type: 'text', name: 'welcome' },
        { type: 'text', name: 'announcements' },
      ],
    },
    {
      category: 'chatCategory',
      channels: [
        { type: 'text', name: 'general' },
        { type: 'text', name: 'introductions' },
        { type: 'text', name: 'offTopic' },
      ],
    },
    {
      category: 'voiceCategory',
      channels: [
        { type: 'voice', name: 'generalVoice' },
        { type: 'voice', name: 'events' },
      ],
    },
  ],
};

/**
 * The names in each language. Text ones already go as they're stored (lower case and
 * hyphens, `normalizeChannelName`); categories and voice ones, as titles.
 *
 * Japanese goes in Japanese, as Discord does (`#一般`): it has no upper case and doesn't
 * separate words with spaces, so it already follows the text rule, and an English `#general`
 * would be the only thing on their screen not in their language.
 */
const NAMES: Record<Language, Record<TemplateNameKey, string>> = {
  en: {
    textCategory: 'Text',
    voiceCategory: 'Voice',
    infoCategory: 'Information',
    chatCategory: 'Chat',
    general: 'general',
    plans: 'plans',
    photos: 'photos',
    notes: 'notes',
    questions: 'questions',
    welcome: 'welcome',
    announcements: 'announcements',
    introductions: 'introductions',
    offTopic: 'off-topic',
    lounge: 'Lounge',
    gaming: 'Gaming',
    studyRoom: 'Study Room',
    breakRoom: 'Break',
    generalVoice: 'General',
    events: 'Events',
  },
  es: {
    textCategory: 'Texto',
    voiceCategory: 'Voz',
    infoCategory: 'Información',
    chatCategory: 'Charla',
    general: 'general',
    plans: 'planes',
    photos: 'fotos',
    notes: 'apuntes',
    questions: 'dudas',
    welcome: 'bienvenida',
    announcements: 'anuncios',
    introductions: 'presentaciones',
    offTopic: 'fuera-de-tema',
    lounge: 'Sala',
    gaming: 'Partidas',
    studyRoom: 'Sala de estudio',
    breakRoom: 'Descanso',
    generalVoice: 'General',
    events: 'Eventos',
  },
  'pt-BR': {
    textCategory: 'Texto',
    voiceCategory: 'Voz',
    infoCategory: 'Informações',
    chatCategory: 'Conversa',
    general: 'geral',
    plans: 'planos',
    photos: 'fotos',
    notes: 'anotações',
    questions: 'dúvidas',
    welcome: 'boas-vindas',
    announcements: 'anúncios',
    introductions: 'apresentações',
    offTopic: 'aleatório',
    lounge: 'Sala',
    gaming: 'Jogatina',
    studyRoom: 'Sala de estudos',
    breakRoom: 'Intervalo',
    generalVoice: 'Geral',
    events: 'Eventos',
  },
  fr: {
    textCategory: 'Texte',
    voiceCategory: 'Vocal',
    infoCategory: 'Informations',
    chatCategory: 'Discussion',
    general: 'général',
    plans: 'sorties',
    photos: 'photos',
    notes: 'notes',
    questions: 'questions',
    welcome: 'bienvenue',
    announcements: 'annonces',
    introductions: 'présentations',
    offTopic: 'hors-sujet',
    lounge: 'Salon',
    gaming: 'Jeux',
    studyRoom: 'Salle d’étude',
    breakRoom: 'Pause',
    generalVoice: 'Général',
    events: 'Événements',
  },
  de: {
    textCategory: 'Text',
    voiceCategory: 'Sprache',
    infoCategory: 'Informationen',
    chatCategory: 'Unterhaltung',
    general: 'allgemein',
    plans: 'pläne',
    photos: 'fotos',
    notes: 'notizen',
    questions: 'fragen',
    welcome: 'willkommen',
    announcements: 'ankündigungen',
    introductions: 'vorstellungen',
    offTopic: 'offtopic',
    lounge: 'Treffpunkt',
    gaming: 'Zocken',
    studyRoom: 'Lernraum',
    breakRoom: 'Pause',
    generalVoice: 'Allgemein',
    events: 'Events',
  },
  it: {
    textCategory: 'Testo',
    voiceCategory: 'Voce',
    infoCategory: 'Informazioni',
    chatCategory: 'Chiacchiere',
    general: 'generale',
    plans: 'programmi',
    photos: 'foto',
    notes: 'appunti',
    questions: 'domande',
    welcome: 'benvenuto',
    announcements: 'annunci',
    introductions: 'presentazioni',
    offTopic: 'fuori-tema',
    lounge: 'Salotto',
    gaming: 'Partite',
    studyRoom: 'Aula studio',
    breakRoom: 'Pausa',
    generalVoice: 'Generale',
    events: 'Eventi',
  },
  ru: {
    textCategory: 'Текст',
    voiceCategory: 'Голос',
    infoCategory: 'Информация',
    chatCategory: 'Общение',
    general: 'общий',
    plans: 'планы',
    photos: 'фото',
    notes: 'конспекты',
    questions: 'вопросы',
    welcome: 'добро-пожаловать',
    announcements: 'объявления',
    introductions: 'знакомство',
    offTopic: 'оффтоп',
    lounge: 'Гостиная',
    gaming: 'Игры',
    studyRoom: 'Учебная комната',
    breakRoom: 'Перерыв',
    generalVoice: 'Общий',
    events: 'События',
  },
  ja: {
    textCategory: 'テキスト',
    voiceCategory: 'ボイス',
    infoCategory: 'インフォメーション',
    chatCategory: 'チャット',
    general: '一般',
    plans: '予定',
    photos: '写真',
    notes: 'ノート',
    questions: '質問',
    welcome: 'ようこそ',
    announcements: 'お知らせ',
    introductions: '自己紹介',
    offTopic: '雑談',
    lounge: 'ラウンジ',
    gaming: 'ゲーム',
    studyRoom: '自習室',
    breakRoom: '休憩',
    generalVoice: '一般',
    events: 'イベント',
  },
  tr: {
    textCategory: 'Metin',
    voiceCategory: 'Ses',
    infoCategory: 'Bilgi',
    chatCategory: 'Sohbet',
    general: 'genel',
    plans: 'planlar',
    photos: 'fotoğraflar',
    notes: 'notlar',
    questions: 'sorular',
    welcome: 'hoş-geldin',
    announcements: 'duyurular',
    introductions: 'tanışma',
    offTopic: 'konu-dışı',
    lounge: 'Salon',
    gaming: 'Oyun',
    studyRoom: 'Çalışma Odası',
    breakRoom: 'Mola',
    generalVoice: 'Genel',
    events: 'Etkinlikler',
  },
  pl: {
    textCategory: 'Tekst',
    voiceCategory: 'Głos',
    infoCategory: 'Informacje',
    chatCategory: 'Rozmowy',
    general: 'ogólny',
    plans: 'plany',
    photos: 'zdjęcia',
    notes: 'notatki',
    questions: 'pytania',
    welcome: 'powitanie',
    announcements: 'ogłoszenia',
    introductions: 'przedstaw-się',
    offTopic: 'luźne-rozmowy',
    lounge: 'Salon',
    gaming: 'Granie',
    studyRoom: 'Pokój nauki',
    breakRoom: 'Przerwa',
    generalVoice: 'Ogólny',
    events: 'Wydarzenia',
  },
};

/**
 * A template's channels with their names in one language: the server creator's.
 * Without a language (it isn't known which they speak), in English: `DEFAULT_LANGUAGE`.
 */
export function templateBlocks(
  template: ServerTemplate,
  lang?: Language | null,
): readonly TemplateBlock[] {
  const names = NAMES[lang ?? DEFAULT_LANGUAGE];
  return TEMPLATES[template].map((block): TemplateBlock => ({
    category: block.category === null ? null : names[block.category],
    channels: block.channels.map((channel): TemplateChannel => ({
      type: channel.type,
      name: normalizeChannelName(names[channel.name], channel.type),
    })),
  }));
}

/**
 * Servers a person can be in, on any plan (docs/06). Creating and joining count: it's what
 * fattens their READY and what it costs to keep them up to date.
 */
export const MAX_SERVERS_PER_USER = 100;

export const createGuildSchema = z.object({
  name: guildNameSchema,
  /** Without a template, as always: a `#general` and nothing else. */
  template: serverTemplateSchema.optional(),
  /**
   * In which language its channel names are created: the one the creator sees. Without it,
   * their account's or their request's (`Accept-Language`), and otherwise, English.
   */
  locale: languageSchema.optional(),
});

export const updateGuildSchema = z.object({
  name: guildNameSchema.optional(),
  systemChannelId: snowflakeSchema.nullable().optional(),
  /** A random message in the welcome channel when someone joins (bienvenida.ts). */
  welcomeMessages: z.boolean().optional(),
  defaultMessageNotifications: z.enum(['all', 'mentions']).optional(),
  // The server's security (docs/02, raid protection): the verification level,
  // the age to join and the automatic alert. The pause goes separately
  // (`PUT /guilds/:id/join-pause`).
  ...securityChangesSchema.shape,
});

export const createChannelSchema = z.object({
  type: z.enum(['text', 'voice', 'category']),
  name: channelNameSchema,
  parentId: snowflakeSchema.nullable().optional(),
  topic: z.string().trim().max(1024).nullable().optional(),
});

export const updateChannelSchema = z.object({
  name: channelNameSchema.optional(),
  topic: z.string().trim().max(1024).nullable().optional(),
  parentId: snowflakeSchema.nullable().optional(),
  /** Slowmode, in seconds (docs/02): 0 off, six hours at most. */
  rateLimitPerUser: z.number().int().min(0).max(MAX_SLOWMODE).optional(),
  nsfw: z.boolean().optional(),
  /** Voice only. 0 is no limit; 99 like in Discord. */
  userLimit: z.number().int().min(0).max(99).optional(),
});

/** Reordering is a single call with the whole list, not one per channel. */
export const reorderSchema = z.object({
  items: z
    .array(
      z.object({
        id: snowflakeSchema,
        position: z.number().int().min(0).max(1000),
        parentId: snowflakeSchema.nullable().optional(),
      }),
    )
    .min(1)
    .max(500),
});

/**
 * The order of your rail: your servers top to bottom, the whole list
 * (`PUT /users/@me/guild-positions`, docs/02 `rail_position`). No repeats.
 */
export const guildPositionsSchema = z.object({
  guildIds: z
    .array(snowflakeSchema)
    .max(MAX_SERVERS_PER_USER)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: 'A server cannot appear twice.',
    }),
});
export type GuildPositions = z.infer<typeof guildPositionsSchema>;

export const createRoleSchema = z.object({
  name: z.string().trim().min(1).max(100),
  /** A 24-bit integer. 0 = no colour of its own. */
  color: z.number().int().min(0).max(0xffffff).optional(),
  permissions: permissionBitsSchema.optional(),
  hoist: z.boolean().optional(),
  mentionable: z.boolean().optional(),
});

export const updateRoleSchema = createRoleSchema.partial();

export const upsertOverwriteSchema = z.object({
  targetType: z.enum(['role', 'member']),
  allow: permissionBitsSchema,
  deny: permissionBitsSchema,
});

export const createInviteSchema = z.object({
  /** 0 = unlimited uses. */
  maxUses: z.number().int().min(0).max(1000).optional(),
  /** 0 = doesn't expire. Seven days by default, like everywhere. */
  maxAgeSeconds: z
    .number()
    .int()
    .min(0)
    .max(30 * 24 * 3600)
    .optional(),
});

export const banSchema = z.object({
  reason: z.string().trim().max(512).nullable().optional(),
  /** Forever unless said otherwise. */
  expiresAt: z.iso.datetime().nullable().optional(),
});

export const listAuditSchema = z.object({
  before: snowflakeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export type CreateGuildInput = z.infer<typeof createGuildSchema>;
export type CreateChannelInput = z.infer<typeof createChannelSchema>;
export type CreateRoleInput = z.infer<typeof createRoleSchema>;
export type CreateInviteInput = z.infer<typeof createInviteSchema>;
export type UpdateChannelInput = z.infer<typeof updateChannelSchema>;

/**
 * The alphabet of invite codes.
 *
 * No 0/O, 1/l/I nor upper and lower case of the same sign: a code is dictated aloud and
 * copied by hand, and that's where invites get lost.
 */
export const INVITE_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';
export const INVITE_LENGTH = 8;

/**
 * The absolute cap of channels per server, the best plan's: reads use it as LIMIT. Each
 * server's comes from `getEntitlements(...).maxChannels` (docs/06).
 */
export const MAX_CHANNELS_PER_GUILD = 500;
export const MAX_ROLES_PER_GUILD = 100;

/** Reordering roles: the same shape as channels, without a category. */
export const reorderRolesSchema = z.object({
  items: z
    .array(z.object({ id: snowflakeSchema, position: z.number().int().min(1).max(1000) }))
    .min(1)
    .max(MAX_ROLES_PER_GUILD),
});

// --- What the client receives ---

/**
 * Who has an overwrite touching `VIEW_CHANNEL` on a channel or a category, and in which
 * direction: the ids (role or person) that grant it and the ones that deny it. A target
 * can show up in both lists if its overwrite does both.
 *
 * Only that bit and nothing else (October 2026): it's what the client needs to know who
 * sees the channel and paint its member list (`whoSeesChannel`), and docs/04's algorithm
 * resolves each bit separately, so it's enough for an exact result. The rest of the
 * overwrites (who can write, speak…) doesn't travel.
 */
export const viewOverwritesSchema = z.object({
  allow: z.array(snowflakeSchema),
  deny: z.array(snowflakeSchema),
});

/**
 * A server channel as **one specific person** sees it.
 *
 * `permissions` are theirs on that channel, already resolved with docs/04's algorithm: the
 * client doesn't recompute its own, it only shows or hides. Only the channels that person
 * can see travel; the others, for them, don't exist.
 */
export const serverChannelSchema = z.object({
  id: snowflakeSchema,
  guildId: snowflakeSchema,
  type: z.enum(['text', 'voice', 'category']),
  name: z.string(),
  topic: z.string().nullable(),
  position: z.number().int(),
  parentId: snowflakeSchema.nullable(),
  lastMessageId: snowflakeSchema.nullable(),
  /** Voice only: how many people fit. Null or 0, no limit. */
  userLimit: z.number().int().nullable(),
  /**
   * Slowmode, in seconds (docs/02): how long each person waits between messages. 0 off.
   * Without it, 0: an older gateway doesn't send it.
   */
  rateLimitPerUser: z.number().int().min(0).optional(),
  /**
   * Voice only: the status of the ongoing call ("Ranked, do not disturb"; docs/05, voice
   * channel status). Without it, there's none: it doesn't travel empty, and an older gateway
   * doesn't send it.
   */
  voiceStatus: z.string().optional(),
  permissions: z.string(),
  /**
   * This channel's (or category's) `VIEW_CHANNEL` overwrites, for the member list: who else
   * sees it. Without any, it doesn't travel.
   */
  viewOverwrites: viewOverwritesSchema.optional(),
  /**
   * Only on channels that are a ticket (docs/02, tickets): its number, its status and who
   * opened it and who handles it, to paint it as a ticket in the list. On the others it
   * doesn't travel, and an older gateway doesn't send it. What changes without rebuilding the
   * view (claiming, handing over) arrives with `CHANNEL_TICKET_UPDATE`.
   */
  ticket: channelTicketSchema.optional(),
});

export const roleSchema = z.object({
  id: snowflakeSchema,
  guildId: snowflakeSchema,
  name: z.string(),
  /** A 24-bit integer; 0 is "no colour of its own". */
  color: z.number().int(),
  permissions: z.string(),
  position: z.number().int(),
  hoist: z.boolean(),
  mentionable: z.boolean(),
  isEveryone: z.boolean(),
  /**
   * A bot's managed role (Klang 0.0.25, docs/02 "Bots y aplicaciones"): the application, which is
   * also the bot's user id. **Only sent on a managed role**. It isn't assigned to anyone nor
   * deleted while the bot is in (the API answers 400), and the web shows it with a lock; its
   * permissions can be changed. Optional when reading: an API or gateway before 0.0.25 doesn't
   * send it.
   */
  applicationId: snowflakeSchema.optional(),
});

/** What doesn't depend on the viewer: it goes the same to the whole server in `GUILD_UPDATE`. */
/** Who provides a server's lifetime Tier 1, and the number of their pass. */
export const serverOvertureSchema = z.object({
  userId: snowflakeSchema,
  number: z.int(),
});
export type ServerOverture = z.infer<typeof serverOvertureSchema>;

export const serverMetaSchema = z.object({
  id: snowflakeSchema,
  name: z.string(),
  iconUrl: z.string().nullable(),
  /**
   * The image at the top of the channel list. It travels whenever there is one, also
   * without a tier: it's the client that stops painting it with
   * `getEntitlements(...).guildBanner`, so it comes back on its own if the server regains the
   * tier (docs/06: it isn't deleted).
   */
  bannerUrl: z.string().nullable(),
  ownerId: snowflakeSchema.nullable(),
  systemChannelId: snowflakeSchema.nullable(),
  /**
   * Whether a welcome message shows in `systemChannelId` when someone joins
   * (bienvenida.ts). Optional when reading: an older API doesn't send it.
   */
  welcomeMessages: z.boolean().default(false),
  memberCount: z.number().int(),
  /** 0 free, 1 and 2 paid: it decides qualities and limits (entitlements.ts). */
  tier: z.number().int(),
  /** When that tier expires if nothing arrives before (failed payment, cancellation). */
  tierExpiresAt: z.string().nullable(),
  /**
   * Who gives it the lifetime Tier 1 with their Overture Pass (docs/06): it's shown in the
   * server. Optional when reading: an older API doesn't send it.
   */
  overture: serverOvertureSchema.nullable().default(null),
  /**
   * Raid protection (docs/02, raid protection): the verification level to write,
   * the minimum account age to join, whether the automatic alert is on and the joins pause,
   * if there is one. It's the same for everyone: the web uses this to explain why someone
   * can't write, and the invite dialog warns about the pause. With defaults: an older API
   * doesn't send it.
   */
  verificationLevel: verificationLevelSchema.default('none'),
  minAccountAgeSeconds: z.number().int().min(0).default(0),
  raidAlerts: z.boolean().default(false),
  /** The joins pause, if there is one and it's still on when sent (compare it with the clock). */
  joinsPause: joinsPauseSchema.nullable().default(null),
});

/**
 * A whole server, as one person sees it: the one in `READY` and `GUILD_CREATE`.
 *
 * `permissions` are theirs at server level (the ones that don't depend on a channel:
 * kicking, managing roles…). `me` is their member object inside the server.
 */
export const serverSchema = serverMetaSchema.extend({
  permissions: z.string(),
  channels: z.array(serverChannelSchema),
  roles: z.array(roleSchema),
  /**
   * Its own emojis (docs/02, server emojis): id, name and whether it moves, and
   * nothing else, because it goes in every member's READY. Empty by default: an older
   * gateway doesn't send them.
   */
  emojis: z.array(serverEmojiSchema).default([]),
  /**
   * Its own stickers (docs/02, server stickers): id, name, emoji and whether it
   * moves, and nothing else, like emojis. Empty by default: an older gateway doesn't send them.
   */
  stickers: z.array(serverStickerSchema).default([]),
  /**
   * Only in the `READY` (docs/03, threads): the active threads you follow in this server, at
   * most `READY_THREADS_PER_GUILD`, only of channels you see. A `GUILD_CREATE` doesn't carry
   * them: the client keeps the ones it has (and hides those whose channel it no longer sees).
   */
  threads: z.array(threadSchema).optional(),
  me: z.object({
    roleIds: z.array(snowflakeSchema),
    nickname: z.string().nullable(),
    joinedAt: z.string(),
    /**
     * Until when you're timed out (ISO), or null (docs/04, timeouts). This view's
     * `permissions` already come trimmed; this is to tell you how long you have left. In the
     * past, you no longer are. Without it, null: an older gateway doesn't send it.
     */
    communicationDisabledUntil: z.string().nullable().optional(),
    /**
     * Klang 0.0.28 (docs/03, the per-server profile): your profile in this server (P3), null where
     * you use the global one, and whether you allow DMs from its members (R3, only yours: it
     * never travels in someone else's member). Optional: a gateway from before 0.0.28 doesn't
     * send them (no per-server profile, DMs allowed).
     */
    avatarUrl: z.string().nullable().optional(),
    bannerUrl: z.string().nullable().optional(),
    bio: z.string().nullable().optional(),
    allowDms: z.boolean().optional(),
  }),
});

/** A person inside a server: the member list and its joins and changes. */
export const guildMemberSchema = z.object({
  guildId: snowflakeSchema,
  user: publicUserSchema,
  roleIds: z.array(snowflakeSchema),
  nickname: z.string().nullable(),
  joinedAt: z.string(),
  /**
   * Until when they're timed out (ISO), or null. A past time means they no longer are: it's
   * compared with the clock, no event arrives when it expires. Without it, null.
   */
  communicationDisabledUntil: z.string().nullable().optional(),
  /**
   * Klang 0.0.28 (P3): their avatar, banner and bio in this server, or null where they use the
   * global ones (`user`). Optional: an API or a gateway from before 0.0.28 doesn't send them.
   * Never `allow_dms` (R3) nor `request_since` (R2): those are only the person's.
   */
  avatarUrl: z.string().nullable().optional(),
  bannerUrl: z.string().nullable().optional(),
  bio: z.string().nullable().optional(),
});

export const inviteSchema = z.object({
  code: z.string(),
  guildId: snowflakeSchema,
  channelId: snowflakeSchema,
  inviterId: snowflakeSchema.nullable(),
  maxUses: z.number().int(),
  uses: z.number().int(),
  expiresAt: z.string().nullable(),
  createdAt: z.string(),
});

export type ViewOverwrites = z.infer<typeof viewOverwritesSchema>;
export type ServerChannel = z.infer<typeof serverChannelSchema>;
export type GuildRole = z.infer<typeof roleSchema>;
export type ServerMeta = z.infer<typeof serverMetaSchema>;
export type Server = z.infer<typeof serverSchema>;
export type GuildMember = z.infer<typeof guildMemberSchema>;
export type Invite = z.infer<typeof inviteSchema>;

/**
 * `GET /guilds/:id/presence-count`: the rail's tooltip. Online is approximate (a minute of
 * cache, the first 5000 members at most), as in an invite's preview.
 */
export interface PresenceCount {
  readonly memberCount: number;
  readonly onlineCount: number;
}
