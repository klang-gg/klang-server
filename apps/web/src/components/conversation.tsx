import {
  MESSAGE_MAX_LENGTH,
  isOnlyThemeLink,
  isOnlyAnInvite,
  gifFromMessage,
  findInviteCodes,
  inlineMarkdown,
  markdown,
  isOnlyEmojis,
  themeLinksIn,
  timestampOf,
  tokenizeChannelMentions,
  tokenizeCustomEmojis,
  tokenizeLinks,
  tokenizeMentions,
  type MarkdownBlock,
  type TextEmoji,
  type LinkToken,
  type MentionToken,
  type InlineNode,
  type CreatePoll,
  type Message,
  type PublicUser,
  type ServerSticker,
  type PendingVerification,
  type FeatureLimit,
} from '@klang/shared';
import {
  Avatar,
  Button,
  IconButton,
  Menu,
  MenuContent,
  MenuAtPoint,
  MenuItem,
  MenuSeparator,
  MenuSub,
  MenuSubContent,
  MenuSubTrigger,
  MenuTrigger,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Skeleton,
  onRightClick,
  showToast,
  cn,
  shouldUseBrowserMenu,
  markRow,
  Tooltip,
} from '@klang/ui';
import { Copy, CornerUpLeft, Lock, Pencil, Upload, X } from '@klang/ui/icons';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouter } from '@tanstack/react-router';
import {
  measureElement as defaultMeasureElement,
  useVirtualizer,
  type Virtualizer,
} from '@tanstack/react-virtual';
import type { TFunction } from 'i18next';
import {
  ArrowDown,
  Eraser,
  Flag,
  Hash,
  IdCard,
  ImageOff,
  MessageSquareDot,
  MessagesSquare,
  MoreHorizontal,
  Pin,
  PinOff,
  Smile,
  SmilePlus,
  Star,
  StarOff,
  Trash2,
  Volume2,
  Vote,
} from 'lucide-react';
import {
  Fragment,
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type RefObject,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { formatter, useFormatter, type Formatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { ApiRequestError } from '../lib/api.js';
import {
  attachmentError,
  uploadAttachment,
  type AttachmentError,
  type PendingAttachment,
} from '../lib/attachments.js';
import { channelById, withReadableChannels } from '../lib/channel-mentions.js';
import { expectedEmbedLinks, useSuppressEmbeds } from '../lib/embeds.js';
import { reactionFor } from '../lib/emojis.js';
import {
  channelHasUnread,
  conversationById,
  useGatewayStore,
  useProfile,
  useWhoIsTyping,
} from '../lib/gateway-store.js';
import { useBotsOn } from '../lib/instance.js';
import {
  isEphemeral,
  showsCommandUse,
  isInteractionRow,
  localRowKey,
  rowNonce,
  useLocalRows,
  withLocalRows,
} from '../lib/interactions.js';
import { extractMaskedLinks, splitMaskedLinks, type MaskedLink } from '../lib/masked-links.js';
import { notifyFailure, copyWithNotice, copyableId } from '../lib/menu-actions.js';
import { componentsText, isV2Message, onlyComponents } from '../lib/message-components.js';
import {
  NOT_COUNTING,
  isMessageTooLong,
  mayReachCounter,
  messageLength,
} from '../lib/message-length.js';
import {
  loadAround,
  isPending,
  isAwayFromPresent,
  messagesKey,
  useChannelMessages,
  useDeleteMessage,
  useEditMessage,
  useMarkRead,
  useMarkUnread,
  useRemoveReactions,
  useSendMessage,
  useToggleReaction,
  useTypingIndicator,
} from '../lib/messages.js';
import { jumpDone, useNotificationBell } from '../lib/notifications.js';
import { filesFromClipboard } from '../lib/paste-files.js';
import { startReport } from '../lib/platform-moderation.js';
import { pollResultFormat, pollResultText } from '../lib/poll-result.js';
import { useEndPoll } from '../lib/polls.js';
import type { OpenProfile } from '../lib/profile-card.js';
import { toReadableForm } from '../lib/readable-edit.js';
import { withReadableMentions } from '../lib/readable-mentions.js';
import {
  useToggleSavedMessage,
  useIsMessageSaved,
  useSavedMessageIds,
} from '../lib/saved-messages.js';
import { hex } from '../lib/servers.js';
import { useCurrentUser, useSettings } from '../lib/session.js';
import { onSendFailed, startSlowmodeWait, useChannelSlowmodeWait } from '../lib/slowmode.js';
import type { MentionCandidate } from '../lib/suggestions.js';
import { useWindowFocused } from '../lib/tab-leader.js';
import { plainMessageText } from '../lib/timestamps.js';
import { richEmbedSummary, sameSender, senderName } from '../lib/webhooks.js';

import { AppsSubmenu } from './apps-menu.js';
import { AttachmentList, MessageGif } from './attachments.js';
import { AutomodAlertRow } from './automod-alert-row.js';
import { BotModalHost } from './bot-modal.js';
import { BotTagFor } from './bot-tag.js';
import { CallRow } from './call.js';
import { Composer, type ComposerHandle, type CommandPlace } from './composer.js';
import { ConfirmDialog } from './confirm-dialog.js';
import { CreatePollDialog } from './create-poll-dialog.js';
import { CustomEmoji } from './custom-emoji.js';
import { FeatureLimitNotice, useLimitDate } from './decision-notice.js';
import { EmojiPicker, preloadEmojiPicker } from './emoji-picker.js';
import { EphemeralNote, PendingInteractionRow } from './interaction-rows.js';
import { InviteCard } from './invite-card.js';
import { MessageComponents, type ComponentsEnvironment } from './message-components.js';
import { MessageEmbeds, isImageOnly } from './message-embeds.js';
import { MessageLengthNote, messageLengthDescribedBy, messageWire } from './message-length.js';
import { PollCloseContext, MessagePoll } from './message-poll.js';
import { MessageTimestamp } from './message-timestamp.js';
import {
  TimedOutInOwnTicketNotice,
  TimeoutNotice,
  VerificationNotice,
  SlowmodeIndicator,
} from './moderation-notices.js';
import { PinNoticeRow, usePinConfirmation, type PinScope } from './pinned-messages.js';
import { PollResultRow } from './poll-result-row.js';
import {
  ReactionsContext,
  MessageReactions,
  reactionFromTarget,
  type ReactionsContextValue,
} from './reactions.js';
import { RenderBoundary } from './render-boundary.js';
import { RichEmbeds } from './rich-embeds.js';
import { MessageRolePanel } from './role-panel.js';
import { MessageSticker } from './sticker.js';
import { SuggestionList, useSuggestions } from './suggestions.js';
import { ThemeCard } from './theme-card.js';
import { ThreadChip, ThreadNoticeRow, useMessageThread } from './threads.js';
import { TicketRow, MessageTicketPanel } from './ticket.js';
import { TypingDots, TypingPhrase } from './typing.js';
import { ViewReactions, ViewReactionsContext } from './view-reactions.js';
import { WebhookLabel } from './webhook-label.js';
import { WelcomeRow } from './welcome-row.js';

/** How often typing is re-announced. Each announcement lasts 6.5 s (`TYPING_TTL_MS`). */
const TYPING_REPEAT_MS = 5_000;

/** Starting height of a row. The virtualizer measures the real one when painting it. */
const ESTIMATED_ROW_HEIGHT = 44;

/** How close to the bottom the user counts as "at the bottom". */
const STICK_TO_BOTTOM_PX = 120;
/** A scroll that arrives up to this long after a gesture is the person's. */
const GESTURE_MS = 800;
/**
 * How long what's being read is kept in place after loading older messages, at most: until
 * the person's next gesture. With 1 s it wasn't enough with the machine under load: the new
 * rows finished measuring afterwards and what was being read moved.
 */
const ANCHOR_MS = 5000;
/** How long the flash of the jumped-to message lasts. */
const FLASH_MS = 1800;
/**
 * Since when this page has been running. What you've written since then is already read in
 * the database (the API marks it when saving it, send-message.ts), and doesn't need to be
 * marked again.
 */
const PAGE_STARTED_AT = Date.now();

/** Below this, two consecutive messages from the same author are grouped. */
const GROUPING_WINDOW_MS = 5 * 60 * 1000;

/** Someone else's message that arrived less than this ago comes in with an animation. */
const JUST_ARRIVED_MS = 4_000;

const QUICK_REACTIONS = ['👍', '❤️', '😂'];

// --- Mentions ---

/** What each mentionable thing is called and what colour it is. */
export interface MentionContext {
  readonly user: (id: string) => { name: string; color: number | null; user?: PublicUser } | null;
  readonly role: (id: string) => { name: string; color: number } | null;
  /** My roles in this place: a message to one of them mentions me. */
  readonly myRoles: readonly string[];
  /**
   * Someone's nickname here, if they have one (docs/02, nicknames): only in a server. It wins
   * over their name in a message's author and in its quotes; outside a server there's none.
   */
  readonly nickname?: (id: string) => string | null;
  /**
   * Someone's own avatar here, if they have one (Klang 0.0.28, P3): only in a server, from their
   * loaded member. It wins over their usual one next to their messages; null, the usual one.
   */
  readonly avatar?: (id: string) => string | null;
}

/** The above plus what to do when clicking a mention of a person: open their profile. */
interface ContentContext extends MentionContext {
  readonly viewProfile: OpenProfile | null;
  /** The right click on a person (their name, their avatar, their mention): their menu. */
  readonly userMenu: ((user: PublicUser, x: number, y: number) => void) | null;
  /** The channels that can be mentioned here: a message's editor suggests them after `#`. */
  readonly searchChannels: ((query: string) => MentionCandidate[]) | undefined;
  /** Who can be mentioned here: a message's editor suggests them after `@`. */
  readonly searchCandidates: ((query: string) => Promise<MentionCandidate[]>) | undefined;
}

const NO_CONTEXT: ContentContext = {
  user: () => null,
  role: () => null,
  myRoles: [],
  viewProfile: null,
  userMenu: null,
  searchChannels: undefined,
  searchCandidates: undefined,
};

const MentionsContext = createContext<ContentContext>(NO_CONTEXT);

/**
 * The list's texts and formats, requested only once by the conversation.
 *
 * Each row that comes into view when dragging is mounted from scratch, and `useTranslation`
 * costs on mount (it copies the i18next instance and subscribes to its events): with two per
 * row (its own and `useFormatter`'s) and some eight new rows per frame, that alone ate the
 * frame's budget. With the context, the row subscribes to nothing: when the language changes,
 * `t` changes, the value changes and they all repaint, as before.
 */
interface ListTexts {
  readonly t: TFunction<['chat', 'common']>;
  readonly f: Formatter;
}

const TextsContext = createContext<ListTexts | null>(null);

function useListTexts(): ListTexts {
  const texts = useContext(TextsContext);
  if (!texts) throw new Error('Conversation rows go inside <Conversation>.');
  return texts;
}

const LINK_CLASS =
  'underline decoration-line-strong underline-offset-2 outline-none transition-[text-decoration-color] duration-150 ease-out hover:decoration-current focus-visible:decoration-current focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover';

/**
 * A link in a message. To another website, in another tab (the desktop app opens it in the
 * browser) and without telling it where you come from. To the app itself, it goes inside it.
 * The text is always the whole URL: what you read is where you go.
 */
function MessageLink({ url }: { readonly url: string }) {
  const router = useRouter();
  const { t } = useListTexts();
  const target = new URL(url);
  if (target.origin === window.location.origin) {
    // An invite is covered in streamer mode (docs/00), with the CSS: without subscribing to
    // anything, turning the mode on doesn't repaint the list.
    const invite = findInviteCodes(url, window.location.host).length > 0;
    return (
      <a
        href={url}
        data-private={invite ? 'invite' : undefined}
        data-hidden-label={invite ? t('common:streamer.inviteHidden') : undefined}
        className={LINK_CLASS}
        onClick={(event) => {
          if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
          event.preventDefault();
          router.history.push(`${target.pathname}${target.search}${target.hash}`);
        }}
      >
        {url}
      </a>
    );
  }
  return (
    <a href={url} target="_blank" rel="noopener noreferrer nofollow ugc" className={LINK_CLASS}>
      {url}
    </a>
  );
}

/** A piece of a message's text: loose text, a link or a mention. */
type Piece =
  | MentionToken
  | LinkToken
  | { readonly type: 'channel'; readonly id: string }
  | ({ readonly type: 'emoji' } & TextEmoji);

/**
 * Server emojis, mentions (of people, roles and channels) and, inside the text left over, the
 * links (http and https only).
 */
function piecesOf(text: string): Piece[] {
  const pieces: Piece[] = [];
  for (const withEmojis of tokenizeCustomEmojis(text)) {
    if (withEmojis.type === 'emoji') pieces.push(withEmojis);
    else piecesWithoutEmojis(withEmojis.text, pieces);
  }
  return pieces;
}

function piecesWithoutEmojis(text: string, pieces: Piece[]): void {
  for (const token of tokenizeMentions(text)) {
    if (token.type !== 'text') {
      pieces.push(token);
      continue;
    }
    for (const part of tokenizeChannelMentions(token.text)) {
      if (part.type === 'channel') pieces.push(part);
      else for (const link of tokenizeLinks(part.text)) pieces.push(link);
    }
  }
}

/**
 * Whether the message has nothing but emojis: then they go big, like in Discord. `MessageContent`
 * decides it once per text and the emojis inside read it.
 */
const BigEmojisContext = createContext(false);

/**
 * "Mark unread" a message (docs/02, `read_states`): the conversation provides it to both
 * menus, the bar's and the right-click one. Without it (outside a conversation), it isn't offered.
 */
const MarkUnreadContext = createContext<((message: Message) => void) | null>(null);

/**
 * Threads, in a server's text or voice channel (docs/02, threads): opening one from a message
 * (if you can) and opening the one a message has. Outside them (a DM, a group, a thread
 * itself), there's none and nothing of threads shows.
 */
export interface ThreadActions {
  readonly canCreate: boolean;
  readonly onCreate: (message: Message) => void;
  /** A standalone thread, from the composer's + (docs/02, threads). */
  readonly onCreateStandalone: () => void;
  readonly onOpen: (threadId: string) => void;
}

const ThreadsContext = createContext<ThreadActions | null>(null);

/** Where the conversation's commands are used: its message menu's right click › Apps (U8). */
const CommandPlaceContext = createContext<CommandPlace | undefined>(undefined);

/** What can be done about a message's thread: open its own or start one. */
function threadActionFor(
  message: Message,
  hasThread: boolean,
  threads: ThreadActions | null,
): 'open' | 'create' | null {
  if (!threads || isPending(message)) return null;
  if (hasThread) return 'open';
  // Only from what someone wrote, alive (docs/02): not a notice nor a tombstone.
  if (!threads.canCreate || message.deletedAt !== null) return null;
  return message.type === 'default' || message.type === 'reply' ? 'create' : null;
}

/** A server emoji inside a message, with its name on hover. */
function MessageEmoji({ emoji }: { readonly emoji: TextEmoji }) {
  const big = useContext(BigEmojisContext);
  return (
    <Tooltip label={`:${emoji.name}:`} side="top">
      <span className="inline">
        <CustomEmoji
          id={emoji.id}
          name={emoji.name}
          animated={emoji.animated}
          size={big ? 'large' : 'inline'}
        />
      </span>
    </Tooltip>
  );
}

/**
 * A channel mention (`<#id>`): its name, and clicking it goes there. If it isn't from one of
 * your servers, or you can't see it, not even its name is known.
 */
function ChannelMention({ id }: { readonly id: string }) {
  const { t } = useListTexts();
  const navigate = useNavigate();
  // Separately and without new objects: the channel is the store's same object and the
  // server, its id; a selector returning `{ server, channel }` would repaint in a loop.
  const channel = useGatewayStore((state) => channelById(state.servers, id)?.channel ?? null);
  const guildId = useGatewayStore((state) => channelById(state.servers, id)?.server.id ?? null);
  const classes =
    'inline-flex items-baseline gap-0.5 rounded-[5px] bg-accent-soft px-1 font-medium text-accent-text';
  if (channel === null || guildId === null) {
    return <span className={cn(classes, 'opacity-70')}>#{t('mention.unknownChannel')}</span>;
  }
  const Icon = channel.type === 'voice' ? Volume2 : Hash;
  return (
    <button
      type="button"
      onClick={() => {
        void navigate({
          to: '/servers/$guildId/$channelId',
          params: { guildId, channelId: channel.id },
        });
      }}
      className={cn(
        classes,
        'cursor-pointer outline-none transition-colors duration-150 ease-out hover:bg-accent hover:text-on-accent focus-visible:outline-2 focus-visible:outline-accent-hover',
      )}
    >
      <Icon aria-hidden="true" className="size-[0.85em] self-center" />
      {channel.name}
    </button>
  );
}

/**
 * The masked links of the rich embed being painted (`EmbedMarkdown`): outside an embed, none,
 * and a person's text never reads them (docs/02, `RichEmbed`).
 */
const MaskedLinksContext = createContext<readonly MaskedLink[] | null>(null);

/** A masked link of an embed: its label (with its inline Markdown), leaving the app. */
function MaskedLinkAnchor({ link }: { readonly link: MaskedLink }) {
  const nodes = useMemo(() => inlineMarkdown(link.label), [link.label]);
  return (
    <a
      href={link.url}
      target="_blank"
      rel="noopener noreferrer nofollow ugc"
      title={link.url}
      className={LINK_CLASS}
    >
      {/* Without the context: a label can't hold another link. */}
      <MaskedLinksContext.Provider value={null}>
        <InlineNodes nodes={nodes} />
      </MaskedLinksContext.Provider>
    </a>
  );
}

/** A piece of unformatted text, with its mentions as pills and its links. */
function TextWithMentions({ text }: { readonly text: string }) {
  const masked = useContext(MaskedLinksContext);
  if (masked !== null && masked.length > 0) {
    return splitMaskedLinks(text, masked).map((piece, index) =>
      piece.type === 'link' ? (
        <MaskedLinkAnchor key={index} link={piece.link} />
      ) : (
        <PlainTextWithMentions key={index} text={piece.text} />
      ),
    );
  }
  return <PlainTextWithMentions text={text} />;
}

function PlainTextWithMentions({ text }: { readonly text: string }) {
  const pieces = useMemo(() => piecesOf(text), [text]);

  // The usual case: neither mentions nor links, and then not one extra node.
  if (pieces.length === 1 && pieces[0]?.type === 'text') return text;

  return pieces.map((piece, index) =>
    piece.type === 'text' ? (
      <Fragment key={index}>{piece.text}</Fragment>
    ) : piece.type === 'link' ? (
      <MessageLink key={index} url={piece.url} />
    ) : piece.type === 'channel' ? (
      <ChannelMention key={index} id={piece.id} />
    ) : piece.type === 'emoji' ? (
      <MessageEmoji key={index} emoji={piece} />
    ) : (
      <Mention key={index} kind={piece.type} id={piece.type === 'everyone' ? '' : piece.id} />
    ),
  );
}

/**
 * A spoiler: covered until it's clicked (or Enter/Space with focus). While covered, what's
 * inside can't be clicked (a link isn't opened without seeing it).
 */
function Spoiler({ children }: { readonly children: ReactNode }) {
  const { t } = useListTexts();
  const [revealed, setRevealed] = useState(false);
  if (revealed) return <span className="rounded-sm bg-surface-hover/60 px-0.5">{children}</span>;
  return (
    <span
      role="button"
      tabIndex={0}
      aria-label={t('message.spoiler')}
      onClick={(event) => {
        event.stopPropagation();
        setRevealed(true);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        setRevealed(true);
      }}
      className="cursor-pointer rounded-sm bg-surface-hover px-0.5 text-transparent outline-none transition-colors duration-150 ease-out select-none hover:bg-line-strong focus-visible:outline-2 focus-visible:outline-accent-hover [&_*]:pointer-events-none [&_*]:invisible"
    >
      {children}
    </span>
  );
}

/** What goes on a line: formatting, code, spoilers, and in the leaves, mentions and links. */
function InlineNodes({ nodes }: { readonly nodes: readonly InlineNode[] }) {
  return nodes.map((node, index) => {
    switch (node.type) {
      case 'text':
        return <TextWithMentions key={index} text={node.text} />;
      case 'code':
        return (
          <code
            key={index}
            className="rounded-sm bg-surface-raised px-1 py-px font-mono text-[0.875em] ring-1 ring-inset ring-line"
          >
            {node.text}
          </code>
        );
      case 'timestamp':
        return <MessageTimestamp key={index} unix={node.unix} style={node.style} />;
      case 'bold':
        return (
          <strong key={index} className="font-semibold">
            <InlineNodes nodes={node.children} />
          </strong>
        );
      case 'italic':
        return (
          <em key={index}>
            <InlineNodes nodes={node.children} />
          </em>
        );
      case 'underline':
        return (
          <u key={index} className="underline-offset-2">
            <InlineNodes nodes={node.children} />
          </u>
        );
      case 'strikethrough':
        return (
          <s key={index}>
            <InlineNodes nodes={node.children} />
          </s>
        );
      case 'spoiler':
        return (
          <Spoiler key={index}>
            <InlineNodes nodes={node.children} />
          </Spoiler>
        );
    }
  });
}

const HEADING_SIZE = { 1: 'text-xl', 2: 'text-lg', 3: 'text-base' } as const;

function MarkdownBlock({ block }: { readonly block: MarkdownBlock }) {
  switch (block.type) {
    case 'paragraph':
      return (
        <div>
          <InlineNodes nodes={block.children} />
        </div>
      );
    case 'heading':
      return (
        <div
          role="heading"
          aria-level={block.level + 2}
          className={cn('mt-2 mb-0.5 font-semibold leading-snug', HEADING_SIZE[block.level])}
        >
          <InlineNodes nodes={block.children} />
        </div>
      );
    case 'subtext':
      // Discord's `-# `: a line that goes in small and muted, under what it qualifies.
      return (
        <div data-subtext="" className="text-sm text-muted">
          <InlineNodes nodes={block.children} />
        </div>
      );
    case 'quote':
      return (
        <blockquote className="my-1 border-l-[3px] border-line-strong pl-3 text-secondary">
          {block.blocks.map((inner, index) => (
            <MarkdownBlock key={index} block={inner} />
          ))}
        </blockquote>
      );
    case 'list': {
      const List = block.ordered ? 'ol' : 'ul';
      return (
        <List
          start={block.ordered ? block.start : undefined}
          className={cn(
            'my-1 flex flex-col gap-0.5 whitespace-normal pl-5',
            block.ordered ? 'list-decimal' : 'list-disc',
          )}
        >
          {block.items.map((item, index) => (
            <li key={index} className="whitespace-pre-wrap pl-0.5 marker:text-muted">
              <InlineNodes nodes={item} />
            </li>
          ))}
        </List>
      );
    }
    case 'codeBlock':
      return (
        <pre className="my-1 max-w-full overflow-x-auto rounded-ui bg-surface-raised p-3 font-mono text-sm leading-relaxed ring-1 ring-inset ring-line">
          <code>{block.text}</code>
        </pre>
      );
  }
}

/**
 * A message's text, with its Markdown (docs/00), mentions as pills and links as links.
 *
 * It's split once per text, not on every render. Without `dangerouslySetInnerHTML`:
 * each piece is a React node, so there's no HTML to sanitise because it's
 * never generated.
 */
function MessageContent({ text }: { readonly text: string }) {
  const big = useMemo(() => isOnlyEmojis(text), [text]);
  if (big) {
    // Only emojis: server ones at 48 px and Unicode ones at their height, on a line that
    // wraps if they don't fit (docs/02, server emojis).
    return (
      <BigEmojisContext.Provider value={true}>
        <span data-jumbo-emojis="" className="text-[2.75rem] leading-[3.25rem]">
          <TextWithMentions text={text.trim()} />
        </span>
      </BigEmojisContext.Provider>
    );
  }
  return <FormattedContent text={text} />;
}

function FormattedContent({ text }: { readonly text: string }) {
  const blocks = useMemo(() => markdown(text), [text]);
  const single = blocks.length === 1 ? blocks[0] : undefined;
  // The usual case: a plain paragraph, inline, without an extra node.
  if (single?.type === 'paragraph') {
    const [only] = single.children;
    if (single.children.length === 1 && only?.type === 'text') {
      return <TextWithMentions text={only.text} />;
    }
    return <InlineNodes nodes={single.children} />;
  }
  return blocks.map((block, index) => <MarkdownBlock key={index} block={block} />);
}

/**
 * A rich embed's text (its description, its fields): the messages' Markdown plus Discord's
 * masked links, which only an embed gets (lib/masked-links.ts).
 */
function EmbedMarkdown({ text }: { readonly text: string }) {
  const { text: marked, links } = useMemo(() => extractMaskedLinks(text), [text]);
  return (
    <MaskedLinksContext.Provider value={links}>
      <FormattedContent text={marked} />
    </MaskedLinksContext.Provider>
  );
}

/** Stable, for the memoised `RichEmbeds`. */
const renderEmbedMarkdown = (text: string): ReactNode => <EmbedMarkdown text={text} />;

/**
 * A mention, as a pill. A person's subscribes to their profile: if they change their name, the
 * pill changes with them, also in old messages (docs/03).
 */
function Mention({
  kind,
  id,
}: {
  readonly kind: 'user' | 'role' | 'everyone';
  readonly id: string;
}) {
  const { t } = useListTexts();
  const context = useContext(MentionsContext);
  // Only to repaint when it changes: the name is given again by `user`, which already knows
  // whether a nickname wins in this place.
  useGatewayStore((state) => (kind === 'user' ? state.profiles[id] : undefined));

  // A person's and a role's apart, without a union: each property read points to a single
  // declaration of `MentionContext`.
  const person = kind === 'user' ? context.user(id) : null;
  const role = kind === 'role' ? context.role(id) : null;
  const name =
    kind === 'everyone'
      ? 'everyone'
      : (person?.name ??
        role?.name ??
        (kind === 'role' ? t('mention.deletedRole') : t('mention.someone')));
  const color = person?.color ?? role?.color ?? null;
  const style =
    color === null
      ? undefined
      : {
          color: hex(color),
          backgroundColor: `color-mix(in oklab, ${hex(color)} 16%, transparent)`,
        };

  // A mention of a known person opens their profile. Of a role or @everyone, no: there's no
  // profile to show.
  const user = person?.user;
  const { viewProfile, userMenu } = context;
  if (user && viewProfile) {
    return (
      <button
        type="button"
        onClick={(event) => {
          viewProfile(user, event.currentTarget);
        }}
        {...(userMenu
          ? onRightClick((x, y) => {
              userMenu(user, x, y);
            })
          : {})}
        aria-label={t('message.viewProfileOf', { name })}
        className="rounded-[5px] bg-accent-soft px-1 font-medium text-accent-text outline-none transition-[filter,text-decoration-color] duration-150 ease-out hover:underline hover:brightness-125 focus-visible:outline-2 focus-visible:outline-accent-hover"
        style={style}
      >
        @{name}
      </button>
    );
  }

  return (
    <span className="rounded-[5px] bg-accent-soft px-1 font-medium text-accent-text" style={style}>
      @{name}
    </span>
  );
}

// --- Dates ---

/**
 * A message's day and instant, once per message: the list looks at them on every render for
 * each visible row (and when estimating, for all loaded ones), and creating two `Date`s per row
 * and frame was noticeable.
 */
const timesCache = new WeakMap<Message, { readonly day: string; readonly ms: number }>();

function timeOf(message: Message): { readonly day: string; readonly ms: number } {
  let time = timesCache.get(message);
  if (!time) {
    const date = new Date(message.createdAt);
    time = { day: date.toDateString(), ms: date.getTime() };
    timesCache.set(message, time);
  }
  return time;
}

/** How a row goes relative to the previous one: after a day separator, or grouped with it. */
function layoutOf(
  messages: readonly Message[],
  index: number,
): { readonly newDay: boolean; readonly grouped: boolean } {
  const message = messages[index];
  const previous = messages[index - 1];
  if (!message) return { newDay: false, grouped: false };

  const newDay = previous === undefined || timeOf(previous).day !== timeOf(message).day;
  const grouped =
    !newDay &&
    message.replyToId === null &&
    // A command's answer (and the row that waits for it) says whose it is, as a reply does.
    !showsCommandUse(message) &&
    !isInteractionRow(message) &&
    !isInteractionRow(previous) &&
    // After a call's or a pin's row, the next message has its header.
    previous.type !== 'call_started' &&
    previous.type !== 'pin' &&
    previous.type !== 'member_join' &&
    previous.type !== 'automod_alert' &&
    previous.type !== 'ticket_event' &&
    previous.type !== 'thread_created' &&
    previous.type !== 'poll_result' &&
    // The same person, or the same webhook with the same name and face: never one with the
    // other (docs/02, incoming webhooks).
    sameSender(previous, message) &&
    timeOf(message).ms - timeOf(previous).ms < GROUPING_WINDOW_MS;
  return { newDay, grouped };
}

/**
 * A row's shape, which is what decides its height when the text fits on one line: with header
 * or grouped, with a day separator or without, with a quote or without.
 */
function rowKind(
  message: Message,
  { newDay, grouped }: { readonly newDay: boolean; readonly grouped: boolean },
  compact: boolean,
): string {
  if (isInteractionRow(message)) {
    return `${compact ? 'compact' : 'cozy'}:interaction${newDay ? '+day' : ''}`;
  }
  const shape =
    message.type === 'call_started' ||
    message.type === 'pin' ||
    message.type === 'member_join' ||
    message.type === 'automod_alert' ||
    message.type === 'thread_created' ||
    message.type === 'poll_result'
      ? message.type
      : message.type === 'ticket_event'
        ? // The welcome has its card below: another shape, another height.
          `ticket_event:${message.ticketEvent?.action === 'opened' ? 'card' : 'line'}`
        : grouped
          ? 'grouped'
          : 'header';
  return `${compact ? 'compact' : 'cozy'}:${shape}${newDay ? '+day' : ''}${message.replyToId === null ? '' : '+reply'}${showsCommandUse(message) ? '+used' : ''}${isEphemeral(message) ? '+ephemeral' : ''}`;
}

/** "Today", "Yesterday" or the whole date: what you'd say out loud. */
function dayLabel(iso: string, t: TFunction<'chat'>, f: Formatter): string {
  const date = new Date(iso);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);

  if (date.toDateString() === today.toDateString()) return t('day.today');
  if (date.toDateString() === yesterday.toDateString()) return t('day.yesterday');
  return f.date(date, {
    day: 'numeric',
    month: 'long',
    ...(date.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }),
  });
}

