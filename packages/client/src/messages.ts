/**
 * Messages on the client.
 *
 * Here is what makes the app "feel" fast: the message is painted instantly with a temporary
 * id and reconciled when it comes back from the server with the same `nonce`.
 * The user waits for nobody.
 */
import type { CallDeletePayload } from '@klang/protocol';
import {
  MESSAGE_PAGE_SIZE,
  MessageFlag,
  parseReactionEmoji,
  unreadPointerFor,
  type MarkUnreadResult,
  type CreatePoll,
  type Poll,
  type Message,
  type MessageSticker,
  type ThreadDeletePayload,
} from '@klang/shared';
import {
  infiniteQueryOptions,
  useInfiniteQuery,
  useMutation,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';

import { api } from './api.js';
import { useGatewayStore } from './gateway-store.js';
import { applyReactor, markNewReaction, sameReaction, clearReactors } from './reactions.js';
import { threadFromMessage } from './threads.js';

/**
 * An attachment already uploaded and waiting for the message to be sent: only its id travels,
 * and the optimistic message is painted with the rest (how it's uploaded is each app's).
 */
export interface PendingAttachment {
  readonly id: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly url: string;
  readonly width: number | null;
  readonly height: number | null;
}

/** Pages from newest to oldest, as the API returns them. */
export interface MessagePages {
  readonly pages: Message[][];
  readonly pageParams: unknown[];
}

export function messagesKey(channelId: string): readonly unknown[] {
  return ['channels', channelId, 'messages'];
}

/** A message not yet confirmed. The temporary id comes from the nonce, so it's unique. */
export function isPending(message: Message): boolean {
  return message.id.startsWith('pending:');
}

/**
 * Where a page comes from. `null` is the present (the latest page); `before` goes
 * backwards; `around` is the jump to a message; `after` comes back towards the present
 * from there.
 */
export type Cursor = { before: string } | { after: string } | { around: string } | null;

/** How many messages after the center an `around` page brings (the API splits it like this). */
const AFTER_JUMP = Math.floor(MESSAGE_PAGE_SIZE / 2);

function greater(a: string, b: string): boolean {
  return BigInt(a) > BigInt(b);
}

/** The cursor towards the present from the first page, or undefined if it's been reached. */
function towardsPresent(first: readonly Message[], cursor: Cursor): Cursor | undefined {
  if (cursor === null) return undefined;
  const newest = first.find((message) => !isPending(message))?.id;
  if ('after' in cursor) {
    return first.length < MESSAGE_PAGE_SIZE || newest === undefined ? undefined : { after: newest };
  }
  if ('around' in cursor) {
    const center = cursor.around;
    const after = first.filter((message) => greater(message.id, center)).length;
    return after < AFTER_JUMP || newest === undefined ? undefined : { after: newest };
  }
  return undefined;
}

/** The cursor backwards from the last page, or undefined if there's nothing earlier. */
function backwards(last: readonly Message[], cursor: Cursor): Cursor | undefined {
  const oldest = last.at(-1)?.id;
  if (oldest === undefined) return undefined;
  if (cursor !== null && 'around' in cursor) {
    const center = cursor.around;
    const before = last.filter((message) => !greater(message.id, center)).length;
    return before < MESSAGE_PAGE_SIZE - AFTER_JUMP ? undefined : { before: oldest };
  }
  return last.length < MESSAGE_PAGE_SIZE ? undefined : { before: oldest };
}

/**
 * Whether what's loaded reaches the present. If not (we've jumped to an old message), what
 * arrives through the gateway isn't stuck on top: it would leave a gap in the middle. It'll
 * be seen when coming back to the present.
 */
function atPresent(cache: MessagePages): boolean {
  const [first = []] = cache.pages;
  const cursor = (cache.pageParams[0] ?? null) as Cursor;
  return towardsPresent(first, cursor) === undefined;
}

/** Reads a page of the channel with its cursor. */
export async function fetchMessagesPage(channelId: string, cursor: Cursor): Promise<Message[]> {
  const params = new URLSearchParams({ limit: String(MESSAGE_PAGE_SIZE) });
  if (cursor !== null) {
    for (const [key, value] of Object.entries(cursor)) params.set(key, value);
  }
  const page = await api.get<Message[]>(
    `/api/v1/channels/${channelId}/messages?${params.toString()}`,
  );
  rememberThreadsOf(page);
  return page;
}

/**
 * The threads of a page's messages (docs/02, threads: each message with one carries its
 * summary): the store knows them from then on, and their “N replies” move with their messages.
 * Nothing if the page has none, which is almost always.
 */
export function rememberThreadsOf(messages: readonly Message[]): void {
  const threads = messages.flatMap((message) => {
    const thread = threadFromMessage(message);
    return thread ? [thread] : [];
  });
  if (threads.length > 0) useGatewayStore.getState().rememberThreads(threads);
}

/** Whether a page cache has that message, and where. */
function patchMessageEverywhere(
  queryClient: QueryClient,
  messageId: string,
  patch: (message: Message) => Message,
  channelId?: string,
): void {
  const channels =
    channelId === undefined
      ? queryClient
          .getQueryCache()
          .findAll({ queryKey: ['channels'] })
          .filter(({ queryKey }) => queryKey.length === 3 && queryKey[2] === 'messages')
          .map(({ queryKey }) => String(queryKey[1]))
      : [channelId];
  for (const id of channels) {
    const cache = queryClient.getQueryData<MessagePages>(messagesKey(id));
    if (!cache?.pages.some((page) => page.some((message) => message.id === messageId))) continue;
    updateMessagePages(queryClient, id, (current) =>
      current
        ? {
            ...current,
            pages: current.pages.map((page) =>
              page.map((message) => (message.id === messageId ? patch(message) : message)),
            ),
          }
        : current,
    );
  }
}

/**
 * A thread is deleted (docs/03, `THREAD_DELETE`): the message it was born from (same id) loses
 * its mark and its “N replies”.
 */
export function detachThread(queryClient: QueryClient, deleted: ThreadDeletePayload): void {
  patchMessageEverywhere(
    queryClient,
    deleted.id,
    ({ thread: _thread, ...message }) => ({
      ...message,
      flags: message.flags & ~MessageFlag.HAS_THREAD,
    }),
    deleted.parentId,
  );
}

/**
 * A message in a thread the store doesn't know (only its message's summary may be loaded, in
 * some channel): its “N replies” goes up there. Looked for by id among the loaded histories.
 */
export function bumpUnknownThread(queryClient: QueryClient, message: Message): void {
  patchMessageEverywhere(queryClient, message.channelId, (starter) =>
    starter.thread
      ? {
          ...starter,
          thread: {
            ...starter.thread,
            messageCount: starter.thread.messageCount + 1,
            lastMessageId: message.id,
          },
        }
      : starter,
  );
}

/**
 * Jumps to a message: replaces what's loaded with the page around it. From there it pages
 * in both directions.
 */
export async function loadAround(
  queryClient: QueryClient,
  channelId: string,
  messageId: string,
): Promise<void> {
  const cursor: Cursor = { around: messageId };
  const page = await fetchMessagesPage(channelId, cursor);
  queryClient.setQueryData<MessagePages>(messagesKey(channelId), {
    pages: [page],
    pageParams: [cursor],
  });
}

/** Whether what's loaded for a channel is a jump to the past that doesn't reach the present. */
export function isAwayFromPresent(queryClient: QueryClient, channelId: string): boolean {
  const cache = queryClient.getQueryData<MessagePages>(messagesKey(channelId));
  return cache !== undefined && !atPresent(cache);
}

/**
 * A channel's messages, in pages. The options are separate from the hook because the startup
 * also uses them (the web's lib/first-screen.ts) to request the first page without waiting for the
 * conversation to mount.
 */
export function messagesQueryOptions(channelId: string) {
  return infiniteQueryOptions({
    queryKey: messagesKey(channelId),
    initialPageParam: null as Cursor,
    queryFn: ({ pageParam }) => fetchMessagesPage(channelId, pageParam),
    // Backwards in time: the cursor is the oldest one of the page.
    getNextPageParam: (lastPage, _all, cursor) => backwards(lastPage, cursor),
    // Towards the present, only after jumping to an old message.
    getPreviousPageParam: (firstPage, _all, cursor) => towardsPresent(firstPage, cursor),
    // What changes arrives through the gateway; there's never a need to ask again. Except after
    // a gap: a new `READY` marks the histories nobody is looking at as stale (gateway.ts), and
    // what arrived meanwhile only comes by asking. Those are asked for again when opened, showing
    // what's cached meanwhile; the rest never are (0.0.23).
    staleTime: Infinity,
    refetchOnMount: (query) => query.state.isInvalidated,
  });
}

/**
 * Changes a loaded history **without forgetting it was stale**: `setQueryData` clears the
 * `invalidateQueries` mark, so a history marked stale after a gap that then got a message, an
 * edit or a reaction through the gateway would no longer be asked for again when opened, and
 * would miss what arrived during the gap. It's marked again, without asking for it now. The
 * same as `changeKeepingStale` in the web's lib/saved-messages.ts.
 */
export function updateMessagePages(
  queryClient: QueryClient,
  channelId: string,
  update: (cache: MessagePages | undefined) => MessagePages | undefined,
): void {
  const key = messagesKey(channelId);
  const stale = queryClient.getQueryState(key)?.isInvalidated ?? false;
  queryClient.setQueryData<MessagePages>(key, update);
  if (stale) {
    void queryClient.invalidateQueries({ queryKey: key, exact: true, refetchType: 'none' });
  }
}

/**
 * The first `READY` of a load. The startup asks for the open channel's history in parallel
 * with the connection (the web's lib/first-screen.ts), so that page is a picture from before the
 * subscription: what was sent in between doesn't come through the gateway, and what came
 * before the page did had no cache to land in. Each loaded channel at the present whose
 * newest message is older than the last one the store knows (`lastMessageOf`, from the
 * `READY` on) is asked for again; the rest aren't, which is the point of asking in parallel.
 * A page still on its way is waited for (the same request, not a second one).
 */
export async function catchUpWithReady(
  queryClient: QueryClient,
  lastMessageOf: (channelId: string) => string | undefined,
): Promise<void> {
  const queries = queryClient
    .getQueryCache()
    .findAll({ queryKey: ['channels'] })
    .filter(({ queryKey }) => queryKey.length === 3 && queryKey[2] === 'messages');

  await Promise.all(
    queries.map(async (query) => {
      const channelId = String(query.queryKey[1]);
      const key = messagesKey(channelId);
      if (query.state.data === undefined) {
        if (query.state.fetchStatus !== 'fetching') return;
        // The page that failed shows its own error; there's nothing to compare.
        await query.promise?.catch(() => undefined);
      }
      const cache = queryClient.getQueryData<MessagePages>(key);
      const last = lastMessageOf(channelId);
      if (!cache || last === undefined || !atPresent(cache)) return;
      const newest = cache.pages[0]?.find((message) => !isPending(message))?.id;
      if (newest !== undefined && !greater(last, newest)) return;
      // `refetch` and not `invalidate`: a page with nobody looking yet (the startup's) would
      // stay as it is when mounted, because these don't ask again on mount.
      await queryClient.refetchQueries({ queryKey: key, exact: true }).catch(() => undefined);
    }),
  );
}

export function useChannelMessages(channelId: string | null) {
  return useInfiniteQuery({
    ...messagesQueryOptions(channelId ?? ''),
    enabled: channelId !== null,
  });
}

function prepend(cache: MessagePages | undefined, message: Message): MessagePages | undefined {
  if (!cache) return cache;

  const [first = [], ...rest] = cache.pages;
  // It's only stuck on top while at the present; from that moment the first page is the
  // present's, even if it came from returning from a jump (and it fills up).
  return {
    pages: [[message, ...first], ...rest],
    pageParams: [null, ...cache.pageParams.slice(1)],
  };
}

/**
 * Inserts a message that arrives through the gateway.
 *
 * If it brings a `nonce` that matches a pending one, it **replaces** the optimistic one in
 * its place instead of being added: that's what keeps the author from seeing it twice.
 */
export function receiveMessage(queryClient: QueryClient, message: Message): void {
  updateMessagePages(queryClient, message.channelId, (cache) => {
    if (!cache || !atPresent(cache)) return cache;

    if (message.nonce != null) {
      const temporaryId = `pending:${message.nonce}`;
      const hasOptimistic = cache.pages.some((page) =>
        page.some((existing) => existing.id === temporaryId),
      );

      if (hasOptimistic) {
        return {
          ...cache,
          pages: cache.pages.map((page) =>
            page.map((existing) => (existing.id === temporaryId ? message : existing)),
          ),
        };
      }
    }

    // A message that's already there (for example, the one the POST returned) isn't duplicated.
    const known = cache.pages.some((page) => page.some((existing) => existing.id === message.id));
    return known ? cache : prepend(cache, message);
  });
}

/** A call has ended: its message now tells when it ended and who joined. */
export function closeCallMessage(queryClient: QueryClient, end: CallDeletePayload): void {
  updateMessagePages(queryClient, end.channelId, (cache) =>
    cache === undefined
      ? cache
      : {
          ...cache,
          pages: cache.pages.map((page) =>
            page.map((message) =>
              message.id === end.messageId ? { ...message, call: end.call } : message,
            ),
          ),
        },
  );
}

/**
 * A message that has changed (edited, or with its previews just computed).
 *
 * The reactions stay as they were: the event carries the message as seen by its author (if
 * it's yours, `me` would be theirs), and the reactions are already kept up to date with their
 * own events.
 */
export function updateMessage(queryClient: QueryClient, message: Message): void {
  updateMessagePages(queryClient, message.channelId, (cache) =>
    cache
      ? {
          ...cache,
          pages: cache.pages.map((page) =>
            page.map((existing) =>
              existing.id === message.id
                ? // The poll, the same: the event carries it with the author's `me`, and yours
                  // is kept with its own events (the web's lib/polls.ts).
                  { ...message, reactions: existing.reactions, poll: existing.poll ?? message.poll }
                : existing,
            ),
          ),
        }
      : cache,
  );
}

/** Removes a message from the cache. Only for the optimistic one that never came to exist. */
export function removeMessage(queryClient: QueryClient, channelId: string, id: string): void {
  updateMessagePages(queryClient, channelId, (cache) =>
    cache
      ? {
          ...cache,
          pages: cache.pages.map((page) => page.filter((existing) => existing.id !== id)),
        }
      : cache,
  );
}

/** Replaces the message with its tombstone, in its place and without moving anything around it. */
/** Takes a message out of the list: a tombstone that has been removed is no longer shown. */
export function dropMessage(queryClient: QueryClient, channelId: string, id: string): void {
  updateMessagePages(queryClient, channelId, (cache) =>
    cache
      ? {
          ...cache,
          pages: cache.pages.map((page) => page.filter((existing) => existing.id !== id)),
        }
      : cache,
  );
}

export function markDeleted(queryClient: QueryClient, channelId: string, id: string): void {
  updateMessagePages(queryClient, channelId, (cache) =>
    cache
      ? {
          ...cache,
          pages: cache.pages.map((page) =>
            page.map((existing) =>
              existing.id === id
                ? {
                    ...existing,
                    content: '',
                    attachments: [],
                    reactions: [],
                    embeds: [],
                    pinnedAt: null,
                    poll: null,
                    deletedAt: new Date().toISOString(),
                  }
                : existing,
            ),
          ),
        }
      : cache,
  );
}

interface ReactionChange {
  readonly channelId: string;
  readonly messageId: string;
  readonly emoji: string;
  readonly added: boolean;
  /** Whether the reaction is the viewer's: decides whether the chip shows highlighted. */
  readonly mine: boolean;
}

/**
 * Applies a reaction without requesting the message again: someone else's arriving through
 * the gateway, or yours when you click (before the API answers).
 *
 * The event only brings who, which emoji and whether it adds or subtracts, so the count is
 * adjusted here. Requesting the whole message for every heart would be one request per
 * reaction and per connected person.
 */
export function applyReaction(queryClient: QueryClient, change: ReactionChange): void {
  updateMessagePages(queryClient, change.channelId, (cache) =>
    cache
      ? {
          ...cache,
          pages: cache.pages.map((page) =>
            page.map((message) => {
              if (message.id !== change.messageId) return message;
              // A chip that truly appears enters with its jump; the one that mounts when
              // scrolling the channel, doesn't (reactions.ts).
              if (
                change.added &&
                !message.reactions.some((r) => sameReaction(r.emoji, change.emoji))
              ) {
                markNewReaction(message.id, change.emoji);
              }
              return { ...message, reactions: adjust(message.reactions, change) };
            }),
          ),
        }
      : cache,
  );
}

/**
 * Removes from a message all the reactions of an emoji (`emoji`) or all of them (`null`), as
 * `MESSAGE_REACTION_REMOVE_EMOJI` and `MESSAGE_REACTION_REMOVE_ALL` say: the whole chip, with
 * its number and its "yours". There's no count to adjust, so it's idempotent: the event's
 * echo to whoever removed them, who already applied it when the API answered, changes nothing.
 */
export function removeMessageReactions(
  queryClient: QueryClient,
  removed: {
    readonly channelId: string;
    readonly messageId: string;
    readonly emoji: string | null;
  },
): void {
  const { emoji } = removed;
  updateMessagePages(queryClient, removed.channelId, (cache) =>
    cache
      ? {
          ...cache,
          pages: cache.pages.map((page) =>
            page.map((message) => {
              if (message.id !== removed.messageId) return message;
              const left =
                emoji === null
                  ? []
                  : message.reactions.filter((r) => !sameReaction(r.emoji, emoji));
              return left.length === message.reactions.length
                ? message
                : { ...message, reactions: left };
            }),
          ),
        }
      : cache,
  );
}

function adjust(reactions: Message['reactions'], change: ReactionChange): Message['reactions'] {
  const current = reactions.find((reaction) => sameReaction(reaction.emoji, change.emoji));

  // My reaction is one per emoji: adding it if it's already there, or removing it if it isn't,
  // changes nothing even if the event arrives repeated.
  if (change.mine && change.added === Boolean(current?.me)) return reactions;

  if (change.added) {
    if (!current) return [...reactions, { emoji: change.emoji, count: 1, me: change.mine }];

    return reactions.map((reaction) =>
      reaction === current
        ? { ...reaction, count: reaction.count + 1, me: reaction.me || change.mine }
        : reaction,
    );
  }

  if (!current) return reactions;

  // The last reaction of an emoji takes the whole chip: leaving it at zero would show a gap
  // that means nothing.
  if (current.count <= 1) return reactions.filter((reaction) => reaction !== current);

  return reactions.map((reaction) =>
    reaction === current
      ? { ...reaction, count: reaction.count - 1, me: change.mine ? false : reaction.me }
      : reaction,
  );
}

/**
 * Your reactions still waiting for the API, by message and emoji. While there's any, the echo
 * of yours arriving through the gateway isn't applied: the chip is already as it will end up,
 * and with add and remove in a row the first one's echo lit it up for a moment before the
 * second one's arrived.
 */
const reactionsInFlight = new Map<string, number>();

function inFlightKey(messageId: string, emoji: string): string {
  const parsed = emoji.includes(':') ? parseReactionEmoji(emoji) : null;
  return `${messageId} ${parsed?.kind === 'custom' ? parsed.id : emoji}`;
}

export function isReactionInFlight(messageId: string, emoji: string): boolean {
  return (reactionsInFlight.get(inFlightKey(messageId, emoji)) ?? 0) > 0;
}

function countInFlight(messageId: string, emoji: string, delta: 1 | -1): void {
  const key = inFlightKey(messageId, emoji);
  const left = (reactionsInFlight.get(key) ?? 0) + delta;
  if (left > 0) reactionsInFlight.set(key, left);
  else reactionsInFlight.delete(key);
}

export interface ReactionToggle {
  readonly messageId: string;
  readonly emoji: string;
  /** Whether you remove yours (the chip already had it) instead of adding it. */
  readonly remove: boolean;
}

function requestReaction(channelId: string, { messageId, emoji, remove }: ReactionToggle) {
  const route = `/api/v1/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`;
  return remove ? api.delete(route) : api.put(route);
}

/**
 * What `useToggleReaction` does, separately so it can be tested without React.
 *
 * - **Instantly**: the chip changes in the same click (`applyReaction` as yours, which is
 *   idempotent: the event that arrives later doesn't count it again).
 * - **In a queue** (`scope`): a channel's ones go to the API one by one and in order, so add
 *   and remove in a row arrive as they were clicked and what you click last is what stays.
 * - **If it fails**, that change is undone (and `alFallar` says so). Undoing is applying the
 *   opposite as yours: if the next click had already left it like that, nothing changes, and
 *   the state stays the one the server will have when the queue ends.
 */
export function toggleReactionOptions(
  queryClient: QueryClient,
  channelId: string,
  options: {
    readonly onFailure?: ((error: Error) => void) | undefined;
    readonly request?: (reaction: ReactionToggle) => Promise<unknown>;
  } = {},
) {
  const request =
    options.request ?? ((reaction: ReactionToggle) => requestReaction(channelId, reaction));
  return {
    scope: { id: `reactions:${channelId}` },
    mutationFn: request,
    onMutate: ({ messageId, emoji, remove }: ReactionToggle) => {
      countInFlight(messageId, emoji, 1);
      applyReaction(queryClient, { channelId, messageId, emoji, added: !remove, mine: true });
    },
    onError: (error: Error, { messageId, emoji, remove }: ReactionToggle) => {
      applyReaction(queryClient, { channelId, messageId, emoji, added: remove, mine: true });
      options.onFailure?.(error);
    },
    onSettled: (_data: unknown, _error: Error | null, { messageId, emoji }: ReactionToggle) => {
      countInFlight(messageId, emoji, -1);
    },
  };
}

/** A just-created poll, before the API confirms it: without votes. */
function provisionalPoll(poll: CreatePoll): Poll {
  return {
    question: poll.question.trim(),
    answers: poll.answers.map((answer, index) => ({
      id: index + 1,
      text: answer.text.trim(),
      emoji: answer.emoji ?? null,
    })),
    allowMultiselect: poll.allowMultiselect,
    expiresAt: new Date(Date.now() + poll.duration * 3_600_000).toISOString(),
    endedAt: null,
    results: [],
    voters: 0,
    me: [],
    version: 0,
  };
}

export function useSendMessage(channelId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      content,
      nonce,
      attachments,
      replyToId,
      poll,
      sticker,
    }: {
      content: string;
      nonce: string;
      /** Already uploaded: only their ids travel here. */
      attachments?: readonly PendingAttachment[];
      replyToId?: string;
      /** A poll: the message goes without text or attachments (docs/02, polls). */
      poll?: CreatePoll;
      /**
       * A sticker from your servers (docs/02, server stickers): its id travels, and the
       * optimistic one is painted with it right away.
       */
      sticker?: MessageSticker;
    }) =>
      api.post<Message>(`/api/v1/channels/${channelId}/messages`, {
        content,
        nonce,
        ...(attachments && attachments.length > 0
          ? { attachmentIds: attachments.map((attachment) => attachment.id) }
          : {}),
        ...(replyToId === undefined ? {} : { replyToId }),
        ...(poll === undefined ? {} : { poll }),
        ...(sticker === undefined ? {} : { stickerId: sticker.id }),
      }),

    /**
     * Optimistic paint. It happens in the same tick as the send: the goal is for the message
     * to be on screen in less than 16 ms, that is, in the first frame.
     */
    onMutate: ({ content, nonce, attachments, replyToId, poll, sticker }) => {
      const author = queryClient.getQueryData<Message['author']>(['users', '@me']) ?? null;

      const optimistic: Message = {
        id: `pending:${nonce}`,
        channelId,
        guildId: '',
        author,
        type: 'default',
        content,
        replyToId: replyToId ?? null,
        mentionsEveryone: false,
        mentionUserIds: [],
        mentionRoleIds: [],
        flags: 0,
        // The file is already uploaded and its URL is already valid, so the preview is painted
        // with the message instead of showing up a second later.
        deletedAt: null,
        attachments: (attachments ?? []).map((attachment) => ({
          id: attachment.id,
          filename: attachment.filename,
          contentType: attachment.contentType,
          sizeBytes: attachment.sizeBytes,
          width: attachment.width,
          height: attachment.height,
          durationMs: null,
          url: attachment.url,
          placeholder: null,
        })),
        reactions: [],
        // Not computed: if it has links, their preview reserves the space from now.
        embeds: null,
        editedAt: null,
        call: null,
        pinnedAt: null,
        // The poll is seen right away, as everyone will see it; it can't be voted until confirmed.
        ...(poll === undefined ? {} : { poll: provisionalPoll(poll), flags: MessageFlag.HAS_POLL }),
        // The sticker is seen right away, with the image that's already on the CDN.
        ...(sticker === undefined ? {} : { sticker }),
        automod: null,
        createdAt: new Date().toISOString(),
        nonce,
      };

      updateMessagePages(queryClient, channelId, (cache) => prepend(cache, optimistic));

      return { nonce };
    },

    /** If the send fails, the optimistic one is withdrawn: better that than a ghost message. */
    onError: (_error, _variables, context) => {
      if (context) removeMessage(queryClient, channelId, `pending:${context.nonce}`);
    },

    /**
     * The POST response also reconciles, not just the gateway event. That way the author
     * doesn't depend on their own WebSocket being up to date.
     */
    onSuccess: (message) => {
      receiveMessage(queryClient, message);
    },
  });
}

