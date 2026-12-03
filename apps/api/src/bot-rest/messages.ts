/**
 * Messages as a bot reads them from `/api/v10`: Discord's shape (`toApiMessage`), with the
 * mentioned users resolved, the message a reply answers, and the `MESSAGE_CONTENT` rule
 * (docs/12, 12.5): without that intent switched on for the application, a server message comes
 * with its content empty, unless it's the bot's own, mentions it, or is in its DM. The same rule
 * as the bot gateway (`filterMessageContent`).
 */
import {
  ApiIntent,
  compatId,
  filterMessageContent,
  hasMessageContent,
  isVisibleToBots,
  toApiMessage,
} from '@klang/bot-api';
import type { Message } from '@klang/shared';
import type { APIMessage } from 'discord-api-types/v10';

import { publicUsersById, repliedMessages } from './reads.js';

export interface MessageReader {
  readonly botId: bigint;
  /** `applications.flags`. */
  readonly flags: number;
  readonly channelId: bigint;
  /** A DM (or a group): no `guild_id`, and the content always reads. */
  readonly private: boolean;
}

/** Messages, newest first as they come, in Discord's shape for this bot. Tombstones don't go. */
export async function toBotMessages(
  reader: MessageReader,
  messages: readonly Message[],
): Promise<APIMessage[]> {
  const visible = messages.filter(isVisibleToBots);
  if (visible.length === 0) return [];
  const [replied, users] = await Promise.all([
    repliedMessages(reader.channelId, visible, reader.botId),
    publicUsersById(visible.flatMap((message) => message.mentionUserIds.map(BigInt))),
  ]);
  const content = {
    intents: hasMessageContent(reader.flags) ? ApiIntent.MESSAGE_CONTENT : 0,
    botId: compatId(reader.botId),
    private: reader.private,
  };
  return visible.map((message) => {
    const converted = toApiMessage(message, {
      private: reader.private,
      mentions: message.mentionUserIds.flatMap((id) => {
        const user = users.get(id);
        return user === undefined ? [] : [user];
      }),
      referencedMessage:
        message.type === 'reply' && message.replyToId !== null
          ? (replied.get(message.replyToId) ?? null)
          : undefined,
    });
    return filterMessageContent(content, converted);
  });
}

/** One message (one just sent, edited or read). */
export async function toBotMessage(reader: MessageReader, message: Message): Promise<APIMessage> {
  const [converted] = await toBotMessages(reader, [message]);
  if (converted === undefined) throw new Error('A message that bots can’t see was converted.');
  return converted;
}