// --- Row ---

interface MessageMenuProps {
  readonly message: Message;
  readonly isMine: boolean;
  readonly canManage: boolean;
  readonly canPin: boolean;
  readonly onDelete: (messageId: string) => void;
  readonly onReply: (message: Message) => void;
  readonly onEdit: (messageId: string) => void;
  /** Pin or unpin: asks for confirmation, except with Shift held. */
  readonly onPin: (message: Message) => void;
  readonly onCopy: (message: Message) => void;
  readonly onRemoveEmbeds: (messageId: string) => void;
  /** Remove all the message's reactions (`MANAGE_MESSAGES`): asks for confirmation. */
  readonly onRemoveReactions: (message: Message) => void;
}

/**
 * What can be done with a message: the same in its bar's menu (the three dots) and in the
 * right-click one, so there aren't two lists that drift apart. The bar's doesn't have "Reply"
 * or the reactions, which are already in sight.
 */
function MessageMenuItems({
  message,
  isMine,
  canManage,
  canPin,
  withReply,
  onQuickReact,
  selectedReaction,
  onDelete,
  onReply,
  onEdit,
  onPin,
  onCopy,
  onRemoveEmbeds,
  onRemoveReactions,
}: MessageMenuProps & {
  readonly withReply: boolean;
  /** Only in the right-click one, and if reacting is allowed: the quick ones, in a submenu. */
  readonly onQuickReact?: ((emoji: string, mine: boolean) => void) | undefined;
  /** The chip the menu was opened on, if it was on one: "View reactions" opens there. */
  readonly selectedReaction?: string | undefined;
}) {
  const { t } = useTranslation(['chat', 'menus', 'common']);
  const requestClose = useContext(PollCloseContext);
  const showReactions = useContext(ViewReactionsContext);
  const markUnread = useContext(MarkUnreadContext);
  const threads = useContext(ThreadsContext);
  const commandPlace = useContext(CommandPlaceContext);
  const thread = useMessageThread(message);
  const threadAction = threadActionFor(message, thread !== null, threads);
  const pinned = message.pinnedAt !== null;
  // Your saved messages (docs/02, `saved_messages`): only this message's state repaints the menu.
  const saved = useIsMessageSaved(message.id);
  const toggleSaved = useToggleSavedMessage();
  const deletable = isMine || canManage;
  // A webhook's message is reported like any other (docs/02): there's just nobody to block.
  const reportable = !isMine && (message.author !== null || message.webhook !== undefined);
  // Removing everyone's is for whoever manages messages (docs/04), and only if there's any.
  const reactionsRemovable =
    canManage && message.deletedAt === null && message.reactions.length > 0;

  return (
    <>
      {withReply ? (
        <MenuItem
          onSelect={() => {
            onReply(message);
          }}
        >
          <CornerUpLeft aria-hidden="true" />
          {t('message.actions.reply')}
        </MenuItem>
      ) : null}
      {threadAction !== null && threads ? (
        <MenuItem
          onSelect={() => {
            if (threadAction === 'open') threads.onOpen(message.id);
            else threads.onCreate(message);
          }}
        >
          <MessagesSquare aria-hidden="true" />
          {threadAction === 'open' ? t('threads.open') : t('threads.create')}
        </MenuItem>
      ) : null}
      {onQuickReact ? (
        <MenuSub>
          <MenuSubTrigger>
            <SmilePlus aria-hidden="true" />
            {t('menus:message.addReactions')}
          </MenuSubTrigger>
          <MenuSubContent className="min-w-0">
            {QUICK_REACTIONS.map((emoji) => {
              const mine = message.reactions.some((r) => r.emoji === emoji && r.me);
              return (
                <MenuItem
                  key={emoji}
                  onSelect={() => {
                    onQuickReact(emoji, mine);
                  }}
                >
                  {mine
                    ? t('message.actions.removeReaction', { emoji })
                    : t('message.actions.reactWith', { emoji })}
                </MenuItem>
              );
            })}
          </MenuSubContent>
        </MenuSub>
      ) : null}
      {/* Who has reacted, with a tab per emoji: only if there's any. */}
      {showReactions && message.reactions.length > 0 && message.deletedAt === null ? (
        <MenuItem
          onSelect={() => {
            showReactions(message, selectedReaction);
          }}
        >
          <Smile aria-hidden="true" />
          {t('menus:message.viewReactions')}
        </MenuItem>
      ) : null}
      {/* A poll isn't edited (docs/02); whoever created it can close it early. A role panel,
          not here either: it's edited in Server settings. */}
      {isMine &&
      !message.poll &&
      message.type !== 'role_panel' &&
      message.type !== 'ticket_panel' ? (
        <MenuItem
          onSelect={() => {
            onEdit(message.id);
          }}
        >
          <Pencil aria-hidden="true" />
          {t('message.actions.edit')}
        </MenuItem>
      ) : null}
      {isMine && message.poll?.endedAt === null && requestClose ? (
        <MenuItem
          onSelect={() => {
            requestClose(message);
          }}
        >
          <Vote aria-hidden="true" />
          {t('poll.end.title')}
        </MenuItem>
      ) : null}
      {/* Removing the link previews: the author or whoever manages messages, if there are any. */}
      {deletable && (message.embeds?.length ?? 0) > 0 ? (
        <MenuItem
          onSelect={() => {
            onRemoveEmbeds(message.id);
          }}
        >
          <ImageOff aria-hidden="true" />
          {t('message.actions.removeEmbeds')}
        </MenuItem>
      ) : null}
      {/* Only what someone has written gets pinned (docs/02, pins): a panel, no. */}
      {canPin && message.type !== 'role_panel' && message.type !== 'ticket_panel' ? (
        <MenuItem
          onSelect={() => {
            onPin(message);
          }}
        >
          {pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
          {pinned ? t('message.actions.unpin') : t('message.actions.pin')}
        </MenuItem>
      ) : null}
      {/* Saving it for yourself, in any conversation (also in DMs and groups). */}
      {message.deletedAt === null ? (
        <MenuItem
          onSelect={() => {
            toggleSaved.mutate({ message, save: !saved });
          }}
        >
          {saved ? <StarOff aria-hidden="true" /> : <Star aria-hidden="true" />}
          {saved ? t('menus:message.removeFromSaved') : t('menus:message.save')}
        </MenuItem>
      ) : null}
      {message.content === '' ? null : (
        <MenuItem
          onSelect={() => {
            onCopy(message);
          }}
        >
          <Copy aria-hidden="true" />
          {t('message.actions.copyText')}
        </MenuItem>
      )}
      {/* The bots' message commands (right click › Apps, U8). */}
      {commandPlace !== undefined && message.deletedAt === null && !isPending(message) ? (
        <AppsSubmenu place={commandPlace} type={3} targetId={message.id} separator="none" />
      ) : null}
      {/* Unread from here, in all your sessions, as in Discord (docs/02, `read_states`). */}
      {markUnread && !isPending(message) ? (
        <MenuItem
          onSelect={() => {
            markUnread(message);
          }}
        >
          <MessageSquareDot aria-hidden="true" />
          {t('menus:message.markUnread')}
        </MenuItem>
      ) : null}
      {deletable || reportable ? <MenuSeparator /> : null}
      {reactionsRemovable ? (
        <MenuItem
          danger
          onSelect={() => {
            onRemoveReactions(message);
          }}
        >
          <Eraser aria-hidden="true" />
          {t('menus:message.removeReactions')}
        </MenuItem>
      ) : null}
      {deletable ? (
        <MenuItem
          danger
          onSelect={() => {
            onDelete(message.id);
          }}
        >
          <Trash2 aria-hidden="true" />
          {t('message.actions.delete')}
        </MenuItem>
      ) : null}
      {reportable ? (
        <MenuItem
          danger
          onSelect={() => {
            startReport({ targetType: 'message', messageId: message.id, author: message.author });
          }}
        >
          <Flag aria-hidden="true" />
          {t('message.actions.report')}
        </MenuItem>
      ) : null}
      <MenuSeparator />
      <MenuItem
        onSelect={() => {
          copyWithNotice(copyableId(message.id), t('common:notices.idCopied'));
        }}
      >
        <IdCard aria-hidden="true" />
        {t('menus:message.copyId')}
      </MenuItem>
    </>
  );
}

interface MessageActionsProps extends MessageMenuProps {
  readonly canReact: boolean;
  readonly onToggleReaction: (messageId: string, emoji: string, mine: boolean) => void;
  readonly onMenuOpenChange: (open: boolean) => void;
}

/**
 * The bar that floats over the message.
 *
 * The three most used reactions are in sight, one click away. **It's only mounted on the row
 * the pointer is on**, and it receives the functions already created: with the virtualized
 * list there are more than thirty live rows at once, and mounting hooks and menus in each one
 * cost more than the network itself (the message took 37 ms to appear, against the acceptance
 * criterion's 16).
 */
function MessageActions({
  canReact,
  onToggleReaction,
  onMenuOpenChange,
  ...menuProps
}: MessageActionsProps) {
  const { t } = useTranslation('chat');
  const { message, onReply } = menuProps;
  const threads = useContext(ThreadsContext);
  const thread = useMessageThread(message);
  const threadAction = threadActionFor(message, thread !== null, threads);
  // The ids of your saved messages, once per session (lib/saved-messages.ts): when hovering the
  // first message, so its menu already knows whether it's saved when opened.
  useSavedMessageIds();
  return (
    <div className="absolute -top-4 right-4 z-10 flex animate-[pop-in_120ms_var(--ease-out)] items-center gap-0.5 rounded-ui bg-surface-overlay p-0.5 shadow-overlay">
      {canReact ? (
        <>
          {QUICK_REACTIONS.map((emoji) => {
            // One per person and emoji: if it's already set, the same button removes it.
            const mine = message.reactions.some((r) => r.emoji === emoji && r.me);
            const action = mine
              ? t('message.actions.removeReaction', { emoji })
              : t('message.actions.reactWith', { emoji });
            return (
              <Tooltip key={emoji} label={action} side="top">
                <button
                  type="button"
                  aria-label={action}
                  aria-pressed={mine}
                  onClick={() => {
                    onToggleReaction(message.id, emoji, mine);
                  }}
                  className="flex size-7 items-center justify-center rounded-[6px] text-base transition-[background-color,transform] duration-150 ease-out hover:bg-surface-hover active:scale-90 aria-pressed:bg-surface-selected"
                >
                  <span aria-hidden="true">{emoji}</span>
                </button>
              </Tooltip>
            );
          })}
          <Popover onOpenChange={onMenuOpenChange}>
            <PopoverTrigger asChild>
              <IconButton
                label={t('message.actions.reactWithOther')}
                size="xs"
                className="rounded-[6px]"
                onPointerEnter={preloadEmojiPicker}
              >
                <SmilePlus aria-hidden="true" />
              </IconButton>
            </PopoverTrigger>
            <PopoverContent side="bottom">
              <EmojiPicker
                onSelect={(picked) => {
                  const { emoji, mine: mine } = reactionFor(message, picked);
                  onToggleReaction(message.id, emoji, mine);
                }}
              />
            </PopoverContent>
          </Popover>
          <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-line" />
        </>
      ) : null}

      <IconButton
        label={t('message.actions.reply')}
        size="xs"
        className="rounded-[6px]"
        onClick={() => {
          onReply(message);
        }}
      >
        <CornerUpLeft aria-hidden="true" />
      </IconButton>

      {threadAction !== null && threads ? (
        <IconButton
          label={threadAction === 'open' ? t('threads.open') : t('threads.create')}
          size="xs"
          className="rounded-[6px]"
          onClick={() => {
            if (threadAction === 'open') threads.onOpen(message.id);
            else threads.onCreate(message);
          }}
        >
          <MessagesSquare aria-hidden="true" />
        </IconButton>
      ) : null}

      {/* There's always something: copy the text, pin, edit, delete or report. */}
      <Menu onOpenChange={onMenuOpenChange}>
        <MenuTrigger asChild>
          <IconButton
            tooltip={false}
            label={t('message.actions.more')}
            size="xs"
            className="rounded-[6px]"
          >
            <MoreHorizontal aria-hidden="true" />
          </IconButton>
        </MenuTrigger>
        <MenuContent>
          <MessageMenuItems {...menuProps} withReply={false} />
        </MenuContent>
      </Menu>
    </div>
  );
}

/** The most the suggestions list measures (`max-h-72`), and its gap with the field. */
const SUGGESTIONS_HEIGHT = 288;
const SUGGESTIONS_GAP = 4;

interface SuggestionsPosition {
  readonly left: number;
  readonly width: number;
  readonly top?: number;
  readonly bottom?: number;
  readonly maxHeight: number;
}

/**
 * Where the editor's suggestions list goes: below the field if it fits (the usual case with
 * the message in the top half), and if not, wherever there's more room. Fixed over the page
 * and not inside the row: the message list would clip it, and the rows below, each with its
 * `transform`, would be painted on top of it.
 */
function useSuggestionsPosition(
  inputRef: RefObject<HTMLTextAreaElement | null>,
  open: boolean,
): SuggestionsPosition | null {
  const [position, setPosition] = useState<SuggestionsPosition | null>(null);
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!open || !input) return;
    const measure = (): void => {
      const box = input.getBoundingClientRect();
      const below = window.innerHeight - box.bottom - SUGGESTIONS_GAP * 2;
      const above = box.top - SUGGESTIONS_GAP * 2;
      const goesBelow = below >= SUGGESTIONS_HEIGHT || below >= above;
      const next: SuggestionsPosition = goesBelow
        ? {
            left: box.left,
            width: box.width,
            top: box.bottom + SUGGESTIONS_GAP,
            maxHeight: Math.min(SUGGESTIONS_HEIGHT, below),
          }
        : {
            left: box.left,
            width: box.width,
            bottom: window.innerHeight - box.top + SUGGESTIONS_GAP,
            maxHeight: Math.min(SUGGESTIONS_HEIGHT, above),
          };
      setPosition((current) =>
        current !== null &&
        current.left === next.left &&
        current.width === next.width &&
        current.top === next.top &&
        current.bottom === next.bottom &&
        current.maxHeight === next.maxHeight
          ? current
          : next,
      );
    };
    measure();
    // It follows the field: if the message list moves, if the window changes or if the field
    // grows with what's typed.
    window.addEventListener('scroll', measure, true);
    window.addEventListener('resize', measure);
    const observer = new ResizeObserver(measure);
    observer.observe(input);
    return () => {
      window.removeEventListener('scroll', measure, true);
      window.removeEventListener('resize', measure);
      observer.disconnect();
    };
  }, [inputRef, open]);
  return open ? position : null;
}