/**
 * Reacts or removes the reaction, with the chip already changed before the API answers
 * (`toggleReactionOptions`). What others do arrives through the gateway, which only brings
 * who, which emoji and whether it adds or subtracts (`applyReaction`).
 */
export function useToggleReaction(channelId: string, onFailure?: (error: Error) => void) {
  const queryClient = useQueryClient();
  return useMutation(toggleReactionOptions(queryClient, channelId, { onFailure }));
}

/** Which of other people's reactions are removed (with `MANAGE_MESSAGES`, docs/04). */
export interface ReactionRemoval {
  readonly messageId: string;
  /** Those of this emoji, or all of the message's (`null`). */
  readonly emoji: string | null;
  /** With `emoji`: only this person's. */
  readonly userId?: string | undefined;
}

function removeRoute(channelId: string, { messageId, emoji, userId }: ReactionRemoval) {
  const base = `/api/v1/channels/${channelId}/messages/${messageId}/reactions`;
  if (emoji === null) return base;
  const ofEmoji = `${base}/${encodeURIComponent(emoji)}`;
  return userId === undefined ? ofEmoji : `${ofEmoji}/${userId}`;
}

/**
 * What `useRemoveReactions` does, separately so it can be tested without React.
 *
 * When the API answers, what can be applied twice without throwing anything off is applied
 * right away, without waiting for the event's echo: removing the whole chip (or all of them)
 * and emptying or trimming the list of who has reacted. A chip's number when removing one
 * person's, no: that's subtracting one, and the `MESSAGE_REACTION_REMOVE` that reaches everyone
 * (here too) subtracts it.
 */
