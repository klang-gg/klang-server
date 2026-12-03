/**
 * Invites: how they're recognised in a message, what's shown of them and how one is sent
 * to someone.
 *
 * The link is `<web origin>/invite/<code>` (built by the invite dialog and by the API when
 * sending it). It's recognised here, and not in the web, because both sides need it: the
 * web to paint it as a card and the API (link previews) so as not to treat it as any link.
 */
import { z } from 'zod';

import { INVITE_PATH } from './desktop-links.js';
import { snowflakeSchema } from './user.js';

export { INVITE_PATH };

/**
 * The old one, from when the web's URLs were in Spanish. The web redirects it to the new
 * one (apps/web/src/lib/old-routes.ts), and it's still recognised here so that an old
 * link pasted in a message gets its card. It can be removed together with that redirect.
 */
const LEGACY_INVITE_PATH = '/invitacion/';

/** One or the other, for the regular expressions (neither has special characters). */
const PATHS = `(?:${INVITE_PATH}|${LEGACY_INVITE_PATH})`;

/**
 * What a code can be: the generated one (8 from `INVITE_ALPHABET`) and the Tier 2 custom
 * invite (up to 32, `enlace-personalizado.ts`). The same cap as the API's params.
 */
const CODE_PATTERN = '[A-Za-z0-9-]{1,32}';

/** Cards per message, at most: a message with twenty links isn't an invite. */
export const MAX_INVITE_CARDS = 3;

function escapeRegex(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The Klang invites there are in a text, without repeats and in order.
 *
 * `host` is the web's (`location.host` on the client, `WEB_ORIGIN`'s in the API): an
 * `/invite/` on another domain isn't ours and isn't painted as if it were. The link has to
 * end there (end of text, a space or closing punctuation): an `/invite/abc/whatever` isn't
 * an invite.
 */
export function findInviteCodes(text: string, host: string): string[] {
  if (!text.includes(INVITE_PATH) && !text.includes(LEGACY_INVITE_PATH)) {
    return [];
  }
  const pattern = new RegExp(
    `https?://${escapeRegex(host)}${PATHS}(${CODE_PATTERN})(?=$|[\\s)\\]}>.,;:!?'"»])`,
    'gi',
  );
  const codes: string[] = [];
  for (const match of text.matchAll(pattern)) {
    const code = match[1];
    if (code !== undefined && !codes.includes(code)) codes.push(code);
    if (codes.length === MAX_INVITE_CARDS) break;
  }
  return codes;
}

/** Whether the message is nothing but an invite link: then only the card is shown. */
export function isOnlyAnInvite(text: string, host: string): boolean {
  return new RegExp(`^https?://${escapeRegex(host)}${PATHS}${CODE_PATTERN}$`, 'i').test(
    text.trim(),
  );
}

export function inviteLink(origin: string, code: string): string {
  return `${origin.replace(/\/+$/, '')}${INVITE_PATH}${code}`;
}

/**
 * What's shown of an invite to someone who isn't in yet (`GET /invites/:code`, and
 * without a session `GET /public/invites/:code`, which is the same).
 *
 * Only what's needed to decide whether to join: no channels, roles or member list. The
 * banner, only if the server has the tier that allows it (docs/06: if it drops, it stays
 * stored but isn't shown, here neither). Of the inviter, their name and their avatar in
 * that server, and only while they're still in it: what anyone who joins sees.
 */
export const invitePreviewSchema = z.object({
  code: z.string(),
  guild: z.object({
    id: z.string(),
    name: z.string(),
    iconUrl: z.string().nullable(),
    bannerUrl: z.string().nullable(),
    memberCount: z.number().int(),
    /** Approximate and cached for a minute: it's to get an idea, not a live counter. */
    onlineCount: z.number().int(),
  }),
  /** Whoever created it, if still in the server; if not (or the account was deleted), `null`. */
  inviter: z
    .object({
      displayName: z.string(),
      avatarUrl: z.string().nullable(),
    })
    .nullable(),
  expiresAt: z.string().nullable(),
  /**
   * If it was created from a voice channel (October 2026), that channel: accepting it puts
   * you in it if you can join (docs/05, voice channel invites). `null` for text ones.
   *
   * The name and who's inside, only if `@everyone` sees the channel: of a private one not
   * even its name is said (`name` and `inside` to `null`). Who's inside is their name and
   * their avatar, as in the voice list they'll see on joining; never their ids.
   */
  voiceChannel: z
    .object({
      id: z.string(),
      name: z.string().nullable(),
      inside: z
        .object({
          count: z.number().int(),
          /** The first ones, at most `MAX_VOICE_PEOPLE_IN_INVITE`. */
          people: z.array(z.object({ displayName: z.string(), avatarUrl: z.string().nullable() })),
        })
        .nullable(),
    })
    .nullable()
    // Optional: an older API doesn't send it, and the preview still works.
    .optional(),
  /**
   * The server's raid protection (docs/02), what someone arriving needs to know before
   * pressing: whether joins are paused (`until`, or `null` if until they're resumed) and the
   * minimum account age it requires. That way the invite page says so without creating a
   * guest account that couldn't join. Optional: an older API doesn't send them.
   */
  joinsPaused: z.object({ until: z.string().nullable() }).nullable().optional(),
  minAccountAgeSeconds: z.number().int().min(0).optional(),
});

/** How many people of a voice channel are shown in its invite. */
export const MAX_VOICE_PEOPLE_IN_INVITE = 5;

export type InvitePreview = z.infer<typeof invitePreviewSchema>;

/**
 * Sending an invite by direct message (`POST /invites/:code/messages`): to a friend (the
 * DM is opened if it doesn't exist) or to a private conversation you're already in.
 */
export const sendInviteSchema = z.union([
  z.object({ userId: snowflakeSchema }).strict(),
  z.object({ channelId: snowflakeSchema }).strict(),
]);

export type SendInviteInput = z.infer<typeof sendInviteSchema>;
