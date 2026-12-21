import { tokenizeChannelMentions, tokenizeCustomEmojis, tokenizeMentions } from '@klang/shared';

/**
 * Editing a message without seeing its IDs (like Discord): `<@1>` is edited as `@Ana`,
 * `<@&2>` as `@Moderación`, `<#3>` as `#general` and `<:gato:4>` as `:gato:`. On save it's
 * undone with `toWireForm`, the same one the composer uses for what was picked in its
 * suggestions.
 */

/** What each thing is called by its id; null if unknown (the token is left as is). */
export interface EditNames {
  readonly user: (id: string) => string | null;
  readonly role: (id: string) => string | null;
  readonly channel: (id: string) => string | null;
}

export interface ReadableText {
  readonly text: string;
  /** What is seen (`@Ana`) → its wire form (`<@1>`). */
  readonly mentions: Map<string, string>;
}

/**
 * A message's content as it reads. If two different things would look the same (two
 * `#test` channels), the second keeps its token: on save we wouldn't know which one it was.
 */
export function toReadableForm(content: string, names: EditNames): ReadableText {
  const mentions = new Map<string, string>();
  const readable = (seen: string, token: string): string => {
    const existing = mentions.get(seen);
    if (existing !== undefined && existing !== token) return token;
    mentions.set(seen, token);
    return seen;
  };

  const emojis = (text: string): string =>
    tokenizeCustomEmojis(text)
      .map((piece) =>
        piece.type === 'text'
          ? piece.text
          : readable(`:${piece.name}:`, `<${piece.animated ? 'a' : ''}:${piece.name}:${piece.id}>`),
      )
      .join('');

  const channels = (text: string): string =>
    tokenizeChannelMentions(text)
      .map((piece) => {
        if (piece.type === 'text') return emojis(piece.text);
        const name = names.channel(piece.id);
        return name === null ? `<#${piece.id}>` : readable(`#${name}`, `<#${piece.id}>`);
      })
      .join('');

  const text = tokenizeMentions(content)
    .map((piece) => {
      if (piece.type === 'text') return channels(piece.text);
      if (piece.type === 'everyone') return '@everyone';
      const token = piece.type === 'role' ? `<@&${piece.id}>` : `<@${piece.id}>`;
      const name = piece.type === 'role' ? names.role(piece.id) : names.user(piece.id);
      return name === null ? token : readable(`@${name}`, token);
    })
    .join('');

  return { text, mentions };
}

/**
 * The text with the mentions converted to their wire form. The keys are what is seen in the
 * field, with its sign: `@Ana` or `#general`.
 */
export function toWireForm(text: string, mentions: ReadonlyMap<string, string>): string {
  // From longest to shortest: `@Ana María` before "@Ana", or the second would eat the
  // beginning of the first.
  const seen = [...mentions.keys()].sort((a, b) => b.length - a.length);
  let result = text;
  for (const visible of seen) {
    const token = mentions.get(visible);
    if (token !== undefined) result = result.split(visible).join(token);
  }
  return result;
}
