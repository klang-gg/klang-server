/**
 * What a message's notification says (docs/19, M2): the title (who, and where in a server) and
 * the body (the text, or only that there's something for you, `pushMessageText`), in the reader's
 * language. Like the web's system notification (apps/web/src/lib/desktop.ts, `body`): one line
 * without marks, mentions with their names, at most 180 characters.
 */
import { and, eq, inArray, schema } from '@klang/db';
import { stripMarkdown, type Language } from '@klang/shared';

import { db } from '../db.js';

import type { PushJob } from './queue.js';
import type { Place } from './recipients.js';
import { PUSH_TEXTS } from './texts.js';

/** The longest body: what fits in a notification's lines. */
const BODY_MAX = 180;
/** Mentions whose names are looked up, at most (a message naming 40 people reads the same). */
const NAMES_MAX = 20;

/** The names of what the text mentions: people, roles and channels of this server. */
export interface MentionNames {
  readonly users: ReadonlyMap<string, string>;
  readonly roles: ReadonlyMap<string, string>;
  readonly channels: ReadonlyMap<string, string>;
}

function idsIn(text: string, pattern: RegExp): bigint[] {
  const ids = new Set<string>();
  for (const match of text.matchAll(pattern)) {
    if (match[1] !== undefined) ids.add(match[1]);
    if (ids.size === NAMES_MAX) break;
  }
  return [...ids].map(BigInt);
}

/**
 * The names, in one round of queries. Only this server's roles and channels: another's id doesn't
 * reveal its name (as the bell's excerpt, docs/09).
 */
export async function mentionNames(job: PushJob): Promise<MentionNames> {
  const guildId = BigInt(job.guildId);
  const users = idsIn(job.text, /<@!?(\d{1,20})>/g);
  const roles = idsIn(job.text, /<@&(\d{1,20})>/g);
  const channels = idsIn(job.text, /<#(\d{1,20})>/g);
  const [userRows, roleRows, channelRows] = await Promise.all([
    users.length === 0
      ? []
      : db
          .select({ id: schema.users.id, name: schema.users.displayName })
          .from(schema.users)
          .where(inArray(schema.users.id, users))
          .limit(users.length),
    roles.length === 0
      ? []
      : db
          .select({ id: schema.roles.id, name: schema.roles.name })
          .from(schema.roles)
          .where(and(inArray(schema.roles.id, roles), eq(schema.roles.guildId, guildId)))
          .limit(roles.length),
    channels.length === 0
      ? []
      : db
          .select({ id: schema.channels.id, name: schema.channels.name })
          .from(schema.channels)
          .where(and(inArray(schema.channels.id, channels), eq(schema.channels.guildId, guildId)))
          .limit(channels.length),
  ]);
  const map = (rows: readonly { id: bigint; name: string | null }[]) =>
    new Map(rows.flatMap((row) => (row.name === null ? [] : [[row.id.toString(), row.name]])));
  return { users: map(userRows), roles: map(roleRows), channels: map(channelRows) };
}

/** The title: who and, in a server, where. In a named group, the group too. */
export function pushTitle(job: PushJob, place: Place, language: Language): string {
  const texts = PUSH_TEXTS[language];
  const author = job.authorName ?? texts.someone;
  if (place.guildType === 'server') {
    // A voice channel's chat, without the hash (docs/05), as on the web.
    const channel =
      place.channelName === null
        ? ''
        : place.channelType === 'voice'
          ? place.channelName
          : `#${place.channelName}`;
    return texts.titleInServer(author, channel, place.guildName ?? '');
  }
  return place.guildType === 'group' && place.guildName !== null && place.guildName.trim() !== ''
    ? `${author} · ${place.guildName}`
    : author;
}

/** The message's text in one line, with the names, or what it carries if it has no text. */
export function pushText(job: PushJob, names: MentionNames, language: Language): string {
  const texts = PUSH_TEXTS[language];
  const dates = new Intl.DateTimeFormat(language, {
    dateStyle: 'medium',
    timeStyle: 'short',
    // The phone's zone isn't known here: in UTC, and it says so (`timeZoneName` can't go with
    // the styles).
    timeZone: 'UTC',
  });
  const text = stripMarkdown(job.text, {
    timestamp: (timestamp) => `${dates.format(timestamp.unix * 1000)} UTC`,
  })
    .replaceAll(/<@!?(\d{1,20})>/g, (_, id: string) =>
      names.users.has(id) ? `@${names.users.get(id) ?? ''}` : texts.someoneMention,
    )
    .replaceAll(/<@&(\d{1,20})>/g, (_, id: string) =>
      names.roles.has(id) ? `@${names.roles.get(id) ?? ''}` : texts.roleMention,
    )
    .replaceAll(/<#(\d{1,20})>/g, (_, id: string) =>
      names.channels.has(id) ? `#${names.channels.get(id) ?? ''}` : texts.channel,
    )
    .replaceAll(/\s+/g, ' ')
    .trim();
  const line = text !== '' ? text : (job.embed ?? (job.files > 0 ? texts.file : ''));
  if (line === '') return texts.hiddenMessage;
  return line.length > BODY_MAX ? `${line.slice(0, BODY_MAX)}…` : line;
}

/** Without the text (`pushMessageText` off): only that there's something for you. */
export function hiddenText(
  recipient: { readonly direct: boolean; readonly mentioned: boolean },
  language: Language,
): string {
  const texts = PUSH_TEXTS[language];
  if (recipient.direct) return texts.sentYouMessage;
  return recipient.mentioned ? texts.mentionedYou : texts.hiddenMessage;
}