/**
 * Editing inside the row itself. Enter saves, Shift+Enter breaks the line and Escape cancels,
 * and it's said below: a shortcut nobody sees doesn't exist.
 *
 * A text area that grows with what's typed (`field-sizing: content`), not a line: a message
 * with paragraphs or lists was edited squashed into one and lost its line breaks.
 *
 * `@`, `#` and `:` suggest the same as in the composer (components/suggestions.tsx). With the
 * list open, Enter and Tab pick and Escape closes it without leaving editing.
 *
 * Attachments aren't changed when editing: pasting a file here doesn't attach it.
 */
function InlineEditor({
  initial,
  onSave,
  onCancel,
}: {
  readonly initial: string;
  readonly onSave: (content: string) => void;
  readonly onCancel: () => void;
}) {
  const { t } = useTranslation('chat');
  // It's edited the way it reads (`@Ana`, `#general`, `:gato:`), not with the IDs; on saving
  // it goes back to its wire form, plus whatever was typed by hand (like the composer).
  const context = useContext(MentionsContext);
  const [readable] = useState(() =>
    toReadableForm(initial, {
      user: (id) => context.user(id)?.name ?? null,
      role: (id) => context.role(id)?.name ?? null,
      channel: (id) => channelById(useGatewayStore.getState().servers, id)?.channel.name ?? null,
    }),
  );
  // What's picked in the suggestions is noted in the same map the message brings.
  const mentionsRef = useRef(readable.mentions);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const [value, setValue] = useState(readable.text);
  const suggestions = useSuggestions({
    text: value,
    onTextChange: setValue,
    fieldRef: inputRef,
    mentions: mentionsRef,
    searchCandidates: context.searchCandidates,
    searchChannels: context.searchChannels,
    // If there's already an `@Ana` that's another Ana, the new one keeps its token: it doesn't
    // change who the existing one points to (like `toReadableForm`).
    conflictMode: 'token',
  });
  const position = useSuggestionsPosition(inputRef, suggestions.open);

  // The same count as the composer's (lib/message-length.ts): over the limit it isn't saved.
  const lengthId = useId();
  const trimmed = value.trim();
  const length = mayReachCounter(trimmed)
    ? messageLength(messageWire(trimmed, mentionsRef.current, context.searchChannels))
    : NOT_COUNTING;
  const tooLong = length.over > 0;

  const save = (): void => {
    if (trimmed === '' || tooLong) return;
    onSave(messageWire(trimmed, mentionsRef.current, context.searchChannels));
  };
  // On opening, the cursor at the end, as when continuing to type.
  const onMount = useCallback((input: HTMLTextAreaElement | null) => {
    inputRef.current = input;
    if (!input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, []);

  return (
    <div className="flex flex-col gap-1.5 py-1">
      <textarea
        ref={onMount}
        rows={1}
        value={value}
        aria-label={t('message.editing.label')}
        aria-invalid={tooLong ? true : undefined}
        aria-describedby={messageLengthDescribedBy(lengthId, length)}
        {...suggestions.fieldProps}
        onChange={(event) => {
          setValue(event.target.value);
          suggestions.onInput(event.target.value, event.target.selectionStart);
        }}
        onBlur={suggestions.close}
        // Files aren't added when editing (Discord doesn't either): pasting one doesn't leave
        // its address or its HTML in the text, and it says why it isn't attached.
        onPaste={(event) => {
          if (filesFromClipboard(event.clipboardData).length === 0) return;
          event.preventDefault();
          showToast(t('message.editing.noFiles'));
        }}
        onKeyDown={(event) => {
          if (suggestions.onKeyDown(event)) return;
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            save();
          }
          if (event.key === 'Escape') onCancel();
        }}
        className={cn(
          'max-h-[50dvh] min-h-10 resize-none overflow-y-auto rounded-ui bg-surface-raised px-3 py-2 text-message text-primary shadow-raised outline-none ring-2 [field-sizing:content]',
          tooLong ? 'ring-danger' : 'ring-accent-hover/60',
        )}
      />
      {position === null
        ? null
        : createPortal(
            <SuggestionList suggestions={suggestions} className="fixed z-50" style={position} />,
            document.body,
          )}
      <p className="text-xs text-muted">
        <SafeTrans
          t={t}
          i18nKey="message.editing.keybinds"
          components={{ key: <kbd className="font-sans font-medium text-secondary" /> }}
        />
      </p>
      <MessageLengthNote id={lengthId} length={length} />
    </div>
  );
}

/**
 * A function that doesn't change between renders and always calls the latest version of the
 * one it's given: to pass callbacks to memoised components without remaking them.
 */
function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useCallback((...args: A) => ref.current(...args), []);
}

/**
 * "Ana used /dado" over a command's answer (U8; docs/08, U8's section): like a reply's quote,
 * small, with the face and the current name of who used it (`interactionMetadata.user`; a deleted
 * account, the usual "Deleted user") and the command in its style. A user or message command is
 * named in quotes: "Ana used “Save for later”". The name opens the profile, and its right click
 * the person's menu, as everywhere.
 */
function CommandUseLine({
  message,
  compact,
  indent,
  onViewProfile,
}: {
  readonly message: Message;
  readonly compact: boolean;
  readonly indent: string;
  readonly onViewProfile: OpenProfile;
}) {
  const { t } = useListTexts();
  const { userMenu, nickname: nicknameOf, avatar: avatarOf } = useContext(MentionsContext);
  const metadata = message.interactionMetadata;
  const user = useProfile(metadata?.user ?? null);
  if (metadata === undefined) return null;
  const name = user ? (nicknameOf?.(user.id) ?? user.displayName) : t('message.deletedUser');
  const nameProps =
    user && userMenu
      ? onRightClick((x, y) => {
          userMenu(user, x, y);
        })
      : {};
  return (
    <div
      data-command-use={metadata.id}
      className={cn('relative flex min-w-0 items-center gap-1.5 pb-1 text-sm', indent)}
    >
      {compact ? null : (
        <span
          aria-hidden="true"
          className="absolute left-5 top-1/2 h-3 w-6 rounded-tl-[6px] border-l-2 border-t-2 border-line-strong/40"
        />
      )}
      <Avatar
        name={user?.displayName ?? '?'}
        src={user ? (avatarOf?.(user.id) ?? user.avatarUrl) : null}
        accentColor={user?.accentColor}
        size="xs"
        className="size-4 text-[9px]"
      />
      <p className="min-w-0 truncate text-muted">
        <SafeTrans
          t={t}
          i18nKey={
            message.type === 'context_menu_command'
              ? 'commands.used.contextMenu'
              : 'commands.used.slash'
          }
          values={{ name, command: metadata.name }}
          components={{
            user: user ? (
              <button
                type="button"
                onClick={(event) => {
                  onViewProfile(user, event.currentTarget);
                }}
                {...nameProps}
                className="font-medium text-secondary outline-none hover:text-primary hover:underline focus-visible:underline"
              />
            ) : (
              <span className="font-medium text-secondary" />
            ),
            command: <span className="font-medium text-primary" />,
          }}
        />
      </p>
    </div>
  );
}