export function removeReactionsOptions(
  queryClient: QueryClient,
  channelId: string,
  request: (removal: ReactionRemoval) => Promise<unknown> = (removal) =>
    api.delete(removeRoute(channelId, removal)),
) {
  return {
    mutationFn: request,
    onSuccess: (_data: unknown, { messageId, emoji, userId }: ReactionRemoval) => {
      if (emoji !== null && userId !== undefined) {
        applyReactor(queryClient, {
          channelId,
          messageId,
          emoji,
          userId,
          added: false,
          user: null,
        });
        return;
      }
      removeMessageReactions(queryClient, { channelId, messageId, emoji });
      clearReactors(queryClient, { channelId, messageId, emoji });
    },
  };
}

/** Remove someone's reaction, all of an emoji's or all of a message's. */
export function useRemoveReactions(channelId: string) {
  const queryClient = useQueryClient();
  return useMutation(removeReactionsOptions(queryClient, channelId));
}

export function useDeleteMessage(channelId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (messageId: string) =>
      api.delete(`/api/v1/channels/${channelId}/messages/${messageId}`),

    // It's marked as deleted instantly, just as the others will see it when the event reaches
    // them: before, for whoever deleted it, it vanished completely and on reload it came back
    // as "This message was deleted". Deletion is logical (docs/02).
    onMutate: (messageId) => {
      // If it was already a tombstone, deleting it again is removing it (with permission): out of the list.
      const tombstone = queryClient
        .getQueryData<MessagePages>(messagesKey(channelId))
        ?.pages.some((page) => page.some((m) => m.id === messageId && m.deletedAt !== null));
      if (tombstone) dropMessage(queryClient, channelId, messageId);
      else markDeleted(queryClient, channelId, messageId);
    },
  });
}

