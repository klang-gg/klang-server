/**
 * A message's length against its limit (Klang 0.0.28.1; docs/08, the composer), for the web
 * and the phone.
 *
 * The limit is `MESSAGE_MAX_LENGTH` (4000) on every plan, and the API counts the text as it goes
 * out: with the mentions, channels and emojis in their wire form (`<@1>`, `<#3>`, `<:gato:4>`),
 * in code points (Zod's `max`: an emoji like 🐛 is one, not JavaScript's two). The composer counts
 * the same thing, so its counter and the API never disagree.
 */
import { ErrorCode, MESSAGE_MAX_LENGTH } from '@klang/shared';

import { convertTypedChannels } from './channel-mentions.js';
import { convertTypedEmojis, type ServerEmojis } from './emojis.js';
import { toWireForm } from './readable-edit.js';
import type { MentionCandidateBase } from './suggestions.js';

/** The counter shows from here on, as a bot form's fields: at 80 % of the limit. */
export const MESSAGE_COUNTER_FROM = Math.floor(MESSAGE_MAX_LENGTH * 0.8);

export interface MessageLength {
  /** The length that counts: the text in its wire form, in code points. */
  readonly length: number;
  /** Whether the counter shows (near the limit, or over it). */
  readonly counting: boolean;
  /** How many characters too many: 0 within the limit. Over it, it can't be sent. */
  readonly over: number;
}

/** A text far from the counter: no need to work out its wire form to know. */
export const NOT_COUNTING: MessageLength = { length: 0, counting: false, over: 0 };

/**
 * The most a mention, a channel or an emoji grows on going out: `@a` → `<@` + 20 digits + `>`,
 * `:ab:` → `<a:ab:` + 20 digits + `>`. Counted per `@`, `#` and `:`, it's a ceiling.
 */
const MAX_GROWTH_PER_SIGN = 25;

/**
 * Whether what's typed could reach the counter once in its wire form. False is certain (the
 * ceiling stays below it), so the composer doesn't convert the text on every key for nothing.
 */
export function mayReachCounter(typed: string): boolean {
  if (typed.length >= MESSAGE_COUNTER_FROM) return true;
  let signs = 0;
  for (let i = 0; i < typed.length; i++) {
    const unit = typed.charCodeAt(i);
    // `#`, `:` and `@`.
    if (unit === 0x23 || unit === 0x3a || unit === 0x40) signs++;
  }
  return typed.length + signs * MAX_GROWTH_PER_SIGN >= MESSAGE_COUNTER_FROM;
}

/** Code points, as Zod counts them: a surrogate pair is one. Without making an array. */
function codePoints(text: string): number {
  let count = text.length;
  for (let i = 0; i < text.length - 1; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        count--;
        i++;
      }
    }
  }
  return count;
}

export function messageLength(wire: string): MessageLength {
  const length = codePoints(wire);
  return {
    length,
    counting: length >= MESSAGE_COUNTER_FROM,
    over: Math.max(0, length - MESSAGE_MAX_LENGTH),
  };
}

/**
 * Whether the API refused a message (sending or editing it) for being too long: its `400`
 * `INVALID_BODY` with a problem on `content`. The only one `content` can have from the composer,
 * which always sends a string; an empty message is refused with another shape (`details.content`).
 */
export function isMessageTooLong(code: number, details: unknown): boolean {
  return (
    code === ErrorCode.INVALID_BODY &&
    Array.isArray(details) &&
    details.some(
      (issue: unknown) =>
        typeof issue === 'object' &&
        issue !== null &&
        (issue as { path?: unknown }).path === 'content',
    )
  );
}

/**
 * A message as it goes out: what was picked in the suggestions (`mentions`), the `#channels`
 * and the `:emojis:` typed by hand, in their wire form. The composer and editing send this, and
 * count it (the web and the phone).
 */
export function messageWire(
  typed: string,
  mentions: ReadonlyMap<string, string>,
  searchChannels: ((query: string) => readonly MentionCandidateBase[]) | undefined,
  servers: readonly ServerEmojis[],
): string {
  return convertTypedEmojis(
    convertTypedChannels(toWireForm(typed, mentions), searchChannels),
    servers,
  );
}
