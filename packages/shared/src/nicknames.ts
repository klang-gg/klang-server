/**
 * Per-server nicknames (docs/02, `guild_members.nickname`; docs/04, bits 26 and 27), like
 * in Discord: everyone their own with `CHANGE_NICKNAME`, and other people's whoever has
 * `MANAGE_NICKNAMES` and is above them in the hierarchy. Servers only.
 *
 * The same rule in the API (which decides) and in the interface (which shows or hides the
 * option). Pure, like `permissions.ts`.
 */
import { z } from 'zod';

import {
  Permission,
  computePermissions,
  isAbove,
  has,
  type GuildContext,
  type MemberContext,
} from './permissions.js';

/** Characters at most (code points: an emoji counts as one). Discord's cap. */
export const NICKNAME_MAX_LENGTH = 32;

/**
 * What doesn't fit in a single-line name: control characters (line breaks and tabs
 * included) and the marks that change text direction, which would make the nickname paint
 * over what's next to it. The zero-width joiner is fine: without it composite emojis break.
 */
const NOT_IN_A_NAME = /[\p{Cc}‪-‮⁦-⁩]/u;

/**
 * Something visible: a nickname made only of odd spaces or invisible characters (zero
 * width, marks that paint nothing) would leave the person without a name in the list.
 * Separately, the "fillers" Unicode counts as letters but aren't visible (the hangul ones
 * and blank braille): they're the usual ones for leaving a blank name.
 */
const SOMETHING_VISIBLE = /[^\p{Cf}\p{Z}\p{M}ᅟᅠ⠀ㅤﾠ]/u;

/** How long a nickname is, as the field's counter counts it. */
export function nicknameLength(text: string): number {
  return Array.from(text).length;
}

/**
 * A nickname's text: one line, no spaces at the ends, 1 to 32. Empty means removing it.
 * The cap before trimming is only there to avoid reading a huge body.
 */
export const nicknameTextSchema = z
  .string()
  .max(NICKNAME_MAX_LENGTH * 10)
  .trim()
  .refine((text) => !NOT_IN_A_NAME.test(text), {
    message: 'A nickname is a single line of text.',
  })
  .refine((text) => text === '' || SOMETHING_VISIBLE.test(text), {
    message: 'A nickname needs at least one visible character.',
  })
  .refine((text) => nicknameLength(text) <= NICKNAME_MAX_LENGTH, {
    message: `A nickname is ${String(NICKNAME_MAX_LENGTH)} characters at most.`,
  });

/**
 * `PATCH /guilds/:id/members/@me` and `PATCH /guilds/:id/members/:userId`. `null` or empty
 * remove it. Closed: other fields (roles, voice) have their own route, and what isn't
 * understood isn't silently ignored.
 */
export const updateNicknameSchema = z.strictObject({
  nick: nicknameTextSchema
    .nullable()
    .transform((text) => (text === null || text === '' ? null : text)),
});

export type UpdateNickname = z.output<typeof updateNicknameSchema>;

/**
 * Whether `actor` can change (or remove) `target`'s nickname in this server.
 *
 * - **Their own**: with `CHANGE_NICKNAME` (it comes in `@everyone` by default). The owner
 *   and `ADMINISTRATOR` always have it; someone timed out loses it, like everything else.
 * - **Someone else's**: with `MANAGE_NICKNAMES` and above them in the hierarchy
 *   (`isAbove`: a tie isn't enough, and only the owner changes the owner's). The
 *   owner, anyone's.
 * - In a DM or a group there are no nicknames.
 */
export function canChangeNickname(
  actor: MemberContext,
  target: MemberContext,
  guild: GuildContext,
  now: number = Date.now(),
): boolean {
  if (guild.type !== 'server') return false;

  const permissions = (): bigint => computePermissions({ member: actor, guild, now });
  if (actor.userId === target.userId) return has(permissions(), Permission.CHANGE_NICKNAME);

  if (!isAbove(actor, target, guild)) return false;
  if (guild.ownerId === actor.userId) return true;
  return has(permissions(), Permission.MANAGE_NICKNAMES);
}