/** A reply's quote, or null if it doesn't reply to anything. */
function resolveQuote(
  quoted: ReadonlyMap<string, Message> | null,
  replyToId: string | null,
  t: TFunction<'chat'>,
): Quote | null {
  if (replyToId === null) return null;

  const original = quoted?.get(replyToId);
  // If the original was left outside what's loaded it's unknown what it said, but you can go
  // there: that's what's said, instead of a gap that would look like it replies to nothing.
  if (!original) {
    return { id: replyToId, author: null, user: null, text: t('quote.viewOriginal') };
  }
  if (original.deletedAt !== null) {
    return {
      id: replyToId,
      author: null,
      user: null,
      text: t('quote.originalDeleted'),
    };
  }

  return {
    id: replyToId,
    author: senderName(original, t('quote.someone')),
    user: original.author,
    text: original.poll
      ? t('poll.inline', { question: original.poll.question })
      : original.type === 'poll_result'
        ? pollResultText(original.pollEnd, pollResultFormat(formatter()), (key, values) =>
            t(key, values),
          )
        : original.rolePanel
          ? t('rolePanel.inline', { title: original.rolePanel.title })
          : original.ticketPanel
            ? t('ticketPanel.inline', { title: original.ticketPanel.title })
            : original.content === '' && original.sticker !== undefined
              ? original.sticker === null
                ? t('stickers.deleted')
                : t('stickers.inline', { name: original.sticker.name })
              : original.content === '' && richEmbedSummary(original) !== null
                ? (richEmbedSummary(original) ?? '')
                : original.content === '' && componentsText(original) !== null
                  ? // A bot's v2 message: what its text displays say (0.0.27).
                    withReadableChannels(
                      plainMessageText(componentsText(original) ?? ''),
                      t('mention.unknownChannel'),
                    )
                  : onlyComponents(original)
                    ? t('components.preview')
                    : original.content === ''
                      ? t('quote.viewAttachment')
                      : gifFromMessage(original.content) === null
                        ? withReadableChannels(
                            plainMessageText(original.content),
                            t('mention.unknownChannel'),
                          )
                        : t('quote.gif'),
  };
}

interface Quote {
  readonly id: string;
  readonly author: string | null;
  /** Who wrote it, to paint their current name and not the copy's. */
  readonly user: PublicUser | null;
  readonly text: string;
}

interface RowProps {
  readonly message: Message;
  readonly grouped: boolean;
  readonly compact: boolean;
  readonly isMine: boolean;
  /** It comes in with an animation: it's yours and unconfirmed, or someone else's and just arrived. */
  readonly isNew: boolean;
  /** It mentions you: it's highlighted. */
  readonly mentioned: boolean;
  /** The colour of the author's highest role, which tints their name. */
  readonly authorColor: number | null;
  readonly canReact: boolean;
  readonly canManage: boolean;
  readonly canPin: boolean;
  readonly onPin: (message: Message) => void;
  readonly onCopy: (message: Message) => void;
  /** The right-click menu (or the menu key's), at that point on the screen. */
  readonly onContextMenu: (message: Message, x: number, y: number, emoji?: string) => void;
  /** The row that has the pointer or the focus: it's the only one that mounts its actions. */
  readonly active: boolean;
  readonly onActivate: (messageId: string | null) => void;
  readonly onToggleReaction: (messageId: string, emoji: string, mine: boolean) => void;
  readonly onDelete: (messageId: string) => void;
  readonly onReply: (message: Message) => void;
  readonly onEdit: (messageId: string) => void;
  readonly onRemoveEmbeds: (messageId: string) => void;
  /** Remove all the message's reactions (`MANAGE_MESSAGES`): asks for confirmation. */
  readonly onRemoveReactions: (message: Message) => void;
  readonly onViewProfile: OpenProfile;
  readonly replyTo: Quote | null;
  /** Takes you to the replied-to message, even if it isn't loaded. */
  readonly onJumpToMessage: (messageId: string) => void;
  /** It was just jumped to: it flashes so the eye finds it. */
  readonly highlighted: boolean;
  readonly editing: boolean;
  readonly onSaveEdit: (messageId: string, content: string) => void;
  readonly onCancelEdit: () => void;
}

/**
 * A message row.
 *
 * In cozy it's grouped by author and the time shows in the avatar's slot on hover. In compact
 * it all goes on one line and without avatar (docs/08).
 */
const MessageRow = memo(function MessageRow({
  message,
  grouped,
  compact,
  isMine,
  isNew,
  mentioned,
  authorColor,
  canReact,
  canManage,
  canPin,
  onPin,
  onCopy,
  onContextMenu,
  active,
  onActivate,
  onToggleReaction,
  onDelete,
  onReply,
  onEdit,
  onRemoveEmbeds,
  onRemoveReactions,
  onViewProfile,
  replyTo,
  onJumpToMessage,
  highlighted,
  editing,
  onSaveEdit,
  onCancelEdit,
}: RowProps) {
  const { t, f } = useListTexts();
  const pending = isPending(message);
  // Only yours and with no row behind it (docs/03): nothing can be done to it but dismiss it.
  const ephemeral = isEphemeral(message);
  const articleRef = useRef<HTMLElement>(null);
  const menuOpenRef = useRef(false);

  /**
   * With a menu open, the row stays active even if the pointer leaves: Radix sets
   * `pointer-events: none` on the document and that fires a `mouseleave` without the pointer
   * having moved, which unmounted the menu that had just opened.
   */
  const onMenuOpenChange = useCallback(
    (open: boolean) => {
      menuOpenRef.current = open;
      if (open) return;

      requestAnimationFrame(() => {
        if (!articleRef.current?.matches(':hover')) onActivate(null);
      });
    },
    [onActivate],
  );

  const deleted = message.deletedAt !== null;
  // With their current profile: the message's copy is from when it was loaded (docs/03).
  const author = useProfile(message.author);
  // The right click on their name or their avatar opens the person's menu, not the message's.
  const mentionsContext = useContext(MentionsContext);
  const {
    userMenu,
    nickname: nicknameOf,
    avatar: avatarOf,
    user: mentionedUser,
    role: mentionedRole,
  } = mentionsContext;
  // A bot's components (0.0.27): the v2 ones are the message's body; the v1 rows go under it.
  const hasComponents = !deleted && (message.components?.length ?? 0) > 0;
  const v2 = hasComponents && isV2Message(message);
  const componentsEnv = useMemo<ComponentsEnvironment>(
    () => ({
      guildId: message.guildId,
      user: mentionsContext.user,
      role: mentionsContext.role,
      searchCandidates: mentionsContext.searchCandidates,
      searchChannels: mentionsContext.searchChannels,
      renderMarkdown: renderEmbedMarkdown,
    }),
    [message.guildId, mentionsContext],
  );
  // With a nickname in this server, the nickname wins (docs/02, nicknames). A webhook's
  // message is painted with the name it was published with (docs/02, incoming webhooks).
  const webhook = message.webhook;
  const authorName = webhook
    ? webhook.name
    : author
      ? (nicknameOf?.(author.id) ?? author.displayName)
      : t('message.deletedUser');
  const authorContextMenu =
    author && userMenu
      ? onRightClick((x, y) => {
          userMenu(author, x, y);
        })
      : {};
  const quoteAuthor = useProfile(replyTo?.user);
  const quoteName = quoteAuthor
    ? (nicknameOf?.(quoteAuthor.id) ?? quoteAuthor.displayName)
    : (replyTo?.author ?? null);
  // The quote's mentions by their names, like the message's pills (`<@1>` → `@Ana`), with what
  // this place knows. Here and not in `resolveQuote`: the row already follows the mentions'
  // context, so a name that changes repaints it and not every quote of the list.
  const quoteText = useMemo(
    () =>
      replyTo === null
        ? ''
        : withReadableMentions(
            replyTo.text,
            {
              user: (id) => mentionedUser(id)?.name ?? null,
              role: (id) => mentionedRole(id)?.name ?? null,
            },
            { user: t('mention.someone'), role: t('mention.deletedRole') },
          ),
    [replyTo, mentionedUser, mentionedRole, t],
  );
  const nameStyle = authorColor === null ? undefined : { color: hex(authorColor) };

  const gif = useMemo(() => gifFromMessage(message.content), [message.content]);
  // It says how it is, it isn't a button: still (docs/08).
  const pinMark =
    message.pinnedAt === null ? null : (
      <Tooltip label={t('message.pinned')} side="top">
        <span data-still-icons className="ml-1.5 inline-flex align-[-2px] text-muted">
          <Pin aria-label={t('message.pinned')} className="size-3.5" />
        </span>
      </Tooltip>
    );
  const threadsContext = useContext(ThreadsContext);
  // The links whose preview is arriving: their slot is reserved.
  const expected = useMemo(() => expectedEmbedLinks(message), [message]);
  const hasEmbeds = !deleted && ((message.embeds?.length ?? 0) > 0 || expected.length > 0);
  // Klang invite and theme links go as a card; if the message is nothing but one of them,
  // without the link's text above.
  // The regular expressions run once per text, not on every row render.
  const { invites, themes, cardOnly } = useMemo(() => {
    const host = window.location.host;
    const codes = deleted ? [] : findInviteCodes(message.content, host);
    const ids = deleted ? [] : themeLinksIn(message.content, host);
    return {
      invites: codes,
      themes: ids,
      cardOnly:
        (codes.length === 1 && isOnlyAnInvite(message.content, host)) ||
        (ids.length === 1 && isOnlyThemeLink(message.content, host)),
    };
  }, [deleted, message.content]);
  const cards =
    invites.length === 0 && themes.length === 0 ? null : (
      <div className="flex flex-col gap-2 pt-1.5">
        {invites.map((code) => (
          <InviteCard key={code} code={code} mine={isMine} />
        ))}
        {themes.map((id) => (
          <ThemeCard key={id} id={id} mine={isMine} />
        ))}
      </div>
    );
  const body = deleted ? (
    <p className="flex items-center gap-1.5 text-base italic text-muted">
      <Trash2 aria-hidden="true" className="size-3.5" />
      {t('message.deleted')}
      {/* Whoever manages messages can remove the tombstone: it disappears for everyone. */}
      {canManage ? (
        <button
          type="button"
          onClick={() => {
            onDelete(message.id);
          }}
          className="ml-1 rounded-ui px-1 text-sm not-italic font-medium text-secondary underline-offset-2 outline-none transition-colors duration-150 ease-out hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-accent-hover"
        >
          {t('message.removeTombstone')}
        </button>
      ) : null}
    </p>
  ) : message.rolePanel ? (
    // A role panel goes alone: its description, with messages' Markdown.
    <MessageRolePanel
      message={message}
      panel={message.rolePanel}
      description={
        message.rolePanel.description === '' ? null : (
          <MessageContent text={message.rolePanel.description} />
        )
      }
    />
  ) : message.ticketPanel ? (
    // A ticket panel, the same (docs/02, tickets).
    <MessageTicketPanel
      message={message}
      panel={message.ticketPanel}
      description={
        message.ticketPanel.description === '' ? null : (
          <MessageContent text={message.ticketPanel.description} />
        )
      }
    />
  ) : message.poll ? (
    // A poll goes alone: the question is the poll (docs/02, polls).
    <MessagePoll message={message} poll={message.poll} isMine={isMine} />
  ) : v2 ? (
    // A message built from components (v2) has no text of its own: they're its body. In
    // compact they go under the name's line, with the text's indent (below), not squeezed
    // beside it.
    compact ? null : (
      <MessageComponents message={message} env={componentsEnv} />
    )
  ) : gif !== null && !editing ? (
    <MessageGif {...gif} pending={pending} />
  ) : !editing && isImageOnly(message) ? null : editing ? (
    <InlineEditor
      initial={message.content}
      onSave={(content) => {
        onSaveEdit(message.id, content);
      }}
      onCancel={onCancelEdit}
    />
  ) : cardOnly ? (
    cards
  ) : (
    <>
      {/* A sticker without text goes alone (docs/02, server stickers); a webhook's embeds,
          too (their card is below). */}
      {(message.sticker !== undefined || (message.richEmbeds?.length ?? 0) > 0) &&
      message.content === '' ? (
        grouped || compact ? (
          pinMark
        ) : null
      ) : (
        <div
          className={cn(
            'whitespace-pre-wrap break-words text-message',
            // Unconfirmed it's painted dimmer. On confirming only the colour changes and so
            // nothing jumps around.
            pending ? 'text-muted' : 'text-primary',
          )}
        >
          <MessageContent text={message.content} />
          {message.editedAt === null ? null : (
            <span className="ml-1.5 align-baseline text-xs text-muted">{t('message.edited')}</span>
          )}
          {/* Without a header (grouped or compact), the pin mark goes at the end of the text. */}
          {grouped || compact ? pinMark : null}
        </div>
      )}
      {cards}
      {/* The sticker, big, below the text if there is any: 160 px, or 96 in compact. */}
      {message.sticker === undefined ? null : (
        <div className={cn(message.content === '' ? 'pt-0.5' : 'pt-1')}>
          <MessageSticker sticker={message.sticker} compact={compact} pending={pending} />
        </div>
      )}
    </>
  );

  const indent = compact ? 'pl-[68px]' : 'pl-[52px]';
  // A webhook's rich embeds (docs/02, `RichEmbed`): what its service wrote, right under its
  // text in the message's column (a message of embeds only starts with them, next to the
  // avatar), before the link previews Klang computes. Only mounted if there are any.
  const richEmbeds =
    !deleted && !editing && (message.richEmbeds?.length ?? 0) > 0 ? (
      <RichEmbeds embeds={message.richEmbeds ?? []} renderMarkdown={renderEmbedMarkdown} />
    ) : null;

  return (
    <article
      ref={articleRef}
      data-message-id={message.id}
      // The author's animated avatar moves when hovering the message (docs/08).
      data-animates-images
      data-pending={pending}
      data-mention={mentioned || undefined}
      onMouseEnter={() => {
        onActivate(message.id);
      }}
      onMouseLeave={() => {
        if (!menuOpenRef.current) onActivate(null);
      }}
      // Focus counts the same as the pointer: with a keyboard you also have to be able to
      // react and delete.
      onFocus={() => {
        onActivate(message.id);
      }}
      // The right-click menu, the same as the bar's three dots. With the keyboard, the menu
      // key or Shift+F10 from anything in the row. Over selected text, an external link or a
      // field, the browser's.
      onContextMenu={(event) => {
        if (pending || ephemeral || deleted || editing || shouldUseBrowserMenu(event.target)) {
          return;
        }
        event.preventDefault();
        markRow(event.currentTarget);
        onContextMenu(message, event.clientX, event.clientY, reactionFromTarget(event.target));
      }}
      onKeyDown={(event) => {
        if (pending || ephemeral || deleted || editing) return;
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
        event.preventDefault();
        const box = articleRef.current?.getBoundingClientRect();
        markRow(event.currentTarget);
        if (box) {
          onContextMenu(
            message,
            Math.max(8, box.right - 240),
            box.top + 8,
            reactionFromTarget(event.target),
          );
        }
      }}
      className={cn(
        'relative px-4',
        // What mentions you has the dissolved accent and a bar on the left: it's what you look
        // for when coming back to a busy channel.
        mentioned &&
          'bg-accent-soft/70 before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:bg-accent-text',
        active && (mentioned ? 'bg-accent-soft' : 'bg-surface-raised/60'),
        // With its right-click menu open, lit even if the pointer leaves.
        !mentioned && 'data-menu-open:bg-surface-raised/60',
        isNew && 'animate-[message-in_200ms_var(--ease-out)]',
        highlighted && 'animate-[flash_1800ms_var(--ease-out)]',
        grouped ? 'py-0.5' : compact ? 'pb-0.5 pt-1' : 'pb-0.5 pt-3',
      )}
    >
      {active && !editing && !deleted && !ephemeral ? (
        <MessageActions
          message={message}
          isMine={isMine}
          canReact={canReact}
          canManage={canManage}
          canPin={canPin}
          onToggleReaction={onToggleReaction}
          onDelete={onDelete}
          onReply={onReply}
          onEdit={onEdit}
          onPin={onPin}
          onCopy={onCopy}
          onRemoveEmbeds={onRemoveEmbeds}
          onRemoveReactions={onRemoveReactions}
          onMenuOpenChange={onMenuOpenChange}
        />
      ) : null}

      {replyTo ? (
        // An elbow going down to the avatar: it reads as "this hangs from that one". The whole
        // quote leads to the original.
        <button
          type="button"
          onClick={() => {
            onJumpToMessage(replyTo.id);
          }}
          aria-label={
            quoteName === null
              ? t('quote.jumpToOriginal')
              : t('quote.jumpToOriginalOf', { author: quoteName })
          }
          className={cn(
            'group/quote relative flex w-full max-w-full items-center gap-1.5 pb-1 text-left text-sm outline-none',
            indent,
          )}
        >
          {compact ? null : (
            <span
              aria-hidden="true"
              className="absolute left-5 top-1/2 h-3 w-6 rounded-tl-[6px] border-l-2 border-t-2 border-line-strong/40"
            />
          )}
          <CornerUpLeft aria-hidden="true" className="size-3.5 shrink-0 text-muted" />
          {quoteName === null ? null : (
            <span className="shrink-0 font-medium text-secondary group-hover/quote:text-primary">
              {quoteName}
            </span>
          )}
          <span
            className={cn(
              'min-w-0 truncate text-muted group-hover/quote:text-secondary group-focus-visible/quote:underline',
              quoteName === null && 'italic',
            )}
          >
            {quoteText}
          </span>
        </button>
      ) : null}

      {/* Not over the answer to a component or a modal (0.0.27): Discord paints none. */}
      {showsCommandUse(message) ? (
        <CommandUseLine
          message={message}
          compact={compact}
          indent={indent}
          onViewProfile={onViewProfile}
        />
      ) : null}

      {compact ? (
        <div className="flex items-baseline gap-2">
          <time
            dateTime={message.createdAt}
            data-tabular
            className="w-14 shrink-0 whitespace-nowrap text-right text-xs text-muted"
          >
            {f.time(message.createdAt)}
          </time>
          {/* The name opens the profile and its menu, as in normal mode. A webhook has
              neither: its name, and the label that says what it is. */}
          {webhook ? (
            <span className="flex shrink-0 items-baseline gap-1.5">
              <span className="text-message font-semibold text-primary">{authorName}</span>
              <WebhookLabel />
            </span>
          ) : (
            <button
              type="button"
              disabled={!author}
              onClick={(event) => {
                if (author) onViewProfile(author, event.currentTarget);
              }}
              {...authorContextMenu}
              style={nameStyle}
              className="shrink-0 text-message font-semibold text-primary outline-none hover:underline focus-visible:underline disabled:cursor-default disabled:no-underline"
            >
              {authorName}
            </button>
          )}
          {webhook ? null : <BotTagFor user={author} />}
          <div className="min-w-0 flex-1">
            {body}
            {richEmbeds}
          </div>
        </div>
      ) : (
        <div className="flex gap-3">
          <div className="w-10 shrink-0">
            {grouped ? (
              <time
                dateTime={message.createdAt}
                data-tabular
                className={cn(
                  // On one line even if it doesn't fit in the 40 px ("12:40 PM" in English): it's
                  // centred over the avatar column and sticks out a bit on the sides.
                  'relative left-1/2 block w-max -translate-x-1/2 whitespace-nowrap pt-[3px] text-2xs text-muted',
                  active ? 'visible' : 'invisible',
                )}
              >
                {f.time(message.createdAt)}
              </time>
            ) : webhook ? (
              // A webhook has no profile: its face, and nothing opens.
              <div className="mt-0.5">
                <Avatar name={webhook.name} src={webhook.avatarUrl} size="lg" />
              </div>
            ) : author ? (
              <button
                type="button"
                aria-label={t('message.viewProfileOf', { name: authorName })}
                onClick={(event) => {
                  onViewProfile(author, event.currentTarget);
                }}
                {...authorContextMenu}
                className="mt-0.5 block rounded-full outline-none transition-transform duration-150 ease-out active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover"
              >
                <Avatar
                  name={author.displayName}
                  // Their own one in this server, if they have it (P3).
                  src={avatarOf?.(author.id) ?? author.avatarUrl}
                  accentColor={author.accentColor}
                  size="lg"
                />
              </button>
            ) : (
              <Avatar name="?" size="lg" />
            )}
          </div>

          <div className="min-w-0 flex-1">
            {grouped ? null : (
              <header className="flex items-baseline gap-2">
                {webhook ? (
                  <>
                    <span className="truncate text-message font-semibold text-primary">
                      {authorName}
                    </span>
                    <WebhookLabel />
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={!author}
                    onClick={(event) => {
                      if (author) onViewProfile(author, event.currentTarget);
                    }}
                    {...authorContextMenu}
                    style={nameStyle}
                    className="truncate text-message font-semibold text-primary outline-none hover:underline focus-visible:underline disabled:cursor-default disabled:no-underline"
                  >
                    {authorName}
                  </button>
                )}
                {webhook ? null : <BotTagFor user={author} />}
                <time
                  dateTime={message.createdAt}
                  data-tabular
                  className="shrink-0 text-xs text-muted"
                >
                  {f.time(message.createdAt)}
                </time>
                {pinMark}
              </header>
            )}
            {body}
            {richEmbeds}
          </div>
        </div>
      )}

      {v2 && compact ? (
        <MessageComponents message={message} env={componentsEnv} className={indent} />
      ) : null}

      {/* The same with link previews: their component is only mounted if there's any (or any
          on the way). */}
      {hasEmbeds && !editing ? (
        <div className={indent}>
          <MessageEmbeds
            message={message}
            pending={expected}
            onRemove={isMine || canManage ? onRemoveEmbeds : null}
          />
        </div>
      ) : null}

      {/* It's asked here and not inside: most messages have nothing attached, and in a
          virtualized list mounting thirty empty wrappers on every frame is noticeable. */}
      {message.attachments.length > 0 && !v2 ? (
        <div className={indent}>
          <AttachmentList attachments={message.attachments} />
        </div>
      ) : null}

      {/* A bot's buttons and selects (v1), under everything the message shows. A v2 message
          shows only the attachments its components name, inside them. */}
      {hasComponents && !v2 && !editing ? (
        <MessageComponents message={message} env={componentsEnv} className={indent} />
      ) : null}

      {/* The chips, each with its tooltip and its motion (reacciones.tsx). Only if there are any. */}
      {ephemeral ? <EphemeralNote message={message} className={indent} /> : null}

      {message.reactions.length > 0 && !ephemeral ? (
        <MessageReactions
          messageId={message.id}
          reactions={message.reactions}
          disabled={deleted || !canReact}
          onToggle={onToggleReaction}
          className={indent}
        />
      ) : null}

      {/* Its thread's “N replies” (docs/02, threads): only in a server's channel. Also under a
          tombstone: the thread goes on. */}
      {threadsContext ? (
        <ThreadChip message={message} indent={indent} onOpen={threadsContext.onOpen} />
      ) : null}
    </article>
  );
});