/** Changes a cached message's previews, and returns how they were. */
function setPreviews(
  queryClient: QueryClient,
  channelId: string,
  messageId: string,
  change: (message: Message) => Pick<Message, 'embeds' | 'flags'>,
): Pick<Message, 'embeds' | 'flags'> | null {
  let before: Pick<Message, 'embeds' | 'flags'> | null = null;
  updateMessagePages(queryClient, channelId, (cache) =>
    cache
      ? {
          ...cache,
          pages: cache.pages.map((page) =>
            page.map((message) => {
              if (message.id !== messageId) return message;
              before = { embeds: message.embeds, flags: message.flags };
              return { ...message, ...change(message) };
            }),
          ),
        }
      : cache,
  );
  return before;
}

/**
 * "Remove previews" of a message (the author or whoever manages messages). They're
 * removed at once; if the API says no, they come back as they were.
 */
export function useSuppressEmbeds(channelId: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (messageId: string) =>
      api.delete(`/api/v1/channels/${channelId}/messages/${messageId}/embeds`),
    onMutate: (messageId) => ({
      before: setPreviews(queryClient, channelId, messageId, (message) => ({
        embeds: [],
        flags: message.flags | MessageFlag.SUPPRESS_EMBEDS,
      })),
    }),
    // Only that message's change goes back: whatever else arrived meanwhile stays.
    onError: (_error, messageId, context) => {
      const before = context?.before;
      if (before) setPreviews(queryClient, channelId, messageId, () => before);
    },
  });
}

