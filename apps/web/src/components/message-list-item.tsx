/**
 * A message outside the conversation: in the search results and in the pinned list. It
 * reads as in the conversation —avatar, name with its role's color, when, and the text with
 * its mentions— but with nothing clickable inside: the whole row leads to the message, and a
 * button can't go inside another.
 */
import {
  gifFromMessage,
  tokenizeMentions,
  highlightPieces,
  type Message,
  type SearchTerm,
} from '@klang/shared';
import { Avatar, cn } from '@klang/ui';
import { FileText } from '@klang/ui/icons';
import type { TFunction } from 'i18next';
import {
  Film,
  ImageIcon,
  ListChecks,
  MousePointerClick,
  PanelTop,
  Sticker,
  Ticket,
  Vote,
} from 'lucide-react';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter, type Formatter } from '../i18n/format.js';
import { withReadableChannels } from '../lib/channel-mentions.js';
import { componentsText, onlyComponents } from '../lib/message-components.js';
import { pollResultFormat, pollResultText } from '../lib/poll-result.js';
import { hex } from '../lib/servers.js';
import { plainMessageText } from '../lib/timestamps.js';
import { richEmbedSummary, senderAvatar, senderName } from '../lib/webhooks.js';

import { BotTagFor } from './bot-tag.js';
import type { MentionContext } from './conversation.js';
import { WebhookLabel } from './webhook-label.js';

/** "Today, 14:03", "Yesterday, 9:30", "Oct 3, 18:00" or "Oct 3, 2025, 18:00": when, plainly. */
export function shortDate(
  iso: string,
  t: TFunction<'chat'>,
  f: Formatter,
  now: Date = new Date(),
): string {
  const date = new Date(iso);
  const time = f.time(date);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);

  if (date.toDateString() === now.toDateString()) return t('shortDate.today', { time });
  if (date.toDateString() === yesterday.toDateString()) return t('shortDate.yesterday', { time });
  const day = f.date(date, {
    day: 'numeric',
    month: 'short',
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }),
  });
  // In Spanish, `3 oct.` without the abbreviation's dot; in other languages the dot is part of
  // the date (`3. Okt.`), and it's kept.
  return t('shortDate.otherDay', {
    day: f.language === 'es' ? day.replaceAll('.', '') : day,
    time,
  });
}

/**
 * The text with mentions as pills and what was searched highlighted. No HTML (docs/09):
 * everything is React nodes, so there's nothing to sanitize.
 */
function HighlightedText({
  text,
  terms,
  mentions,
}: {
  readonly text: string;
  readonly terms: readonly SearchTerm[];
  readonly mentions: MentionContext;
}) {
  const { t } = useTranslation('chat');
  const tokens = useMemo(() => tokenizeMentions(text), [text]);

  return tokens.map((token, index) => {
    if (token.type === 'text') {
      return highlightPieces(token.text, terms).map((part, i) =>
        part.highlighted ? (
          <mark
            key={`${String(index)}-${String(i)}`}
            className="rounded-[3px] bg-accent-soft px-px font-medium text-accent-text"
          >
            {part.text}
          </mark>
        ) : (
          part.text
        ),
      );
    }
    const data =
      token.type === 'everyone'
        ? { name: 'everyone', color: null }
        : token.type === 'role'
          ? mentions.role(token.id)
          : mentions.user(token.id);
    const name =
      data?.name ?? (token.type === 'role' ? t('mention.deletedRole') : t('mention.someone'));
    const color = data?.color ?? null;
    return (
      <span
        key={index}
        className="rounded-[5px] bg-accent-soft px-1 font-medium text-accent-text"
        style={
          color === null
            ? undefined
            : {
                color: hex(color),
                backgroundColor: `color-mix(in oklab, ${hex(color)} 16%, transparent)`,
              }
        }
      >
        @{name}
      </span>
    );
  });
}

/** The attachments, small: images as thumbnails and the rest by name. */
function Attachments({ message }: { readonly message: Message }) {
  const images = message.attachments.filter((a) => a.contentType.startsWith('image/'));
  const others = message.attachments.filter((a) => !a.contentType.startsWith('image/'));

  return (
    <div className="flex flex-col gap-1.5 pt-1.5">
      {images.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {images.slice(0, 4).map((image) => (
            <img
              key={image.id}
              src={image.url}
              alt={image.filename}
              loading="lazy"
              decoding="async"
              className="h-20 max-w-40 rounded-ui bg-surface-ground object-cover"
            />
          ))}
        </div>
      ) : null}
      {others.map((attachment) => {
        const Icon = attachment.contentType.startsWith('video/') ? Film : FileText;
        return (
          <span
            key={attachment.id}
            className="flex max-w-full items-center gap-1.5 self-start rounded-ui bg-surface-ground px-2 py-1 text-sm text-secondary"
          >
            <Icon aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
            <span className="truncate">{attachment.filename}</span>
          </span>
        );
      })}
    </div>
  );
}

