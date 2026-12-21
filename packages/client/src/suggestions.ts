/**
 * The suggestions when typing `@`, `#` and `:` (the composer and a message's editor): what's
 * being searched and what stays in the field when picking. The pure part, without React; the
 * hook and the list are in components/suggestions.tsx.
 *
 * What's picked is written as it reads (`@Ana`, `#general`, `:gato:`) and noted in a map
 * "what is seen → its wire form", which `toWireForm` undoes on send.
 */

/**
 * Something that can be mentioned (a person, a role, everyone or a channel) or an emoji of
 * your servers, which is suggested when typing `:nam`.
 */
/** What a mention search needs of a candidate: its kind, its id and its name. */
export interface MentionCandidateBase {
  readonly kind: 'user' | 'role' | 'everyone' | 'channel' | 'emoji';
  readonly id: string;
  /** What's written after the @ and what's seen in the field. */
  readonly name: string;
}

export interface MentionCandidate extends MentionCandidateBase {
  /** Below the name, in grey: the username, or "Notifies…". */
  readonly detail?: string;
  readonly avatarUrl?: string | null;
  readonly accentColor?: number | null;
  readonly color?: number | null;
  /** A voice channel (with its speaker instead of the hash). */
  readonly voice?: boolean;
  /** A bot (docs/12, 11.4): its tag goes next to its name, as everywhere. */
  readonly bot?: boolean;
  /** An emoji that moves. */
  readonly animated?: boolean;
}

export interface MentionQuery {
  readonly start: number;
  readonly query: string;
  /** `@` for people and roles; `#` for channels; `:` for your servers' emojis. */
  readonly sign: '@' | '#' | ':';
}

/** `:nam`, with two letters at least (with one they'd all show), with nothing stuck before it. */
const EMOJI_QUERY = /(^|[\s(])(:)([A-Za-z0-9_]{2,32})$/;

/** What's being typed after an @, a # or a colon, if the cursor is right after it. */
export function mentionQuery(
  text: string,
  cursor: number,
  signs: { readonly at: boolean; readonly hash: boolean },
): MentionQuery | null {
  const before = text.slice(0, cursor);
  const emoji = EMOJI_QUERY.exec(before);
  if (emoji?.[3] !== undefined) {
    return { start: cursor - emoji[3].length - 1, query: emoji[3], sign: ':' };
  }
  const match = /(^|\s)([@#])([^\s@#]{0,32})$/.exec(before);
  if (!match) return null;
  const sign = match[2] === '#' ? '#' : '@';
  if ((sign === '@' && !signs.at) || (sign === '#' && !signs.hash)) return null;
  const query = match[3] ?? '';
  return { start: cursor - query.length - 1, query, sign };
}

/**
 * What to do if what's about to be written is already in the map with something else (two
 * "Ana"): `sustituir` notes it on top (the composer, as always); `token` leaves the new one
 * with its wire form, so as not to change who the existing one points to (the editor, like
 * `toReadableForm`).
 */
export type OnClash = 'replace' | 'token';

/**
 * What's seen in the field for a server emoji: `:name:`, and on send it's converted into
 * `<:name:id>`. If there's already another one with that name in the draft (from another
 * server), `:name~2:`, as in Discord.
 */
export function visibleEmojiName(
  mentions: Map<string, string>,
  emoji: { readonly id: string; readonly name: string; readonly animated: boolean },
): string {
  const token = `<${emoji.animated ? 'a' : ''}:${emoji.name}:${emoji.id}>`;
  for (let n = 1; ; n += 1) {
    const seen = n === 1 ? `:${emoji.name}:` : `:${emoji.name}~${String(n)}:`;
    const existing = mentions.get(seen);
    if (existing === undefined || existing === token) {
      mentions.set(seen, token);
      return seen;
    }
  }
}

/**
 * The text with the candidate in place of what was being searched (from `query.desde` to the
 * cursor), a space after it, and where the cursor ends up. It notes in `mentions` what is
 * seen.
 */
export function applyCandidate(
  text: string,
  cursor: number,
  query: MentionQuery,
  candidate: MentionCandidate,
  mentions: Map<string, string>,
  onClash: OnClash = 'replace',
): { readonly text: string; readonly cursor: number } {
  let seen: string;
  if (candidate.kind === 'emoji') {
    seen = visibleEmojiName(mentions, {
      id: candidate.id,
      name: candidate.name,
      animated: candidate.animated === true,
    });
  } else {
    const token =
      candidate.kind === 'everyone'
        ? '@everyone'
        : candidate.kind === 'role'
          ? `<@&${candidate.id}>`
          : candidate.kind === 'channel'
            ? `<#${candidate.id}>`
            : `<@${candidate.id}>`;
    seen = `${candidate.kind === 'channel' ? '#' : '@'}${candidate.name}`;
    if (candidate.kind !== 'everyone') {
      const existing = mentions.get(seen);
      if (onClash === 'token' && existing !== undefined && existing !== token) seen = token;
      else mentions.set(seen, token);
    }
  }
  return {
    text: `${text.slice(0, query.start)}${seen} ${text.slice(cursor)}`,
    cursor: query.start + seen.length + 1,
  };
}

/**
 * "Mention" from a person's menu: their `@name` at the end of what's typed (after a space, if
 * it doesn't end in one), as if it had been picked from the list, and the map learns its wire
 * form. Idempotent, so it can go inside a state updater.
 */
export function appendMention(
  text: string,
  user: { readonly id: string; readonly name: string },
  mentions: Map<string, string>,
): string {
  const seen = `@${user.name}`;
  mentions.set(seen, `<@${user.id}>`);
  return `${text}${text === '' || /\s$/.test(text) ? '' : ' '}${seen} `;
}
