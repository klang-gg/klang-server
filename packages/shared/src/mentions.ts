/**
 * Mentions inside a message's text.
 *
 * They travel in the content itself as `<@id>` (person), `<@&id>` (role) and `@everyone`,
 * just like in Discord: the text is still plain text, any client knows how to paint it,
 * and the visible name is resolved when painting, so renaming yourself doesn't leave old
 * mentions with the previous name.
 *
 * This only **recognises**. Whether the mention is valid —whether that person is in the
 * server, whether the role can be mentioned, whether the writer has `MENTION_EVERYONE`— is
 * decided by the API, which is the one that knows who's who.
 */

/** Cap of distinct mentions per message: more than this is spam, not conversation. */
export const MAX_MENTIONS = 50;

const USER = /<@(\d{1,20})>/g;
const ROLE = /<@&(\d{1,20})>/g;

/**
 * `@everyone` as a standalone word: it doesn't count inside an email (`yo@everyone.com`) nor
 * stuck to another word.
 */
const EVERYONE = /(^|[^\w@.])@everyone(?![\w])/;

export interface ParsedMentions {
  readonly userIds: readonly string[];
  readonly roleIds: readonly string[];
  readonly everyone: boolean;
}

function distinct(pattern: RegExp, text: string): string[] {
  const seen = new Set<string>();
  for (const match of text.matchAll(pattern)) {
    const id = match[1];
    if (id !== undefined) seen.add(id);
    if (seen.size >= MAX_MENTIONS) break;
  }
  return [...seen];
}

/**
 * What's mentioned in a text.
 *
 * What goes inside code (`` `like this` `` or in a block) doesn't count: whoever pastes a
 * snippet with `@everyone` inside is showing code, not calling everyone.
 */
export function parseMentions(content: string): ParsedMentions {
  const withoutCode = content.replaceAll(/```[\s\S]*?```/g, ' ').replaceAll(/`[^`\n]*`/g, ' ');

  return {
    userIds: distinct(USER, withoutCode),
    roleIds: distinct(ROLE, withoutCode),
    everyone: EVERYONE.test(withoutCode),
  };
}

/** A piece of already split text: loose text or a mention. */
export type MentionToken =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'user'; readonly id: string }
  | { readonly type: 'role'; readonly id: string }
  | { readonly type: 'everyone' };

const ANY_MENTION = /<@(&?)(\d{1,20})>|@everyone(?![\w])/g;

/**
 * Splits the text into pieces to paint it, without `dangerouslySetInnerHTML`.
 *
 * The client paints each piece as a React node: the text escaped by React and the mentions
 * as pills. That way there's no HTML to sanitise because HTML is never generated.
 */
export function tokenizeMentions(content: string): MentionToken[] {
  const tokens: MentionToken[] = [];
  let from = 0;

  for (const match of content.matchAll(ANY_MENTION)) {
    const start = match.index;
    const previous = start > 0 ? content.charAt(start - 1) : '';

    // An @everyone stuck to a word isn't a mention: it's part of what was written.
    if (match[0] === '@everyone' && /[\w@.]/.test(previous)) continue;

    if (start > from) tokens.push({ type: 'text', text: content.slice(from, start) });

    const id = match[2];
    if (id === undefined) tokens.push({ type: 'everyone' });
    else tokens.push(match[1] === '&' ? { type: 'role', id } : { type: 'user', id });

    from = start + match[0].length;
  }

  if (from < content.length) tokens.push({ type: 'text', text: content.slice(from) });
  return tokens;
}

/** A piece of text split by channel mentions: loose text or a `<#id>`. */
export type ChannelMentionToken =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'channel'; readonly id: string };

const CHANNEL = /<#(\d{1,20})>/g;

/**
 * Splits the text by channel mentions (`<#id>`, like Discord). They notify nobody: they're
 * a link to the channel, and the name is set by whoever paints it with what they can see
 * (of a channel they don't see, they don't even know the name: nothing leaks).
 */
export function tokenizeChannelMentions(content: string): ChannelMentionToken[] {
  const tokens: ChannelMentionToken[] = [];
  let from = 0;
  for (const match of content.matchAll(CHANNEL)) {
    const id = match[1];
    if (id === undefined) continue;
    if (match.index > from) {
      tokens.push({ type: 'text', text: content.slice(from, match.index) });
    }
    tokens.push({ type: 'channel', id });
    from = match.index + match[0].length;
  }
  if (from < content.length) tokens.push({ type: 'text', text: content.slice(from) });
  return tokens;
}