export function MessageListItem({
  message,
  terms = [],
  mentions,
  authorColor,
  className,
}: {
  readonly message: Message;
  /** What was searched, which goes highlighted. */
  readonly terms?: readonly SearchTerm[];
  readonly mentions: MentionContext;
  readonly authorColor: number | null;
  readonly className?: string;
}) {
  const { t } = useTranslation('chat');
  const f = useFormatter();
  const author = message.author;
  // In a server, with their nickname there if they have one (docs/02, nicknames); a webhook's,
  // with the name it was published with (docs/02, incoming webhooks).
  const name = senderName(message, t('message.deletedUser'), (id) => mentions.nickname?.(id));
  const face = senderAvatar(message);
  // A person's own avatar in this server, if they have one (P3); a webhook's, as published.
  const faceSrc =
    message.webhook || !author ? face.src : (mentions.avatar?.(author.id) ?? face.src);
  const gif = gifFromMessage(message.content);
  const embedSummary = message.content === '' ? richEmbedSummary(message) : null;
  const v2Text = message.content === '' ? componentsText(message) : null;

  return (
    <div className={cn('flex min-w-0 gap-3 text-left', className)}>
      <Avatar name={face.name} src={faceSrc} accentColor={face.accentColor} size="md" />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-2">
          <span
            className="truncate text-base font-semibold text-primary"
            style={authorColor === null ? undefined : { color: hex(authorColor) }}
          >
            {name}
          </span>
          {message.webhook ? <WebhookLabel /> : <BotTagFor user={author} />}
          <time dateTime={message.createdAt} data-tabular className="shrink-0 text-xs text-muted">
            {shortDate(message.createdAt, t, f)}
          </time>
        </div>
        {gif ? (
          <p className="flex items-center gap-1.5 pt-0.5 text-sm text-secondary">
            <ImageIcon aria-hidden="true" className="size-3.5 text-muted" />
            {t('quote.gif')}
          </p>
        ) : message.rolePanel ? (
          <p className="flex items-center gap-1.5 pt-0.5 text-sm text-secondary">
            <ListChecks aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
            <span className="min-w-0 truncate">
              {t('rolePanel.inline', { title: message.rolePanel.title })}
            </span>
          </p>
        ) : message.ticketPanel ? (
          <p className="flex items-center gap-1.5 pt-0.5 text-sm text-secondary">
            <Ticket aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
            <span className="min-w-0 truncate">
              {t('ticketPanel.inline', { title: message.ticketPanel.title })}
            </span>
          </p>
        ) : message.ticketEvent ? (
          <p className="flex items-center gap-1.5 pt-0.5 text-sm text-secondary">
            <Ticket aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
            <span className="min-w-0 truncate">
              {t(`ticket.lines.${message.ticketEvent.action}` as 'ticket.lines.opened', {
                name: author ? name : t('ticket.someone'),
                person:
                  message.ticketEvent.userId == null
                    ? t('ticket.someone')
                    : (mentions.user(message.ticketEvent.userId)?.name ?? t('ticket.someone')),
              }).replaceAll(/<\/?[a-z]+>/g, '')}
            </span>
          </p>
        ) : message.poll ? (
          <p className="flex items-center gap-1.5 pt-0.5 text-sm text-secondary">
            <Vote aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
            <span className="min-w-0 truncate">
              {t('poll.inline', { question: message.poll.question })}
            </span>
          </p>
        ) : message.type === 'poll_result' ? (
          // A poll's end notice says what it says in the conversation, on one line.
          <p className="flex items-center gap-1.5 pt-0.5 text-sm text-secondary">
            <Vote aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
            <span className="min-w-0 truncate">
              {pollResultText(message.pollEnd, pollResultFormat(f), (key, values) =>
                t(key, values),
              )}
            </span>
          </p>
        ) : embedSummary !== null ? (
          // A webhook's message without text: its first embed's title (docs/02, `RichEmbed`).
          <p className="flex items-center gap-1.5 pt-0.5 text-sm text-secondary">
            <PanelTop aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
            <span className="min-w-0 truncate">{embedSummary}</span>
          </p>
        ) : v2Text !== null ? (
          // A bot's v2 message (0.0.27): what its text displays say.
          <p className="line-clamp-6 whitespace-pre-wrap break-words text-message text-primary">
            <HighlightedText
              text={withReadableChannels(plainMessageText(v2Text), t('mention.unknownChannel'))}
              terms={terms}
              mentions={mentions}
            />
          </p>
        ) : onlyComponents(message) ? (
          <p className="flex items-center gap-1.5 pt-0.5 text-sm text-secondary">
            <MousePointerClick aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
            <span className="min-w-0 truncate">{t('components.preview')}</span>
          </p>
        ) : message.content === '' ? null : (
          <p className="line-clamp-6 whitespace-pre-wrap break-words text-message text-primary">
            <HighlightedText
              text={withReadableChannels(
                plainMessageText(message.content),
                t('mention.unknownChannel'),
              )}
              terms={terms}
              mentions={mentions}
            />
            {message.editedAt === null ? null : (
              <span className="ml-1.5 text-xs text-muted">{t('message.edited')}</span>
            )}
          </p>
        )}
        {/* The sticker, on one line, like a poll (docs/02, server stickers). */}
        {message.sticker === undefined ? null : (
          <p className="flex items-center gap-1.5 pt-0.5 text-sm text-secondary">
            <Sticker aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
            <span className="min-w-0 truncate">
              {message.sticker === null
                ? t('stickers.deleted')
                : t('stickers.inline', { name: message.sticker.name })}
            </span>
          </p>
        )}
        {message.attachments.length > 0 ? <Attachments message={message} /> : null}
      </div>
    </div>
  );
}