/**
 * What a message's rows and menus read from their conversation: closing a poll, opening "View
 * reactions" and what the chips need. In a single wrapper.
 */
function MessageContexts({
  closePoll,
  showReactions,
  reactions,
  markUnread,
  threads,
  commands,
  children,
}: {
  readonly closePoll: (message: Message) => void;
  readonly showReactions: (message: Message, emoji?: string) => void;
  readonly reactions: ReactionsContextValue;
  readonly markUnread: (message: Message) => void;
  readonly threads: ThreadActions | null;
  /** Where its message commands are used (right click › Apps, U8). */
  readonly commands: CommandPlace | undefined;
  readonly children: ReactNode;
}) {
  return (
    <CommandPlaceContext.Provider value={commands}>
      <PollCloseContext.Provider value={closePoll}>
        <ViewReactionsContext.Provider value={showReactions}>
          <MarkUnreadContext.Provider value={markUnread}>
            <ThreadsContext.Provider value={threads}>
              <ReactionsContext.Provider value={reactions}>{children}</ReactionsContext.Provider>
            </ThreadsContext.Provider>
          </MarkUnreadContext.Provider>
        </ViewReactionsContext.Provider>
      </PollCloseContext.Provider>
    </CommandPlaceContext.Provider>
  );
}

/**
 * "New": where what you haven't read starts (the first message after your pointer when you
 * came in, or the one you marked unread). It goes inside the row, like the day's, so the
 * virtualizer measures it. In the accent: it's what calls for you (docs/08).
 */
function UnreadDivider() {
  const { t } = useListTexts();
  return (
    <div
      role="separator"
      aria-label={t('conversation.newMessages')}
      data-unread-divider
      className="flex items-center gap-2 pl-4 pr-3 pt-2 text-xs font-semibold text-accent-text"
    >
      <span aria-hidden="true" className="h-px flex-1 bg-accent" />
      <span aria-hidden="true" className="rounded-full bg-accent-soft px-2 py-0.5 leading-4">
        {t('conversation.newMessages')}
      </span>
    </div>
  );
}

/** The day separator. It goes inside the row so the virtualizer measures it. */
function DaySeparator({ iso }: { readonly iso: string }) {
  const { t, f } = useListTexts();
  const label = dayLabel(iso, t, f);

  return (
    <div
      role="separator"
      aria-label={label}
      className="flex items-center gap-3 px-4 pb-1 pt-5 text-xs font-medium text-muted"
    >
      <span aria-hidden="true" className="h-px flex-1 bg-line" />
      <span aria-hidden="true">{label}</span>
      <span aria-hidden="true" className="h-px flex-1 bg-line" />
    </div>
  );
}

/** What's shown while the first page arrives: the shape of the messages. */
function MessagesSkeleton() {
  const widths = ['w-2/3', 'w-1/2', 'w-3/4', 'w-2/5', 'w-1/2'];

  return (
    <div aria-hidden="true" className="flex flex-col gap-5 px-4 pb-4">
      {widths.map((width, index) => (
        <div key={index} className="flex gap-3" style={{ opacity: 1 - index * 0.15 }}>
          <Skeleton className="size-10 shrink-0 rounded-full" />
          <div className="flex flex-1 flex-col gap-2 pt-1">
            <Skeleton className="h-3 w-28" />
            <Skeleton className={`h-3 ${width}`} />
          </div>
        </div>
      ))}
    </div>
  );
}

/** Who is typing, with their name and three pulsing dots. */
function TypingLine({
  channelId,
  nameOf,
}: {
  readonly channelId: string;
  readonly nameOf: (userId: string) => string;
}) {
  // Without you or whoever you have blocked (`whoIsTyping`). A notice expiring is removed from
  // the store by a timer there, one for the whole app: none is needed here.
  const typists = useWhoIsTyping(channelId);
  const names = typists.map((userId) => nameOf(userId));

  // The line always takes up space: if it appeared and disappeared, the typing field would
  // jump every time someone types.
  return (
    <p role="status" className="flex h-6 items-center gap-2 px-1 text-xs text-secondary">
      {names.length === 0 ? null : (
        <>
          <TypingDots />
          <span className="truncate">
            <RenderBoundary resetKey={names.join(',')} fallback={null}>
              <TypingPhrase names={names} />
            </RenderBoundary>
          </span>
        </>
      )}
    </p>
  );
}

/** What a message row that couldn't be painted leaves in its place: a quiet line, not a hole. */
function RowFailed() {
  const { t } = useTranslation('common');
  return <p className="px-4 py-1 text-sm text-muted">{t('renderFailed.message')}</p>;
}

// --- The conversation ---

export interface ConversationPermissions {
  readonly canSend: boolean;
  readonly canAttach: boolean;
  readonly canReact: boolean;
  /** Delete other people's messages. */
  readonly canManage: boolean;
  /** Pin and unpin (PIN_MESSAGES; in DMs and groups, always). */
  readonly canPin: boolean;
  /**
   * The slowmode you have to wait in this channel, in seconds (docs/02). 0 or absent: there
   * isn't one, or you don't wait for it (you manage messages or the channel).
   */
  readonly slowmode?: number;
  /** If you're timed out in the server (docs/04), until when (ISO). */
  readonly timedOutUntil?: string | null;
  /**
   * What's missing to be able to write because of the server's verification level (docs/04),
   * if they could write without it: instead of the composer it says what and when.
   */
  readonly verification?: PendingVerification | null;
  /**
   * A feature limit of yours that takes this conversation away (docs/02, limiting features):
   * instead of the composer it says what and until when, with the way to the decision.
   */
  readonly featureLimit?: FeatureLimit | null;
}

export interface ConversationProps {
  readonly channelId: string;
  /** For the list's `aria-label` and for the placeholder. */
  readonly title: string;
  readonly placeholder: string;
  readonly header: ReactNode;
  /** The right-hand panel (members), already decided by whoever uses it. */
  readonly panel: ReactNode;
  /** What goes at the very top, when there's no more history to load. */
  readonly beginning: ReactNode;
  readonly permissions: ConversationPermissions;
  readonly mentions: MentionContext;
  readonly nameOf: (userId: string) => string;
  readonly colorOf: (userId: string) => number | null;
  readonly onViewProfile: OpenProfile;
  /** A person's right-click menu (their name or their avatar in a message). */
  readonly onUserMenu?: ((user: PublicUser, x: number, y: number) => void) | undefined;
  readonly searchCandidates?: ((query: string) => Promise<MentionCandidate[]>) | undefined;
  /** The channels that can be mentioned with #. Only in a server. */
  readonly searchChannels?: ((query: string) => MentionCandidate[]) | undefined;
  /** What the conversation is: it changes how it's named in the pin notices. */
  readonly scope: PinScope;
  /** Opens the header's pinned list (the notice's "See all"). */
  readonly onViewPinned?: (() => void) | undefined;
  /**
   * Explains better than the error text why a message didn't go out, if it knows (in a DM:
   * the other person only accepts messages from their friends, and you can send them a
   * request). Without this, or if it returns null, the error text is shown.
   */
  readonly explainSendError?: ((error: ApiRequestError) => ReactNode) | undefined;
  /**
   * Threads (docs/02, threads), in a server's text or voice channel: stable (memoised by whoever
   * uses it), since every row reads it. Without it, nothing of threads shows.
   */
  readonly threads?: ThreadActions | undefined;
  /**
   * The bots' commands (Klang 0.0.26, docs/08): the server's id (or the DM's, with a bot) where
   * the composer's `/` opens the picker. Without it (a DM between people, a group), `/` is text.
   */
  readonly commandsIn?: string | undefined;
}

/**
 * Why a message didn't go out or wasn't saved, in a sentence. Too long (the API's `400` on
 * `content`, which the composer's counter should already prevent) says the limit, rather than
 * "something you sent isn't valid"; anything else, the error's own text.
 */
function messageFailure(error: Error, tooLong: string): string {
  return error instanceof ApiRequestError && isMessageTooLong(error.code, error.details)
    ? tooLong
    : error.message;
}

/**
 * Why the last message didn't go out, inside the composer. Never a silent failure: the
 * optimistic message is withdrawn and its text goes back to the field, so you have to say why.
 */
function SendErrorNotice({
  children,
  onClose,
}: {
  readonly children: ReactNode;
  readonly onClose: () => void;
}) {
  const { t } = useTranslation('common');
  return (
    <div
      role="alert"
      className="flex animate-[fade-in_150ms_var(--ease-out)] items-start gap-2 border-b border-line py-2 pl-3 pr-1 text-sm text-secondary"
    >
      <div className="min-w-0 flex-1 text-pretty">{children}</div>
      <IconButton tooltip={false} label={t('actions.close')} size="xs" onClick={onClose}>
        <X aria-hidden="true" />
      </IconButton>
    </div>
  );
}

/**
 * A conversation: the message list, virtualized, and the composer.
 *
 * DMs, groups and server channels share it. What changes between them —the header, the members
 * panel, who can be mentioned, what can be done— comes in through props, and so there's a single
 * message list to measure and maintain.
 */
