/**
 * Servers' own emojis (docs/02, server emojis; October
 * 2026).
 *
 * They travel in a message's text like in Discord: `<:name:id>`, or `<a:name:id>` if it
 * moves. That's enough to paint them: the image is at `emojis/<id>` on the CDN, so they show
 * in any channel and in any DM even if the viewer isn't in the server they come from. In a
 * reaction they go without the angle brackets (`name:id`, `a:name:id`).
 *
 * This only **recognises**. Whether the writer can use that emoji (whether it's from a
 * server they're in) is decided by the API when sending; the ones they can't stay as `:name:`.
 */
import { z } from 'zod';

import { publicUserSchema, snowflakeSchema } from './user.js';

/** An emoji's name: unaccented letters, digits and `_`, 2 to 32. Unique in its server. */
export const EMOJI_NAME_PATTERN = /^[A-Za-z0-9_]{2,32}$/;
export const emojiNameSchema = z.string().regex(EMOJI_NAME_PATTERN, {
  message: 'An emoji name is 2 to 32 letters, digits or underscores.',
});

/**
 * 256 KB per emoji: a 128 px GIF with a few dozen frames easily fits, and it's what it weighs
 * every time someone sees it (docs/06: whatever costs bandwidth has a cap from day one).
 * Discord also stops at 256 KB.
 */
export const EMOJI_MAX_BYTES = 256 * 1024;

/** The best tier's cap: reads use it as LIMIT. Each server's, in `getEntitlements`. */
export const MAX_EMOJIS_PER_SERVER = 100;

/** PNG, JPEG, WebP or GIF; animated is a GIF, an animated WebP or an APNG (the file is checked). */
export const emojiFormatSchema = z.enum(['png', 'jpeg', 'webp', 'gif']);

/** Requesting the upload: the format and the size, which is signed in the URL (docs/09). */
export const createEmojiUploadSchema = z.object({
  format: emojiFormatSchema,
  size: z.number().int().min(1).max(EMOJI_MAX_BYTES),
});

/** Creating the emoji with what was uploaded: its name and the key the server gave. */
export const createEmojiSchema = z.object({
  name: emojiNameSchema,
  key: z.string().min(1).max(200),
});

export const updateEmojiSchema = z.object({ name: emojiNameSchema });

/**
 * An emoji as the client needs it to use it: in the `READY`, in every `GUILD_CREATE` and in
 * `GUILD_EMOJIS_UPDATE`. Just enough, because it goes in everyone's `READY` (docs/03,
 * emojis): who uploaded it and when are fetched in the settings.
 */
export const serverEmojiSchema = z.object({
  id: snowflakeSchema,
  name: z.string(),
  animated: z.boolean(),
});

/** In Server settings › Emojis: also who uploaded it (if they still exist). */
export const emojiWithAuthorSchema = serverEmojiSchema.extend({
  guildId: snowflakeSchema,
  user: publicUserSchema.nullable(),
  createdAt: z.string(),
});

export type ServerEmoji = z.infer<typeof serverEmojiSchema>;
export type EmojiWithAuthor = z.infer<typeof emojiWithAuthorSchema>;

/** Where the image lives in the storage: only by its id, without server or extension. */
export function emojiKey(id: string | bigint): string {
  return `emojis/${id.toString()}`;
}

/** The image's URL: the storage's public base (`R2_PUBLIC_BASE_URL`) and its key. */
export function emojiUrl(base: string, id: string): string {
  return `${base.replace(/\/+$/, '')}/${emojiKey(id)}`;
}

/** A custom emoji inside a text: its name, its id and whether it moves. */
export interface TextEmoji {
  readonly id: string;
  readonly name: string;
  readonly animated: boolean;
}

/** `<:name:id>` and `<a:name:id>`. */
const EMOJI_IN_TEXT = /<(a?):([A-Za-z0-9_]{2,32}):(\d{1,20})>/g;

/** The same, anchored where it's being read (for Markdown, which skips it whole). */
export const EMOJI_IN_TEXT_STICKY = /<a?:[A-Za-z0-9_]{2,32}:\d{1,20}>/y;

