import { tokenizeMentions } from '@klang/shared';

/**
 * Mentions as they read, for where a message goes as one line without pills: a reply's quote
 * and "Copy text". `<@1>` becomes `@Ana` and `<@&2>` `@Moderación`, with the names the client
 * already has (the place's members and roles). What it doesn't know gets the same words a
 * message's pill uses (`@someone`, `@deleted role`), so the quote and the message say the same.
 *
 * Pure, so it can be tested. The channels (`<#id>`) go through `withReadableChannels`.
 */

/** What each person and role is called here; null if it isn't known. */
export interface MentionNames {
  readonly user: (id: string) => string | null;
  readonly role: (id: string) => string | null;
}

/** What goes after the `@` when the name isn't known. */
export interface UnknownMentionNames {
  readonly user: string;
  readonly role: string;
}

export function withReadableMentions(
  text: string,
  names: MentionNames,
  unknown: UnknownMentionNames,
): string {
  // Without `<@` there's nothing to change (a loose `@everyone` stays as it is).
  if (!text.includes('<@')) return text;
  return tokenizeMentions(text)
    .map((piece) => {
      if (piece.type === 'text') return piece.text;
      if (piece.type === 'everyone') return '@everyone';
      const name = piece.type === 'role' ? names.role(piece.id) : names.user(piece.id);
      return `@${name ?? (piece.type === 'role' ? unknown.role : unknown.user)}`;
    })
    .join('');
}