export function Conversation({
  channelId,
  title,
  placeholder,
  header,
  panel,
  beginning,
  permissions,
  mentions,
  nameOf,
  colorOf,
  onViewProfile,
  onUserMenu,
  searchCandidates,
  searchChannels,
  scope,
  onViewPinned,
  explainSendError,
  threads,
  commandsIn,
}: ConversationProps) {
  const { t } = useTranslation(['chat', 'common']);
  // Separately: `t` is passed to `resolveQuote`, which expects plain `chat`'s.
  const { t: tSearch } = useTranslation('search');
  const { t: tDecisions } = useTranslation('decisions');
  const limitDate = useLimitDate();
  const f = useFormatter();
  const { data: settings } = useSettings(true);
  const query = useChannelMessages(channelId);
  const send = useSendMessage(channelId);
  const typing = useTypingIndicator(channelId);
  const markRead = useMarkRead(channelId);
  const markUnread = useMarkUnread(channelId);
  /**
   * Marked unread by hand (here or in another session of yours): its pointer, while the
   * conversation holds it unread (docs/02, `read_states`). Only this channel's repaints this.
   */
  const unreadMark = useGatewayStore((state) => state.unreadMarks[channelId] ?? null);
  /**
   * Where "New" goes after coming in (or back to the window) with something unread: the
   * pointer you had, with its channel (the DM route doesn't remount between conversations). It
   * stays until you leave or write, as in Discord.
   */
  const [entryUnread, setEntryUnread] = useState<{ channel: string; pointer: string } | null>(null);
  const toggleReaction = useToggleReaction(channelId, (error) => {
    notifyFailure(error, t('message.reaction.failed'));
  });
  const deleteMessage = useDeleteMessage(channelId);
  const editMessage = useEditMessage(channelId);
  const removeEmbeds = useSuppressEmbeds(channelId);
  const closePoll = useEndPoll(channelId);
  /** The create-a-poll dialog (the composer's button). */
  const [creatingPoll, setCreatingPoll] = useState(false);
  /** The poll that's going to be closed early: it asks first. */
  const [pollToClose, setPollToClose] = useState<Message | null>(null);
  const onCreatePoll = useCallback(() => {
    setCreatingPoll(true);
  }, []);
  const requestPollClose = useCallback((message: Message) => {
    setPollToClose(message);
  }, []);
  /** The message whose link previews are going to be removed: it asks first. */
  const [embedsToRemove, setEmbedsToRemove] = useState<string | null>(null);
  const removeReactions = useRemoveReactions(channelId);
  /** The message whose reactions are all going to be removed: it asks first. */
  const [reactionsToRemove, setReactionsToRemove] = useState<Message | null>(null);
  // Who I am, by their id: the session knows it before the READY arrives. With the gateway's
  // user, the rows didn't know which ones were yours until then and, when it arrived, they all
  // repainted at once, right when you start reading and dragging.
  const { data: session } = useCurrentUser();
  const meId = useGatewayStore((state) => state.user?.id) ?? session?.id ?? null;
  const queryClient = useQueryClient();

  const [activeMessage, setActiveMessage] = useState<string | null>(null);
  /** The message that was jumped to: it flashes for a moment. */
  const [highlighted, setHighlighted] = useState<string | null>(null);
  /** The jump waits for its message to be in the list to go to it. */
  const jumpRef = useRef<string | null>(null);
  /** Changes with each requested jump, to look even if the list hasn't changed. */
  const [jumps, setJumps] = useState(0);
  const centeringRef = useRef(0);
  const [editing, setEditing] = useState<string | null>(null);
  const [replyingTo, setReplyingTo] = useState<Message | null>(null);
  const replyAuthor = useProfile(replyingTo?.author);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [uploadError, setUploadError] = useState<AttachmentError | null>(null);
  const [uploading, setUploading] = useState(false);
  /** The last send that didn't go out, and in which channel. */
  const [sendError, setSendError] = useState<{ channelId: string; error: Error } | null>(null);
  const [dragging, setDragging] = useState(false);
  // dragenter and dragleave also fire when passing over each child: the count is kept to know
  // when the conversation has really been left.
  const dragEnterCount = useRef(0);

  const hasFiles = (event: DragEvent): boolean => event.dataTransfer.types.includes('Files');
  const onDragEnter = (event: DragEvent): void => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragEnterCount.current += 1;
    setDragging(true);
  };
  const onDragOver = (event: DragEvent): void => {
    if (!hasFiles(event)) return;
    // Without this the browser doesn't allow dropping (and would open the file in the tab).
    event.preventDefault();
    event.dataTransfer.dropEffect = permissions.canAttach ? 'copy' : 'none';
  };
  const onDragLeave = (event: DragEvent): void => {
    if (!hasFiles(event)) return;
    dragEnterCount.current = Math.max(0, dragEnterCount.current - 1);
    if (dragEnterCount.current === 0) setDragging(false);
  };
  const onDropFiles = (event: DragEvent): void => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragEnterCount.current = 0;
    setDragging(false);
    // The server checks it again when uploading; here it only avoids trying.
    if (permissions.canAttach && event.dataTransfer.files.length > 0) {
      void uploadFiles(event.dataTransfer.files);
    }
  };
  const scrollRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const lastTypingRef = useRef(0);
  const stickToBottomRef = useRef(true);
  // Far from the latest (more than a screen and a half above): "Jump to present" shows
  // up. Per channel, so that it doesn't stay on when switching chats.
  const [farFromBottom, setFarFromBottom] = useState<{
    readonly channel: string;
    readonly value: boolean;
  }>({
    channel: '',
    value: false,
  });
  const contentRef = useRef<HTMLDivElement>(null);
  /** When the person moved the scroll themselves (wheel, finger, bar, keyboard). */
  const gestureRef = useRef(Number.NEGATIVE_INFINITY);
  /** How much is left below what's visible: what's kept when loading older messages. */
  const distanceToBottomRef = useRef(0);
  /** Until when that distance keeps being kept (the new rows are still being measured). */
  const anchorUntilRef = useRef(0);
  /** The first painted message, with its channel: if it changes without changing channel, older ones were loaded. */
  const firstRef = useRef<{ channel: string; id: string | null } | null>(null);
  const lastReadRef = useRef<string | null>(null);
  /** The channel whose entry has already been looked at for "New". */
  const enteredRef = useRef<string | null>(null);
  /** Whether the window was in front on the last pass: coming back to it also shows "New". */
  const wasInFrontRef = useRef(false);
  /**
   * The channel that, on coming back to the window, wasn't at the bottom: what arrived meanwhile
   * is below, unseen, so nothing is read until the person gets there (0.0.23).
   */
  const waitingForBottomRef = useRef<string | null>(null);
  /** Reaching the bottom after that: the pass it triggers counts as coming back. */
  const reachedBottomRef = useRef(false);
  /** Bumped when the bottom is reached while waiting: it runs the reading pass again. */
  const [bottomReached, setBottomReached] = useState(0);
  /** When the person scrolled with the wheel, a finger or the keyboard (not a click). */
  const scrollGestureRef = useRef(Number.NEGATIVE_INFINITY);

  const compact = settings?.density === 'compact';

  // Stable between renders: if they changed, each row's `memo` would be useless.
  const toggleReactionMutate = toggleReaction.mutate;
  const deleteMutate = deleteMessage.mutate;
  const onToggleReaction = useCallback(
    (messageId: string, emoji: string, mine: boolean) => {
      toggleReactionMutate({ messageId, emoji, remove: mine });
    },
    [toggleReactionMutate],
  );
  const onDelete = useCallback(
    (messageId: string) => {
      deleteMutate(messageId);
    },
    [deleteMutate],
  );
  const onActivate = useCallback((messageId: string | null) => {
    setActiveMessage(messageId);
  }, []);
  const onReply = useCallback((message: Message) => {
    setReplyingTo(message);
    composerRef.current?.focus();
  }, []);
  const onEdit = useCallback((messageId: string) => {
    setEditing(messageId);
  }, []);
  const onCancelEdit = useCallback(() => {
    setEditing(null);
  }, []);
  const onRemoveEmbeds = useCallback((messageId: string) => {
    setEmbedsToRemove(messageId);
  }, []);
  const onRemoveReactions = useCallback((message: Message) => {
    setReactionsToRemove(message);
  }, []);
  const onRemoveAttachment = useCallback((id: string) => {
    setAttachments((current) => current.filter((attachment) => attachment.id !== id));
  }, []);

  const editMutate = editMessage.mutate;
  const onSaveEdit = useCallback(
    (messageId: string, content: string) => {
      setEditing(null);
      // If it isn't saved (AutoMod, offline), it says why: the message stays as it was, and
      // without this it would look like it had been saved.
      editMutate(
        { messageId, content },
        {
          onError: (error) => {
            notifyFailure(
              error,
              messageFailure(error, t('composer.tooLongSent', { max: MESSAGE_MAX_LENGTH })),
            );
          },
        },
      );
    },
    [editMutate, t],
  );

  // --- Pinning, copying and the right-click menu ---

  const pinConfirmation = usePinConfirmation({
    channelId,
    scope,
    mentions,
    colorOf,
  });
  /** Shift held when choosing "Pin": it doesn't ask (the confirmation says so). */
  const shiftRef = useRef(false);
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      shiftRef.current = event.shiftKey;
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
    };
  }, []);
  const requestPin = pinConfirmation.request;
  const onPin = useCallback(
    (message: Message) => {
      requestPin(message, shiftRef.current);
    },
    [requestPin],
  );

  /** The text as it reads: `<@id>` becomes `@Ana`. */
  const onCopy = useStableCallback((message: Message) => {
    const text = withReadableMentions(
      message.content,
      {
        user: (id) => mentions.user(id)?.name ?? null,
        role: (id) => mentions.role(id)?.name ?? null,
      },
      { user: t('mention.someone'), role: t('mention.deletedRole') },
    );
    copyWithNotice(text, t('common:notices.textCopied'));
  });

  const [contextMenu, setContextMenu] = useState<{
    readonly message: Message;
    readonly x: number;
    readonly y: number;
    /** It was opened on a chip: "View reactions" opens on its tab. */
    readonly emoji: string | undefined;
  } | null>(null);
  const onContextMenu = useCallback((message: Message, x: number, y: number, emoji?: string) => {
    setContextMenu({ message, x, y, emoji });
  }, []);

  /** "View reactions": the message and the tab it opens with (null: the one with the most). */
  const [reactionsView, setReactionsView] = useState<{
    readonly messageId: string;
    readonly emoji: string | null;
  } | null>(null);
  const requestShowReactions = useCallback((message: Message, emoji?: string) => {
    setReactionsView({ messageId: message.id, emoji: emoji ?? null });
  }, []);
  const reactionsContext = useMemo(() => ({ channelId, meId }), [channelId, meId]);

  /** From oldest to newest, which is how it's read. The API gives them the other way round. */
  const channelMessages = useMemo(() => (query.data?.pages ?? []).flat().reverse(), [query.data]);
  /**
   * What the list paints: with the local rows of the commands used here (lib/interactions.ts),
   * in their place by time. Only the list: what's read and "New" go by the channel's messages.
   */
  const localRows = useLocalRows(channelId);
  const messages = useMemo(
    () => withLocalRows(channelMessages, localRows),
    [channelMessages, localRows],
  );
  // Where bots are off (0.0.31, a self install's default), there are no commands: `/` is text.
  const botsOn = useBotsOn();
  const commandPlace = useMemo<CommandPlace | undefined>(
    () => (commandsIn === undefined || !botsOn ? undefined : { guildId: commandsIn, channelId }),
    [commandsIn, channelId, botsOn],
  );
  /** The "View reactions" one, as it is now: its numbers change with each reaction. */
  const reactionsMessage =
    reactionsView === null
      ? null
      : (messages.find((m) => m.id === reactionsView.messageId) ?? null);

  /**
   * Only the messages someone replies to, indexed by id. Indexing them all with 10,000
   * messages ate the send's 16 ms budget on its own.
   */
  const quoted = useMemo(() => {
    const needed = new Set<string>();
    for (const message of messages) {
      if (message.replyToId !== null) needed.add(message.replyToId);
    }
    if (needed.size === 0) return null;

    const byId = new Map<string, Message>();
    for (const message of messages) {
      if (needed.has(message.id)) byId.set(message.id, message);
    }
    return byId;
  }, [messages]);

  /**
   * Each reply's quote, once: resolved on every render it was a new object, and the row that
   * replies to something repainted whole on every scroll frame.
   */
  const quotes = useMemo(() => new Map<string, Quote | null>(), [quoted, t]);
  const quoteOf = (replyToId: string | null): Quote | null => {
    if (replyToId === null) return null;
    let quote = quotes.get(replyToId);
    if (quote === undefined) {
      quote = resolveQuote(quoted, replyToId, t);
      quotes.set(replyToId, quote);
    }
    return quote;
  };

  /**
   * What each row shape (`rowKind`) really measures: the smallest height seen, which is that of
   * a single line of text.
   *
   * With a fixed estimate, each row coming into view measured something else, and the list
   * corrected the scroll and repainted whole **once per row** (the ones above force a
   * synchronous render so that what's being read doesn't move): when dragging upwards it was
   * eight renders in a frame, and the frame was lost. With what's learnt, almost all of them
   * measure what was estimated and there's nothing to correct.
   */
  const heightsRef = useRef(new Map<string, number>());
  const estimateSize = useCallback(
    (index: number) => {
      const message = messages[index];
      if (!message) return ESTIMATED_ROW_HEIGHT;
      const kind = rowKind(message, layoutOf(messages, index), compact);
      return heightsRef.current.get(kind) ?? ESTIMATED_ROW_HEIGHT;
    },
    [messages, compact],
  );
  const measureRow = useCallback(
    (
      element: Element,
      entry: ResizeObserverEntry | undefined,
      instance: Virtualizer<HTMLDivElement, Element>,
    ) => {
      const height = defaultMeasureElement(element, entry, instance);
      const kind = element.getAttribute('data-row-kind');
      if (kind !== null && height > 0) {
        const seen = heightsRef.current.get(kind);
        if (seen === undefined || height < seen) heightsRef.current.set(kind, height);
      }
      return height;
    },
    [],
  );
  // With a nonce, the key comes from it: that way the optimistic one and the confirmed one are
  // the same row and it isn't rebuilt (a viewer open on it closed when MESSAGE_CREATE arrived).
  // Stable between renders: if it changed, the list would recompute the position of all the
  // loaded messages on every scroll frame.
  const getItemKey = useCallback(
    (index: number) => {
      const message = messages[index];
      if (!message) return index;
      // A command's answer takes the key of the row that waited for it (lib/interactions.ts).
      const local = localRowKey(message);
      if (local !== null) return local;
      return message.nonce == null ? message.id : `pending:${message.nonce}`;
    },
    [messages],
  );

  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => scrollRef.current,
    estimateSize,
    measureElement: measureRow,
    // Without overscan, dragging fast leaves blank gaps.
    overscan: 12,
    getItemKey,
  });

  const scrollToBottom = useCallback(() => {
    const element = scrollRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, []);

  useEffect(() => {
    stickToBottomRef.current = true;
    setHighlighted(null);
    jumpRef.current = null;
    cancelAnimationFrame(centeringRef.current);
    // If you had jumped to an old message when leaving, on coming back you enter at the
    // present, as always.
    if (isAwayFromPresent(queryClient, channelId)) {
      void queryClient.resetQueries({ queryKey: messagesKey(channelId) });
    }
    scrollToBottom();
  }, [channelId, scrollToBottom, queryClient]);

  // So that `onJumpToMessage` doesn't change with each message (it would break the rows' memo).
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const onJumpToMessage = useCallback(
    (messageId: string) => {
      stickToBottomRef.current = false;
      anchorUntilRef.current = 0;
      jumpRef.current = messageId;
      setJumps((n) => n + 1);
      if (!messagesRef.current.some((message) => message.id === messageId)) {
        // It isn't loaded: what's around it is fetched and the list becomes that.
        void loadAround(queryClient, channelId, messageId).catch(() => {
          jumpRef.current = null;
        });
      }
    },
    [queryClient, channelId],
  );

  // A jump requested from outside (a notification): as soon as the conversation has its first
  // page. Not before: the initial load would overwrite what's around the message.
  const requestedJump = useNotificationBell((s) => s.jumpTo);
  const loaded = !query.isPending;
  useEffect(() => {
    if (!loaded || requestedJump?.channelId !== channelId) return;
    jumpDone();
    onJumpToMessage(requestedJump.messageId);
  }, [loaded, requestedJump, channelId, onJumpToMessage]);

  /**
   * When the jump's message is already in the list, it's centred and flashes. By hand and over
   * a few frames: the rows around it are measured when painted and move it, so it's corrected
   * until it stays still.
   */
  useEffect(() => {
    const id = jumpRef.current;
    const element = scrollRef.current;
    if (id === null || !element) return;
    const index = messages.findIndex((message) => message.id === id);
    if (index === -1) return;
    jumpRef.current = null;
    stickToBottomRef.current = false;
    anchorUntilRef.current = 0;
    setHighlighted(id);

    // The loop doesn't live in this effect: if it did, the next render would cut it.
    cancelAnimationFrame(centeringRef.current);
    let attempts = 0;
    let stillFrames = 0;
    const center = (): void => {
      const row = element.querySelector(`article[data-message-id="${id}"]`);
      if (row) {
        const box = row.getBoundingClientRect();
        const frame = element.getBoundingClientRect();
        const offset = box.top + box.height / 2 - (frame.top + frame.height / 2);
        if (Math.abs(offset) > 2) {
          element.scrollTop += offset;
          stillFrames = 0;
        } else {
          stillFrames++;
        }
      } else {
        element.scrollTop = virtualizer.getOffsetForIndex(index, 'center')?.[0] ?? 0;
      }
      attempts++;
      if (stillFrames < 3 && attempts < 60) centeringRef.current = requestAnimationFrame(center);
    };
    center();
  }, [messages, jumps, virtualizer]);

  // The flash turns itself off.
  useEffect(() => {
    if (highlighted === null) return;
    const timer = setTimeout(() => {
      setHighlighted(null);
    }, FLASH_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [highlighted]);

  useEffect(
    () => () => {
      cancelAnimationFrame(centeringRef.current);
    },
    [],
  );

  /** Goes back to the latest, from a jump to the past. */
  const backToPresent = useCallback(async () => {
    stickToBottomRef.current = true;
    await queryClient.resetQueries({ queryKey: messagesKey(channelId) });
    scrollToBottom();
  }, [queryClient, channelId, scrollToBottom]);

  /**
   * At the very bottom while you're at the bottom, however much it grows: rows are measured
   * **after** being painted, images without dimensions grow when they load and the composer
   * changes height. Before, it insisted for a few frames on entering and then stopped
   * looking, so an image that arrived late left you mid-chat.
   */
  useEffect(() => {
    const element = scrollRef.current;
    const content = contentRef.current;
    if (!element || !content) return;
    const observer = new ResizeObserver(() => {
      if (stickToBottomRef.current) {
        element.scrollTop = element.scrollHeight;
      } else if (performance.now() < anchorUntilRef.current) {
        element.scrollTop =
          element.scrollHeight - element.clientHeight - distanceToBottomRef.current;
      }
    });
    observer.observe(content);
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, []);

  /**
   * When loading older messages, what you were reading doesn't move: what was left below is
   * kept. It runs before painting, so not even one moved frame is seen.
   */
  useLayoutEffect(() => {
    const element = scrollRef.current;
    const first = messages[0]?.id ?? null;
    const previous = firstRef.current;
    firstRef.current = { channel: channelId, id: first };
    if (previous?.channel !== channelId || previous.id === null || previous.id === first) return;
    if (!element || stickToBottomRef.current) return;
    // The rows that just arrived are measured in the next frames and grow above what's being
    // read: meanwhile, the observer below keeps the distance.
    anchorUntilRef.current = performance.now() + ANCHOR_MS;
    element.scrollTop = element.scrollHeight - element.clientHeight - distanceToBottomRef.current;
  }, [messages, channelId]);

  const markReadMutate = markRead.mutate;
  // With the window behind (a game in front, minimised, in the tray, another tab) what arrives
  // hasn't been read, as in Discord: it stays unread, with its dot and its mentions, and is
  // marked on coming back, which is when it's really seen. If on coming back the conversation
  // isn't at the bottom, what arrived is below, still unseen: it's marked on reaching it.
  const inForeground = useWindowFocused();
  useEffect(() => {
    // With a new message it scrolls down **only if the user was already at the bottom**.
    if (stickToBottomRef.current) scrollToBottom();

    const backInFront =
      (inForeground && !wasInFrontRef.current) || (inForeground && reachedBottomRef.current);
    wasInFrontRef.current = inForeground;
    reachedBottomRef.current = false;
    // Marked unread by hand: nothing is read on its own until it's let go (leaving and coming
    // back, scrolling to the bottom or writing), as in Discord. Then it's looked at again.
    if (unreadMark !== null) {
      lastReadRef.current = null;
      return;
    }
    if (backInFront && !stickToBottomRef.current) waitingForBottomRef.current = channelId;

    const last = channelMessages.at(-1);
    // Far from the present, the last loaded one isn't the last one: it isn't marked as read.
    if (
      inForeground &&
      waitingForBottomRef.current !== channelId &&
      last &&
      !query.hasPreviousPage &&
      !isPending(last) &&
      last.id !== lastReadRef.current
    ) {
      const firstPass = enteredRef.current !== channelId;
      enteredRef.current = channelId;
      lastReadRef.current = last.id;
      // At the present it's read up to the channel's latest, even if it isn't in the list: a
      // removed tombstone is still the channel's last message, and marking only what's visible
      // would leave the channel unread forever.
      const state = useGatewayStore.getState();
      const channelLast =
        conversationById(state.privateChannels, channelId)?.lastMessageId ??
        state.lastMessages[channelId] ??
        null;
      const upTo =
        channelLast !== null && BigInt(channelLast) > BigInt(last.id) ? channelLast : last.id;
      // The latest is yours and written from the text box: the API takes it as read when saving
      // it (send-message.ts), and your sessions with its `MESSAGE_CREATE`. Marking it again
      // would be a request (and a `MESSAGE_ACK` to each session) for every message you write.
      // The send's response can arrive before its `MESSAGE_CREATE`: that's why it also holds for
      // what was written since the page started, even if here it isn't yet recorded as read. One
      // of yours from before that the database doesn't take as read is marked.
      const readHere = state.readStates[channelId]?.lastReadMessageId ?? null;
      const mineAlreadyRead =
        upTo === last.id &&
        state.user !== null &&
        last.author?.id === state.user.id &&
        (last.type === 'default' || last.type === 'reply') &&
        ((readHere !== null && BigInt(readHere) >= BigInt(upTo)) ||
          timestampOf(BigInt(last.id)) >= PAGE_STARTED_AT);
      // "New" where what you hadn't read starts: on coming in, or back to the window, with
      // something unread. Not for what arrives while you're looking.
      if (
        (firstPass || backInFront) &&
        readHere !== null &&
        BigInt(readHere) < BigInt(upTo) &&
        !mineAlreadyRead
      ) {
        setEntryUnread({ channel: channelId, pointer: readHere });
      }
      if (!mineAlreadyRead) markReadMutate(upTo);
    }
  }, [
    channelMessages,
    scrollToBottom,
    markReadMutate,
    query.hasPreviousPage,
    channelId,
    inForeground,
    unreadMark,
    bottomReached,
  ]);

  // Nothing written yet (a standalone thread just opened): the effect above has no message to
  // read up to, but the channel's latest (the thread's own id, set when you follow it, even with
  // it open) can be unread, and without this it stayed unread forever under its channel.
  const channelLatest = useGatewayStore((state) => state.lastMessages[channelId] ?? null);
  const isEmpty = query.isSuccess && channelMessages.length === 0 && !query.hasPreviousPage;
  useEffect(() => {
    if (!isEmpty || !inForeground || unreadMark !== null || channelLatest === null) return;
    if (!channelHasUnread(channelLatest, useGatewayStore.getState().readStates[channelId])) return;
    markReadMutate(channelLatest);
  }, [isEmpty, inForeground, unreadMark, channelLatest, channelId, markReadMutate]);

  // Coming into a conversation is "coming back": what was marked unread (here before, or in
  // another session) gets read as usual. And leaving lets go of it, with the channel unread.
  useEffect(() => {
    useGatewayStore.getState().releaseUnreadMark(channelId);
    return () => {
      useGatewayStore.getState().releaseUnreadMark(channelId);
    };
  }, [channelId]);

  const markUnreadMutate = markUnread.mutate;
  const onMarkUnread = useCallback(
    (message: Message) => {
      markUnreadMutate(message.id, {
        onError: (error) => {
          notifyFailure(error, t('message.markUnreadFailed'));
        },
      });
    },
    [markUnreadMutate, t],
  );

  /** Where "New" goes: what you marked unread or, if not, what you came in with. */
  const dividerPointer =
    unreadMark ?? (entryUnread?.channel === channelId ? entryUnread.pointer : null);
  const dividerIndex = useMemo(() => {
    if (dividerPointer === null) return -1;
    const pointer = BigInt(dividerPointer);
    const index = messages.findIndex(
      (message) =>
        !isPending(message) &&
        !isInteractionRow(message) &&
        !isEphemeral(message) &&
        BigInt(message.id) > pointer,
    );
    // Only if it really is the first unread: the one before it is loaded, or there's nothing older.
    if (index === -1 || (index === 0 && query.hasNextPage)) return -1;
    return index;
  }, [messages, dividerPointer, query.hasNextPage]);

  /**
   * Scrolling to the bottom by hand lets go of what was marked unread, as in Discord: it's read
   * then. The divider stays where it was until you leave.
   */
  const releaseAtBottom = (): void => {
    const element = scrollRef.current;
    if (unreadMark === null || !element || query.hasPreviousPage) return;
    const toBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
    if (toBottom >= STICK_TO_BOTTOM_PX) return;
    setEntryUnread({ channel: channelId, pointer: unreadMark });
    useGatewayStore.getState().releaseUnreadMark(channelId);
  };
  const onScrollGesture = (): void => {
    onGesture();
    scrollGestureRef.current = performance.now();
  };

  const onGesture = (): void => {
    gestureRef.current = performance.now();
    // A new gesture rules: the position from before loading stops being kept.
    anchorUntilRef.current = 0;
  };

  const onScroll = (): void => {
    const element = scrollRef.current;
    if (!element) return;

    const toBottom = element.scrollHeight - element.scrollTop - element.clientHeight;
    const byPerson = performance.now() - gestureRef.current < GESTURE_MS;
    // While anchoring after loading older messages, the list corrects the scroll on its own when
    // measuring rows: that isn't the distance to keep, yours is.
    if (byPerson || performance.now() >= anchorUntilRef.current) {
      distanceToBottomRef.current = toBottom;
    }
    // Reaching the bottom always sticks; unsticking, only if the person did it. A scroll by the
    // code itself (or by the list when measuring rows) mustn't release you from the bottom.
    // After jumping to the past, the bottom of what's loaded isn't the present: it doesn't stick.
    if (toBottom < STICK_TO_BOTTOM_PX && !query.hasPreviousPage) stickToBottomRef.current = true;
    else if (byPerson) stickToBottomRef.current = false;
    if (performance.now() - scrollGestureRef.current < GESTURE_MS) releaseAtBottom();
    // Back at the bottom after coming back to the window above it: now it's seen.
    if (stickToBottomRef.current && waitingForBottomRef.current === channelId) {
      waitingForBottomRef.current = null;
      reachedBottomRef.current = true;
      setBottomReached((count) => count + 1);
    }

    // Only when it changes, not on every scroll frame.
    const nowFar = toBottom > element.clientHeight * 1.5;
    if (farFromBottom.channel !== channelId || farFromBottom.value !== nowFar) {
      setFarFromBottom({ channel: channelId, value: nowFar });
    }

    // Towards the present, requesting the newer ones when getting close to the bottom.
    if (toBottom < 400 && query.hasPreviousPage && !query.isFetchingPreviousPage) {
      void query.fetchPreviousPage();
    }

    // Infinite scroll backwards: getting close to the top requests the previous page.
    if (element.scrollTop < 200 && query.hasNextPage && !query.isFetchingNextPage) {
      void query.fetchNextPage();
    }
  };

  const onTyping = (value: string): void => {
    const now = Date.now();
    if (value !== '' && now - lastTypingRef.current > TYPING_REPEAT_MS) {
      lastTypingRef.current = now;
      typing.mutate();
    }
  };

  const uploadFiles = async (files: ArrayLike<File>): Promise<void> => {
    setUploadError(null);
    setUploading(true);

    try {
      for (const file of Array.from(files)) {
        const uploaded = await uploadAttachment(channelId, file);
        setAttachments((current) => [...current, uploaded]);
      }
    } catch (error) {
      setUploadError(attachmentError(error));
    } finally {
      setUploading(false);
    }
  };

  const sendContent = (content: string): void => {
    const data = {
      content,
      nonce: crypto.randomUUID(),
      attachments,
      ...(replyingTo === null ? {} : { replyToId: replyingTo.id }),
    };
    setAttachments([]);
    setReplyingTo(null);
    setSendError(null);
    // Writing is having read it: "New" goes (and what was marked unread, with your message).
    setEntryUnread(null);
    // When the message arrives, the others remove your "is typing": if you carry on, the
    // next key has to announce it again right away, not 5 s after the previous announcement.
    lastTypingRef.current = 0;
    // Slowmode counts from when it's sent, as in Discord (lib/slowmode.ts).
    const slowmode = permissions.slowmode ?? 0;
    startSlowmodeWait(channelId, slowmode);
    // If it doesn't go out, it says why and the text goes back to the field (the attachments
    // already uploaded, no: they're picked again). The optimistic one has already been
    // withdrawn (useSendMessage).
    const onFailure = {
      onError: (error: Error) => {
        if (slowmode > 0) onSendFailed(channelId, error);
        setSendError({ channelId, error });
        // A GIF is picked again: its link in the field tells nobody anything.
        if (gifFromMessage(content) === null) composerRef.current?.restore(content);
      },
    };
    if (query.hasPreviousPage) {
      // What you send goes to the present: it goes back there and sends.
      void backToPresent().then(() => {
        send.mutate(data, onFailure);
      });
      return;
    }
    stickToBottomRef.current = true;
    send.mutate(data, onFailure);
  };

  /** A poll: a message without text, by the same path (and the same instant painting). */
  const publishPoll = (poll: CreatePoll): void => {
    const data = { content: '', nonce: crypto.randomUUID(), poll };
    setSendError(null);
    const onFailure = {
      onError: (error: Error) => {
        setSendError({ channelId, error });
      },
    };
    if (query.hasPreviousPage) {
      void backToPresent().then(() => {
        send.mutate(data, onFailure);
      });
      return;
    }
    stickToBottomRef.current = true;
    send.mutate(data, onFailure);
  };

  /**
   * A sticker (docs/02, server stickers): a message without text, by the same path and
   * with the same instant painting, as a reply if there is one. What's written stays in the
   * composer, as when sending a GIF.
   */
  const sendSticker = (sticker: ServerSticker): void => {
    const data = {
      content: '',
      nonce: crypto.randomUUID(),
      sticker: {
        id: sticker.id,
        name: sticker.name,
        description: null,
        animated: sticker.animated,
      },
      ...(replyingTo === null ? {} : { replyToId: replyingTo.id }),
    };
    setReplyingTo(null);
    setSendError(null);
    const slowmode = permissions.slowmode ?? 0;
    startSlowmodeWait(channelId, slowmode);
    const onFailure = {
      onError: (error: Error) => {
        if (slowmode > 0) onSendFailed(channelId, error);
        setSendError({ channelId, error });
      },
    };
    if (query.hasPreviousPage) {
      void backToPresent().then(() => {
        send.mutate(data, onFailure);
      });
      return;
    }
    stickToBottomRef.current = true;
    send.mutate(data, onFailure);
  };

  const dismissSendError = useCallback(() => {
    setSendError(null);
  }, []);
  // From the channel where it was tried: switching conversations doesn't carry it over.
  const errorHere = sendError?.channelId === channelId ? sendError.error : null;
  const sendErrorNotice = useMemo(
    () =>
      errorHere === null ? null : (
        <SendErrorNotice onClose={dismissSendError}>
          {(errorHere instanceof ApiRequestError ? explainSendError?.(errorHere) : null) ??
            messageFailure(errorHere, t('composer.tooLongSent', { max: MESSAGE_MAX_LENGTH }))}
        </SendErrorNotice>
      ),
    [errorHere, explainSendError, dismissSendError, t],
  );

  /*
   * The composer is memoised and with stable props: the list repaints on every scroll frame,
   * and with it everything this component creates. Without this, the composer (with its
   * buttons, tooltips and panels) was rebuilt 60 times per second while dragging, and the
   * worst frame went from 24 to 36 ms.
   */
  const onSend = useStableCallback(sendContent);
  const onSendSticker = useStableCallback(sendSticker);
  const onTypingStable = useStableCallback(onTyping);
  const onPickFiles = useStableCallback((files: ArrayLike<File>) => {
    void uploadFiles(files);
  });
  const onCancelReply = useCallback(() => {
    setReplyingTo(null);
  }, []);
  const slowmode = permissions.slowmode ?? 0;
  const waitUntil = useChannelSlowmodeWait(channelId);
  // Timed out and with permission to write here: it's their own open ticket (docs/04,
  // timeouts). They're told above the composer why here yes and elsewhere no.
  const timedOutWriterUntil = permissions.canSend ? (permissions.timedOutUntil ?? null) : null;
  const typingLine = useMemo(
    () => (
      <>
        {timedOutWriterUntil === null ? null : (
          <TimedOutInOwnTicketNotice until={timedOutWriterUntil} />
        )}
        {slowmode > 0 ? (
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <TypingLine channelId={channelId} nameOf={nameOf} />
            </div>
            <SlowmodeIndicator channelId={channelId} seconds={slowmode} />
          </div>
        ) : (
          <TypingLine channelId={channelId} nameOf={nameOf} />
        )}
      </>
    ),
    [channelId, nameOf, slowmode, timedOutWriterUntil],
  );

  const now = Date.now();
  // The people search changes with each member who arrives; in the context, one that doesn't
  // change (otherwise, each new member would repaint all the messages).
  const searchCandidatesStable = useStableCallback(
    (search: string): Promise<MentionCandidate[]> =>
      searchCandidates?.(search) ?? Promise.resolve([]),
  );
  const hasCandidates = searchCandidates !== undefined;
  const contentContext = useMemo(
    () => ({
      ...mentions,
      viewProfile: onViewProfile,
      userMenu: onUserMenu ?? null,
      searchChannels,
      searchCandidates: hasCandidates ? searchCandidatesStable : undefined,
    }),
    [mentions, onViewProfile, onUserMenu, searchChannels, hasCandidates, searchCandidatesStable],
  );
  // `t` and `f` don't change between renders (only with the language): the value doesn't either.
  const texts = useMemo(() => ({ t, f }), [t, f]);
  // A bot's modal opened from this tab in this channel (0.0.27): its selects search here.
  const modalEnv = useMemo<ComponentsEnvironment>(
    () => ({
      guildId: commandsIn ?? '',
      user: contentContext.user,
      role: contentContext.role,
      searchCandidates: contentContext.searchCandidates,
      searchChannels: contentContext.searchChannels,
      renderMarkdown: renderEmbedMarkdown,
    }),
    [commandsIn, contentContext],
  );

  // The dialogs, closed almost always, memoised: this list repaints on every scroll frame, and
  // with them inside they were rebuilt too (Radix, the footer with its buttons and its texts)
  // without there being anything to show.
  const removeEmbedsMutate = removeEmbeds.mutate;
  const embedsDialog = useMemo(
    () => (
      <ConfirmDialog
        open={embedsToRemove !== null}
        onOpenChange={(open) => {
          if (!open) setEmbedsToRemove(null);
        }}
        title={t('embeds.remove.title')}
        action={t('embeds.remove.action')}
        onConfirm={() => {
          if (embedsToRemove !== null) removeEmbedsMutate(embedsToRemove);
          setEmbedsToRemove(null);
        }}
      >
        <p>{t('embeds.remove.text')}</p>
      </ConfirmDialog>
    ),
    [embedsToRemove, t, removeEmbedsMutate],
  );
  // Removing all of a message's reactions (`MANAGE_MESSAGES`, docs/04). When the API answers
  // they're already seen removed (`useRemoveReactions`); if it says no, you're told.
  const removeReactionsMutateAsync = removeReactions.mutateAsync;
  const totalToRemove = reactionsToRemove?.reactions.reduce((sum, r) => sum + r.count, 0) ?? 0;
  const reactionsDialog = useMemo(
    () => (
      <ConfirmDialog
        open={reactionsToRemove !== null}
        onOpenChange={(open) => {
          if (!open) setReactionsToRemove(null);
        }}
        title={t('message.reaction.remove.ofMessage.title')}
        action={t('message.reaction.remove.ofMessage.action')}
        onConfirm={() => {
          const message = reactionsToRemove;
          setReactionsToRemove(null);
          if (!message) return;
          removeReactionsMutateAsync({ messageId: message.id, emoji: null }).catch(
            (error: unknown) => {
              notifyFailure(error, t('message.reaction.remove.failedMany'));
            },
          );
        }}
      >
        <p>{t('message.reaction.remove.ofMessage.text', { count: totalToRemove })}</p>
      </ConfirmDialog>
    ),
    [reactionsToRemove, totalToRemove, t, removeReactionsMutateAsync],
  );

  return (
    <TextsContext.Provider value={texts}>
      <MentionsContext.Provider value={contentContext}>
        <MessageContexts
          closePoll={requestPollClose}
          showReactions={requestShowReactions}
          reactions={reactionsContext}
          markUnread={onMarkUnread}
          threads={threads ?? null}
          commands={commandPlace}
        >
          <div className="relative flex min-w-0 flex-1">
            <section
              className="relative flex min-w-0 flex-1 flex-col"
              onDragEnter={onDragEnter}
              onDragOver={onDragOver}
              onDragLeave={onDragLeave}
              onDrop={onDropFiles}
            >
              {dragging ? (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-3 z-30 flex animate-[fade-in_120ms_var(--ease-out)] flex-col items-center justify-center gap-3 rounded-card border-2 border-dashed border-accent bg-surface-base/90 backdrop-blur-sm"
                >
                  <span className="flex size-14 items-center justify-center rounded-[18px] bg-accent-soft text-accent-text">
                    <Upload className="size-7" />
                  </span>
                  <p className="text-lg font-semibold">
                    {permissions.canAttach
                      ? t('conversation.dropToAttach', { title })
                      : t('conversation.cannotAttach', { title })}
                  </p>
                  {permissions.canAttach ? (
                    <p className="text-sm text-muted">{t('conversation.addedToMessage')}</p>
                  ) : null}
                </div>
              ) : null}
              {header}

              <div
                ref={scrollRef}
                onScroll={onScroll}
                onWheel={(event) => {
                  onScrollGesture();
                  // At the bottom the wheel doesn't scroll, but it's going there.
                  if (event.deltaY > 0) releaseAtBottom();
                }}
                onTouchMove={onScrollGesture}
                onPointerDown={onGesture}
                onKeyDown={onScrollGesture}
                className="min-h-0 flex-1 overflow-y-auto"
                role="log"
                aria-live="polite"
                aria-label={t('conversation.messagesIn', { title })}
              >
                {/* It floats on top: if it took up space, it would push what's being read. */}
                {query.isFetchingNextPage ? (
                  <p className="pointer-events-none sticky top-0 z-10 -mb-12 flex h-12 items-center justify-center gap-2 text-sm text-muted">
                    <span className="size-3 animate-spin rounded-full border-2 border-line-strong border-t-transparent" />
                    {t('conversation.loadingEarlier')}
                  </p>
                ) : null}

                {/* `justify-end`: while the messages don't fill the height they rest at the
                bottom, which is where the eye expects them. */}
                <div ref={contentRef} className="flex min-h-full flex-col justify-end pb-3">
                  {/* Only when there's nothing left to load backwards. */}
                  {!query.hasNextPage && !query.isPending ? beginning : null}

                  {query.isPending ? (
                    <MessagesSkeleton />
                  ) : messages.length === 0 ? (
                    <p className="px-4 pb-2 text-base text-muted">
                      {permissions.canSend
                        ? t('conversation.empty')
                        : t('conversation.emptyReadOnly')}
                    </p>
                  ) : (
                    <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
                      {virtualizer.getVirtualItems().map((item) => {
                        const message = messages[item.index];
                        if (!message) return null;

                        // Under "New" the message carries its header again: what's new reads
                        // with who wrote it.
                        const unreadStart = item.index === dividerIndex;
                        const computed = layoutOf(messages, item.index);
                        const layout = unreadStart ? { ...computed, grouped: false } : computed;
                        const { newDay, grouped } = layout;
                        const isMine = message.author?.id === meId;
                        const isNew =
                          isPending(message) ||
                          (!isMine && now - timeOf(message).ms < JUST_ARRIVED_MS);
                        const mentioned =
                          !isMine &&
                          message.deletedAt === null &&
                          (message.mentionsEveryone ||
                            (meId !== null && message.mentionUserIds.includes(meId)) ||
                            message.mentionRoleIds.some((id) => mentions.myRoles.includes(id)));

                        return (
                          <div
                            key={item.key}
                            ref={virtualizer.measureElement}
                            data-index={item.index}
                            data-row-kind={`${rowKind(message, layout, compact)}${unreadStart ? '+new' : ''}`}
                            style={{
                              position: 'absolute',
                              top: 0,
                              left: 0,
                              width: '100%',
                              transform: `translateY(${String(item.start)}px)`,
                            }}
                          >
                            {newDay ? <DaySeparator iso={message.createdAt} /> : null}
                            {unreadStart ? <UnreadDivider /> : null}
                            {/* One row that throws while painting doesn't take the conversation
                                with it (docs/09, render errors). */}
                            <RenderBoundary resetKey={message} fallback={<RowFailed />}>
                              {isInteractionRow(message) ? (
                                <PendingInteractionRow
                                  nonce={rowNonce(message)}
                                  compact={compact}
                                />
                              ) : message.type === 'call_started' ? (
                                <CallRow
                                  message={message}
                                  isMine={isMine}
                                  time={f.time(message.createdAt)}
                                  onViewProfile={onViewProfile}
                                />
                              ) : message.type === 'ticket_event' ? (
                                <TicketRow
                                  message={message}
                                  time={f.time(message.createdAt)}
                                  mentioned={mentioned}
                                  resolvePerson={contentContext.user}
                                  onViewProfile={onViewProfile}
                                  actions={
                                    // A line is deleted like a pin notice; the welcome isn't, it's
                                    // the ticket's card (docs/02).
                                    message.deletedAt === null &&
                                    message.ticketEvent?.action !== 'opened' &&
                                    (isMine || permissions.canManage) ? (
                                      <IconButton
                                        label={t('ticket.deleteLine')}
                                        size="xs"
                                        className="revealable ml-auto shrink-0"
                                        onClick={() => {
                                          onDelete(message.id);
                                        }}
                                      >
                                        <Trash2 aria-hidden="true" />
                                      </IconButton>
                                    ) : null
                                  }
                                />
                              ) : message.type === 'automod_alert' ? (
                                <AutomodAlertRow
                                  message={message}
                                  nickname={
                                    message.author
                                      ? (mentions.nickname?.(message.author.id) ?? null)
                                      : null
                                  }
                                  time={f.time(message.createdAt)}
                                  onViewProfile={onViewProfile}
                                  actions={
                                    // Whoever manages messages deletes it; its "author", no (docs/09).
                                    message.deletedAt === null && permissions.canManage ? (
                                      <IconButton
                                        label={t('automod.delete')}
                                        size="xs"
                                        className="revealable ml-auto shrink-0"
                                        onClick={() => {
                                          onDelete(message.id);
                                        }}
                                      >
                                        <Trash2 aria-hidden="true" />
                                      </IconButton>
                                    ) : null
                                  }
                                />
                              ) : message.type === 'member_join' ? (
                                <WelcomeRow
                                  message={message}
                                  nickname={
                                    message.author
                                      ? (mentions.nickname?.(message.author.id) ?? null)
                                      : null
                                  }
                                  time={f.time(message.createdAt)}
                                  onViewProfile={onViewProfile}
                                  actions={
                                    // Whoever joined or whoever manages messages deletes it.
                                    message.deletedAt === null &&
                                    (isMine || permissions.canManage) ? (
                                      <IconButton
                                        label={t('welcome.delete')}
                                        size="xs"
                                        className="revealable ml-auto shrink-0"
                                        onClick={() => {
                                          onDelete(message.id);
                                        }}
                                      >
                                        <Trash2 aria-hidden="true" />
                                      </IconButton>
                                    ) : null
                                  }
                                />
                              ) : message.type === 'thread_created' ? (
                                <ThreadNoticeRow
                                  message={message}
                                  nickname={
                                    message.author
                                      ? (mentions.nickname?.(message.author.id) ?? null)
                                      : null
                                  }
                                  isMine={isMine}
                                  time={f.time(message.createdAt)}
                                  onViewProfile={onViewProfile}
                                  onOpen={threads?.onOpen ?? null}
                                  actions={
                                    // Deleted like a pin notice: yours, or with permission.
                                    message.deletedAt === null &&
                                    (isMine || permissions.canManage) ? (
                                      <IconButton
                                        label={t('threads.notice.delete')}
                                        size="xs"
                                        className="revealable ml-auto shrink-0"
                                        onClick={() => {
                                          onDelete(message.id);
                                        }}
                                      >
                                        <Trash2 aria-hidden="true" />
                                      </IconButton>
                                    ) : null
                                  }
                                />
                              ) : message.type === 'poll_result' ? (
                                <PollResultRow
                                  message={message}
                                  time={f.time(message.createdAt)}
                                  pollDeleted={
                                    message.replyToId !== null &&
                                    quoted?.get(message.replyToId)?.deletedAt != null
                                  }
                                  onJumpToMessage={onJumpToMessage}
                                  actions={
                                    // Deleted like a pin notice: its creator's, or with permission.
                                    message.deletedAt === null &&
                                    (isMine || permissions.canManage) ? (
                                      <IconButton
                                        label={t('pollResult.delete')}
                                        size="xs"
                                        className="revealable ml-auto shrink-0"
                                        onClick={() => {
                                          onDelete(message.id);
                                        }}
                                      >
                                        <Trash2 aria-hidden="true" />
                                      </IconButton>
                                    ) : null
                                  }
                                />
                              ) : message.type === 'pin' ? (
                                <PinNoticeRow
                                  message={message}
                                  nickname={
                                    message.author
                                      ? (mentions.nickname?.(message.author.id) ?? null)
                                      : null
                                  }
                                  isMine={isMine}
                                  time={f.time(message.createdAt)}
                                  scope={scope}
                                  onViewProfile={onViewProfile}
                                  onJumpToMessage={onJumpToMessage}
                                  onShowPinned={onViewPinned ?? null}
                                  actions={
                                    // The notice is deleted like a message: your own, or with
                                    // permission.
                                    message.deletedAt === null &&
                                    (isMine || permissions.canManage) ? (
                                      <IconButton
                                        label={tSearch('pinned.notice.delete')}
                                        size="xs"
                                        className="revealable ml-auto shrink-0"
                                        onClick={() => {
                                          onDelete(message.id);
                                        }}
                                      >
                                        <Trash2 aria-hidden="true" />
                                      </IconButton>
                                    ) : null
                                  }
                                />
                              ) : (
                                <MessageRow
                                  message={message}
                                  grouped={grouped}
                                  compact={compact}
                                  isMine={isMine}
                                  isNew={isNew}
                                  mentioned={mentioned}
                                  authorColor={message.author ? colorOf(message.author.id) : null}
                                  canReact={permissions.canReact}
                                  canManage={permissions.canManage}
                                  canPin={permissions.canPin}
                                  onPin={onPin}
                                  onCopy={onCopy}
                                  onContextMenu={onContextMenu}
                                  active={activeMessage === message.id}
                                  onActivate={onActivate}
                                  onToggleReaction={onToggleReaction}
                                  onDelete={onDelete}
                                  onReply={onReply}
                                  onEdit={onEdit}
                                  onRemoveEmbeds={onRemoveEmbeds}
                                  onRemoveReactions={onRemoveReactions}
                                  onViewProfile={onViewProfile}
                                  editing={editing === message.id}
                                  onSaveEdit={onSaveEdit}
                                  onCancelEdit={onCancelEdit}
                                  replyTo={quoteOf(message.replyToId)}
                                  onJumpToMessage={onJumpToMessage}
                                  highlighted={highlighted === message.id}
                                />
                              )}
                            </RenderBoundary>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* After jumping to an old message (what's below isn't the latest), or after
                  scrolling up a lot by hand. */}
                {query.hasPreviousPage ||
                (farFromBottom.channel === channelId && farFromBottom.value) ? (
                  <div className="pointer-events-none sticky bottom-3 z-10 flex justify-center">
                    <Button
                      variant="secondary"
                      size="sm"
                      className="pointer-events-auto rounded-full shadow-overlay"
                      onClick={() => {
                        if (query.hasPreviousPage) {
                          void backToPresent();
                          return;
                        }
                        // The latest is already loaded: it scrolls down there, smoothly unless
                        // less motion is requested.
                        stickToBottomRef.current = true;
                        const smooth = !window.matchMedia('(prefers-reduced-motion: reduce)')
                          .matches;
                        scrollRef.current?.scrollTo({
                          top: scrollRef.current.scrollHeight,
                          behavior: smooth ? 'smooth' : 'auto',
                        });
                      }}
                    >
                      {query.isFetchingPreviousPage ? (
                        <span className="size-3 animate-spin rounded-full border-2 border-line-strong border-t-transparent" />
                      ) : (
                        <ArrowDown aria-hidden="true" />
                      )}
                      {t('conversation.jumpToPresent')}
                    </Button>
                  </div>
                ) : null}
              </div>

              {permissions.canSend ? (
                <Composer
                  ref={composerRef}
                  placeholder={placeholder}
                  canAttach={permissions.canAttach}
                  attachments={attachments}
                  uploading={uploading}
                  attachmentError={uploadError}
                  replyingTo={
                    replyingTo === null
                      ? null
                      : replyingTo.webhook
                        ? replyingTo.webhook.name
                        : replyAuthor
                          ? (mentions.nickname?.(replyAuthor.id) ?? replyAuthor.displayName)
                          : t('conversation.someone')
                  }
                  onCancelReply={onCancelReply}
                  onRemoveAttachment={onRemoveAttachment}
                  onPickFiles={onPickFiles}
                  onTyping={onTypingStable}
                  onSend={onSend}
                  onCreatePoll={onCreatePoll}
                  onCreateThread={threads?.canCreate ? threads.onCreateStandalone : undefined}
                  onSendSticker={onSendSticker}
                  searchCandidates={searchCandidates}
                  searchChannels={searchChannels}
                  above={typingLine}
                  notice={sendErrorNotice}
                  waitUntil={slowmode > 0 ? waitUntil : 0}
                  commands={commandPlace}
                />
              ) : permissions.featureLimit ? (
                // A limit on DMs: what you can't do, until when, and its decision (docs/18).
                <div className="shrink-0 px-4 pb-4">
                  <TypingLine channelId={channelId} nameOf={nameOf} />
                  <FeatureLimitNotice
                    limit={permissions.featureLimit}
                    text={tDecisions('limits.direct_messages.composer', {
                      date: limitDate(permissions.featureLimit.until),
                    })}
                  />
                </div>
              ) : permissions.timedOutUntil ? (
                // Timed out: what they can't do and how long they have left (docs/04, timeouts).
                <div className="shrink-0 px-4 pb-4">
                  <TypingLine channelId={channelId} nameOf={nameOf} />
                  <TimeoutNotice until={permissions.timedOutUntil} />
                </div>
              ) : permissions.verification ? (
                // The server's verification level: what it asks for and when they'll be able to (docs/04).
                <div className="shrink-0 px-4 pb-4">
                  <TypingLine channelId={channelId} nameOf={nameOf} />
                  <VerificationNotice pending={permissions.verification} />
                </div>
              ) : (
                // Without permission to write, a greyed-out field that looks broken isn't shown:
                // it says why you can't.
                <div className="shrink-0 px-4 pb-4">
                  <TypingLine channelId={channelId} nameOf={nameOf} />
                  <p className="flex h-12 items-center gap-2 rounded-card bg-surface-raised px-4 text-base text-muted shadow-raised">
                    <Lock aria-hidden="true" className="size-4" />
                    {t('conversation.noSendPermission')}
                  </p>
                </div>
              )}
            </section>

            {panel}

            {contextMenu ? (
              <MenuAtPoint
                x={contextMenu.x}
                y={contextMenu.y}
                label={t('message.optionsFor', {
                  name: senderName(contextMenu.message, t('conversation.someone'), (id) =>
                    mentions.nickname?.(id),
                  ),
                })}
                onClose={() => {
                  setContextMenu(null);
                }}
              >
                <MessageMenuItems
                  message={contextMenu.message}
                  isMine={contextMenu.message.author?.id === meId}
                  canManage={permissions.canManage}
                  canPin={permissions.canPin}
                  withReply
                  selectedReaction={contextMenu.emoji}
                  onQuickReact={
                    permissions.canReact
                      ? (emoji, mine) => {
                          onToggleReaction(contextMenu.message.id, emoji, mine);
                        }
                      : undefined
                  }
                  onDelete={onDelete}
                  onReply={onReply}
                  onEdit={onEdit}
                  onPin={onPin}
                  onCopy={onCopy}
                  onRemoveEmbeds={onRemoveEmbeds}
                  onRemoveReactions={onRemoveReactions}
                />
              </MenuAtPoint>
            ) : null}
            {pinConfirmation.dialog}
          </div>

          {embedsDialog}
          {reactionsDialog}
          <BotModalHost channelId={channelId} env={modalEnv} />
          {reactionsMessage ? (
            <ViewReactions
              key={reactionsMessage.id}
              message={reactionsMessage}
              initialEmoji={reactionsView?.emoji ?? null}
              canRemove={permissions.canManage}
              onClose={() => {
                setReactionsView(null);
              }}
            />
          ) : null}
          <CreatePollDialog
            open={creatingPoll}
            onOpenChange={setCreatingPoll}
            onPublish={publishPoll}
          />
          <ConfirmDialog
            open={pollToClose !== null}
            onOpenChange={(open) => {
              if (!open) setPollToClose(null);
            }}
            title={t('poll.end.title')}
            action={t('poll.end.action')}
            dangerous={false}
            onConfirm={() => {
              const message = pollToClose;
              setPollToClose(null);
              if (!message) return;
              closePoll.mutate(message.id, {
                onError: () => {
                  showToast(t('poll.endFailed'), { kind: 'error' });
                },
              });
            }}
          >
            <p className="text-base text-secondary">{t('poll.end.text')}</p>
          </ConfirmDialog>
        </MessageContexts>
      </MentionsContext.Provider>
    </TextsContext.Provider>
  );
}