export function useEditMessage(channelId: string) {
  return useMutation({
    mutationFn: ({ messageId, content }: { messageId: string; content: string }) =>
      api.patch<Message>(`/api/v1/channels/${channelId}/messages/${messageId}`, { content }),
  });
}

/** Notifies that someone is typing. Ephemeral: it isn't stored anywhere. */
export function useTypingIndicator(channelId: string) {
  return useMutation({
    mutationFn: () => api.post(`/api/v1/channels/${channelId}/typing`),
  });
}

export function useMarkRead(channelId: string) {
  return useMutation({
    mutationFn: (messageId: string) =>
      api.put(`/api/v1/channels/${channelId}/read-state`, { messageId }),
    // The list's indicator turns off at once, without waiting for the confirmation: the user is
    // already reading the channel, and leaving it lit for half a second shows.
    onMutate: (messageId) => {
      useGatewayStore.getState().onRead(channelId, messageId);
    },
  });
}

/**
 * "Mark unread" from a message (docs/02, `read_states`): the channel is unread from it,
 * in all your sessions. The dot, the divider and the hold go on at once, with the counter you
 * had; the API's answer brings the recomputed one (and the `manual` ack, the same for your other
 * sessions).
 */
export function useMarkUnread(channelId: string) {
  return useMutation({
    mutationFn: (messageId: string) =>
      api.post<MarkUnreadResult>(`/api/v1/channels/${channelId}/messages/${messageId}/unread`),
    onMutate: (messageId) => {
      const store = useGatewayStore.getState();
      const previous = store.readStates[channelId];
      store.onManualUnread(channelId, unreadPointerFor(messageId), previous?.mentionCount ?? 0);
      return { previous };
    },
    onSuccess: (result) => {
      useGatewayStore
        .getState()
        .onManualUnread(result.channelId, result.messageId, result.mentionCount);
    },
    // If it didn't go through, back to how it was: it's still read.
    onError: (_error, _messageId, context) => {
      const store = useGatewayStore.getState();
      store.releaseUnreadMark(channelId);
      const read = context?.previous?.lastReadMessageId ?? null;
      if (read !== null) store.onRead(channelId, read);
    },
  });
}