/** What's inside code isn't an emoji: it's what someone is showing. */
const CODE = /```[\s\S]*?```|`[^`\n]*`/g;

/** The stretches of the text that aren't code, as `[from, to)`. */
function outsideCode(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  let from = 0;
  for (const code of text.matchAll(CODE)) {
    if (code.index > from) ranges.push([from, code.index]);
    from = code.index + code[0].length;
  }
  if (from < text.length) ranges.push([from, text.length]);
  return ranges;
}

/**
 * Replaces each custom emoji outside code with whatever `decide` says (its corrected wire
 * form, or `:name:` if it can't be used). The rest of the text isn't touched.
 */
export function replaceCustomEmojis(text: string, decide: (emoji: TextEmoji) => string): string {
  let result = '';
  let from = 0;
  for (const [start, end] of outsideCode(text)) {
    result += text.slice(from, start);
    result += text
      .slice(start, end)
      .replaceAll(EMOJI_IN_TEXT, (_all, a: string, name: string, id: string) =>
        decide({ id, name, animated: a === 'a' }),
      );
    from = end;
  }
  return result + text.slice(from);
}

/** How many distinct emojis are looked at in a message at most (4000 characters give about 180). */
export const MAX_DISTINCT_EMOJIS_PER_MESSAGE = 200;

/** A text's custom emojis (outside code), without repeats, in order of appearance. */
export function parseCustomEmojis(text: string): TextEmoji[] {
  const seen = new Map<string, TextEmoji>();
  replaceCustomEmojis(text, (emoji) => {
    if (!seen.has(emoji.id) && seen.size < MAX_DISTINCT_EMOJIS_PER_MESSAGE) {
      seen.set(emoji.id, emoji);
    }
    return '';
  });
  return [...seen.values()];
}

/** An emoji's wire form: `<:name:id>` or `<a:name:id>`. */
export function emojiWireForm(emoji: TextEmoji): string {
  return `<${emoji.animated ? 'a' : ''}:${emoji.name}:${emoji.id}>`;
}

/** A piece of text split by the custom emojis. */
export type EmojiToken =
  { readonly type: 'text'; readonly text: string } | ({ readonly type: 'emoji' } & TextEmoji);

/**
 * Splits the text by the custom emojis to paint it (each one, an `<img>`). It's called on
 * the Markdown's text leaves, which has already set code aside.
 */
export function tokenizeCustomEmojis(text: string): EmojiToken[] {
  const tokens: EmojiToken[] = [];
  let from = 0;
  for (const match of text.matchAll(EMOJI_IN_TEXT)) {
    const [all, a, name, id] = match;
    if (name === undefined || id === undefined) continue;
    if (match.index > from) {
      tokens.push({ type: 'text', text: text.slice(from, match.index) });
    }
    tokens.push({ type: 'emoji', id, name, animated: a === 'a' });
    from = match.index + all.length;
  }
  if (from < text.length) tokens.push({ type: 'text', text: text.slice(from) });
  return tokens;
}

/** The text with each custom emoji as `:name:`: for notices, notifications and quotes. */
export function emojisAsText(text: string): string {
  return text.replaceAll(EMOJI_IN_TEXT, (_all, _a: string, name: string) => `:${name}:`);
}

// --- Emojis Unicode ---

/** What makes a grapheme an emoji: a pictograph, a flag or a keycap (1️⃣). */
const PICTOGRAPH = /\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]️?⃣/u;

/**
 * Made on first use, not when the module loads: React Native's engine (Hermes) has no
 * `Intl.Segmenter`, and the mobile app installs a polyfill at startup (docs/19). Created at import
 * time, it would break every module that imports this one before the polyfill runs.
 */
let segmenter: Intl.Segmenter | undefined;
function graphemeSegmenter(): Intl.Segmenter {
  segmenter ??= new Intl.Segmenter('es', { granularity: 'grapheme' });
  return segmenter;
}

/** A text's graphemes, as the reader counts them. */
export function graphemesOf(text: string): string[] {
  return [...graphemeSegmenter().segment(text)].map((s) => s.segment);
}

/** Whether a grapheme is a Unicode emoji. */
export function isUnicodeEmoji(grapheme: string): boolean {
  return PICTOGRAPH.test(grapheme);
}

/**
 * How many emojis a message has at most to be shown big, like in Discord: with more, it's
 * a wall and not a face.
 */
export const MAX_JUMBO_EMOJIS = 27;

/**
 * Whether the message carries nothing but emojis (custom or Unicode) and spaces: then
 * they're painted big. One with text, code or more than `MAX_JUMBO_EMOJIS`, no.
 */
export function isOnlyEmojis(text: string): boolean {
  const trimmed = text.trim();
  // The normal case, by far: a message with letters. It's discarded without splitting
  // anything (it's checked on every message that's painted).
  if (
    trimmed === '' ||
    trimmed.length > 2000 ||
    /[\p{L}\p{N}]/u.test(trimmed.replaceAll(EMOJI_IN_TEXT, ''))
  ) {
    // A keycap's digits (1️⃣) are emoji: those go on the long path.
    if (!/[#*0-9]️?⃣/u.test(trimmed)) return false;
  }
  let count = 0;
  for (const token of tokenizeCustomEmojis(trimmed)) {
    if (token.type === 'emoji') {
      count += 1;
      if (count > MAX_JUMBO_EMOJIS) return false;
      continue;
    }
    // Grapheme by grapheme, stopping at the first one that isn't valid: without splitting the whole text.
    for (const { segment } of graphemeSegmenter().segment(token.text)) {
      if (/^\s+$/u.test(segment)) continue;
      if (!isUnicodeEmoji(segment)) return false;
      count += 1;
      if (count > MAX_JUMBO_EMOJIS) return false;
    }
  }
  return count > 0;
}

// --- Reactions ---

/** A custom emoji in a reaction: `name:id` or `a:name:id`, without angle brackets. */
const CUSTOM_REACTION = /^(a:)?([A-Za-z0-9_]{2,32}):(\d{1,20})$/;

export type ReactionEmoji =
  { readonly kind: 'unicode'; readonly emoji: string } | ({ readonly kind: 'custom' } & TextEmoji);

/** Which emoji a reaction's is, or null if it's neither a Unicode emoji nor a custom one. */
export function parseReactionEmoji(text: string): ReactionEmoji | null {
  const custom = CUSTOM_REACTION.exec(text);
  if (custom?.[2] !== undefined && custom[3] !== undefined) {
    return { kind: 'custom', id: custom[3], name: custom[2], animated: custom[1] === 'a:' };
  }
  const graphemes = graphemesOf(text);
  if (graphemes.length === 1 && isUnicodeEmoji(text)) return { kind: 'unicode', emoji: text };
  return null;
}

/** How a reaction with a custom emoji is stored and travels. */
export function reactionText(emoji: TextEmoji): string {
  return `${emoji.animated ? 'a:' : ''}${emoji.name}:${emoji.id}`;
}
