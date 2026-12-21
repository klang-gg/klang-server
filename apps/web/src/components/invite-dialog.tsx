import {
  selectRelationships,
  useGatewayStore,
  usePresence,
  type PrivateChannel,
} from '@klang/client/gateway-store';
import { offersCustomInvite } from '@klang/client/invites';
import { ErrorCode, inviteLink, type PublicUser, type Server } from '@klang/shared';
import { Avatar, Button, Dialog, DialogContent, Input, cn } from '@klang/ui';
import { Check, Copy } from '@klang/ui/icons';
import { useVirtualizer } from '@tanstack/react-virtual';
import { CirclePause, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatterFor, useFormatter } from '../i18n/format.js';
import { ApiRequestError } from '../lib/api.js';
import { conversationName } from '../lib/conversations.js';
import { useCustomInvite } from '../lib/custom-invite.js';
import { toClipboard } from '../lib/menu-actions.js';
import { useJoinsPauseUntilText, useJoinsPaused } from '../lib/raid-protection.js';
import { useCreateInvite, useSendInvite } from '../lib/servers.js';

import { NativeSelect } from './server-dialogs.js';

/** Each one's text is a key: it's translated when rendering, in that moment's language. */
const EXPIRIES = [
  { seconds: 30 * 60, text: 'invite.expiry.thirtyMinutes' },
  { seconds: 3600, text: 'invite.expiry.oneHour' },
  { seconds: 6 * 3600, text: 'invite.expiry.sixHours' },
  { seconds: 24 * 3600, text: 'invite.expiry.oneDay' },
  { seconds: 7 * 24 * 3600, text: 'invite.expiry.sevenDays' },
  { seconds: 0, text: 'invite.expiry.never' },
] as const;

const USES = [0, 1, 5, 10, 25, 50, 100];

const DEFAULTS = { expiry: 7 * 24 * 3600, uses: 0 };

/** A list row's height: fixed, so the virtualizer doesn't have to measure. */
const ROW_HEIGHT = 52;

/** What the current link is like, in a sentence: "Expires in 7 days, no limit on uses." */
function LinkSummary({ expiry, uses }: { readonly expiry: number; readonly uses: number }): string {
  const { t } = useTranslation('servers');
  if (expiry === 0) {
    return uses === 0
      ? t('invite.overview.neverExpiresUnlimited')
      : t('invite.overview.neverExpiresWithUses', { count: uses });
  }
  const duration = t(EXPIRIES.find((e) => e.seconds === expiry)?.text ?? 'invite.expiry.sevenDays');
  return uses === 0
    ? t('invite.overview.expiresUnlimited', { duration })
    : t('invite.overview.expiresWithUses', { duration, count: uses });
}

/** For searching regardless of case and accents. */
function flatten(text: string): string {
  return text
    .normalize('NFD')
    .replaceAll(/\p{Diacritic}/gu, '')
    .toLowerCase();
}

/** A message id as a number, to sort by the last thing talked about. */
function recency(id: string | null | undefined): bigint {
  return id ? BigInt(id) : 0n;
}

type Recipient =
  | {
      readonly kind: 'friend';
      readonly key: string;
      readonly user: PublicUser;
      readonly order: bigint;
    }
  | {
      readonly kind: 'group';
      readonly key: string;
      readonly channel: PrivateChannel;
      readonly order: bigint;
    };

type SendState =
  | { readonly phase: 'sending' }
  | { readonly phase: 'sent' }
  | {
      readonly phase: 'error';
      /** A `servers` key: it's translated when rendering. */
      readonly reason:
        'invite.sending.tooManyInARow' | 'invite.sending.noLongerAllowed' | 'invite.sending.error';
    };

/**
 * Your friends and your groups, from whoever you last talked to to whoever you didn't: that's
 * who you're most likely to want to invite. It all comes from the store, without requesting
 * anything.
 */
function useRecipients(): readonly Recipient[] {
  const relationships = useGatewayStore(selectRelationships);
  const privateChannels = useGatewayStore((state) => state.privateChannels);
  const { language } = useFormatter();
  // The last message of each conversation, as it was when the dialog opened: sending an
  // invite is a new message, and with the live order the clicked row would jump to the top
  // right while it's being looked at.
  const [onOpen] = useState(() => {
    const { lastMessages, privateChannels: channels } = useGatewayStore.getState();
    return new Map(
      channels.map((channel) => [
        channel.channelId,
        recency(lastMessages[channel.channelId] ?? channel.lastMessageId),
      ]),
    );
  });

  return useMemo(() => {
    const lastOf = (channel: PrivateChannel): bigint => onOpen.get(channel.channelId) ?? 0n;
    const dmWith = new Map<string, PrivateChannel>();
    for (const channel of privateChannels) {
      const other = channel.recipients[0];
      if (channel.type === 'dm' && other) dmWith.set(other.id, channel);
    }

    const friends: Recipient[] = relationships
      .filter((relationship) => relationship.type === 'friend')
      .map((relationship) => {
        const dm = dmWith.get(relationship.user.id);
        return {
          kind: 'friend',
          key: `u:${relationship.user.id}`,
          user: relationship.user,
          order: dm ? lastOf(dm) : 0n,
        };
      });
    const groups: Recipient[] = privateChannels
      .filter((channel) => channel.type === 'group')
      .map((channel) => ({
        kind: 'group',
        key: `c:${channel.channelId}`,
        channel,
        order: lastOf(channel),
      }));

    const name = (r: Recipient): string =>
      r.kind === 'friend' ? r.user.displayName : conversationName(r.channel);
    const { compare } = formatterFor(language);
    return [...friends, ...groups].sort((a, b) =>
      a.order === b.order ? compare(name(a), name(b)) : a.order > b.order ? -1 : 1,
    );
  }, [relationships, privateChannels, onOpen, language]);
}

function RecipientRow({
  recipient,
  alreadyIn,
  state,
  available,
  onInvite,
}: {
  readonly recipient: Recipient;
  readonly alreadyIn: boolean;
  readonly state: SendState | undefined;
  readonly available: boolean;
  readonly onInvite: () => void;
}) {
  const { t } = useTranslation(['servers', 'common']);
  const presenceOf = usePresence();
  const isFriend = recipient.kind === 'friend';
  const name = isFriend ? recipient.user.displayName : conversationName(recipient.channel);
  const detail =
    state?.phase === 'error'
      ? t(state.reason)
      : alreadyIn
        ? t('invite.row.alreadyIn')
        : isFriend
          ? recipient.user.username
          : t('invite.row.group', { count: recipient.channel.recipients.length + 1 });

  return (
    <div
      data-animates-images
      className="flex h-full items-center gap-3 rounded-card px-2 transition-colors duration-150 ease-out hover:bg-surface-hover"
    >
      {isFriend ? (
        <Avatar
          name={recipient.user.displayName}
          src={recipient.user.avatarUrl}
          accentColor={recipient.user.accentColor}
          status={presenceOf(recipient.user)}
        />
      ) : (
        <Avatar name={name} src={recipient.channel.iconUrl} shape="square" />
      )}
      <span className="min-w-0 flex-1 leading-tight">
        <span className="block truncate text-base font-medium text-primary">{name}</span>
        <span
          className={cn(
            'block truncate pt-0.5 text-sm',
            state?.phase === 'error' ? 'text-danger-text' : 'text-muted',
          )}
        >
          {detail}
        </span>
      </span>
      {state?.phase === 'sent' ? (
        <span
          data-still-icons
          className="flex h-8 shrink-0 animate-[pop-in_160ms_var(--ease-out)] items-center gap-1.5 px-3 text-sm font-medium text-secondary"
        >
          <Check aria-hidden="true" className="size-4" />
          {t('invite.row.sent')}
        </span>
      ) : (
        <Button
          variant="secondary"
          size="sm"
          disabled={!available || alreadyIn || state?.phase === 'sending'}
          onClick={onInvite}
          aria-label={t('invite.row.inviteUser', { name })}
        >
          {state?.phase === 'sending'
            ? t('invite.row.sending')
            : state?.phase === 'error'
              ? t('common:actions.retry')
              : t('invite.row.invite')}
        </Button>
      )}
    </div>
  );
}

/**
 * Inviting people: your friends with a button, or with the link to paste wherever.
 *
 * The link is created on opening, with the usual settings (7 days, no use limit). What's sent
 * to a friend is that same link, by direct message (opened if it didn't exist), and it arrives
 * as the invite card. Changing how long it lasts or how many times it works is below, folded,
 * for whoever needs it: it remakes the link, and what's sent afterwards goes with the new one.
 *
 * If the server has a custom invite link and it works (Tier 2, docs/06), that's the one
 * offered, and no invite is created on opening: it's what people want to share. One with
 * expiry or uses can still be created from the same place, and you can go back to the
 * server's. Not from a voice channel: the invite has to lead to that channel.
 */
export function InviteDialog({
  server,
  channelId,
  open,
  onOpenChange,
}: {
  readonly server: Server;
  readonly channelId: string | null;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation(['servers', 'common']);
  const create = useCreateInvite();
  const recipients = useRecipients();
  const members = useGatewayStore((state) => state.members[server.id]);
  // From a voice channel, the invite leads to that channel: whoever accepts it joins it.
  const voiceChannel =
    server.channels.find((c) => c.id === channelId && c.type === 'voice') ?? null;

  // The custom invite, if the server has what it takes and the invite isn't to a voice
  // channel. While it's unknown whether there's one, no other invite is created: it'd be
  // wasted.
  const canUseCustom = offersCustomInvite(server, channelId);
  const serverInvite = useCustomInvite(server.id, open && canUseCustom);
  const custom = canUseCustom ? (serverInvite.data?.code ?? null) : null;
  const waiting = canUseCustom && serverInvite.isPending;
  // Whoever asked for a normal one while the server's exists.
  const [normalChosen, setNormalChosen] = useState(false);
  const usingCustom = custom !== null && !normalChosen;
  const code = usingCustom ? custom : create.data?.code;
  const send = useSendInvite(code);
  // Paused joins (docs/02, raid protection): the invite is valid, but nobody will be
  // able to join with it until they're resumed. It's said before sending it.
  const paused = useJoinsPaused(server);
  const formatPauseUntil = useJoinsPauseUntilText();

  const [search, setSearch] = useState('');
  const [adjusting, setAdjusting] = useState(false);
  const [expiry, setExpiry] = useState(DEFAULTS.expiry);
  const [uses, setUses] = useState(DEFAULTS.uses);
  const [applied, setApplied] = useState(DEFAULTS);
  const [copied, setCopied] = useState(false);
  // By code: with a new link, what was sent with the previous one no longer counts.
  const [sends, setSends] = useState<Readonly<Record<string, SendState>>>({});

  const generate = create.mutate;
  // Creating the link on opening is a real effect (a request), not derived state. With the
  // server's link it isn't needed, unless a normal one is asked for.
  const needed = open && !waiting && !usingCustom;
  useEffect(() => {
    if (needed && channelId) {
      generate({ channelId, maxUses: 0, maxAgeSeconds: 7 * 24 * 3600, reuse: true });
    }
  }, [needed, channelId, generate]);

  const link = code ? inviteLink(window.location.origin, code) : '';

  const filtered = useMemo(() => {
    const query = flatten(search.trim());
    if (query === '') return recipients;
    return recipients.filter((r) =>
      r.kind === 'friend'
        ? flatten(r.user.displayName).includes(query) || flatten(r.user.username).includes(query)
        : flatten(conversationName(r.channel)).includes(query),
    );
  }, [search, recipients]);

  const listRef = useRef<HTMLDivElement>(null);
  const virtual = useVirtualizer({
    count: filtered.length,
    getScrollElement: () => listRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 6,
  });

  const copy = (): void => {
    void toClipboard(link).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => {
        setCopied(false);
      }, 1500);
    });
  };

  const invite = (recipient: Recipient): void => {
    if (!code) return;
    const key = `${code}:${recipient.key}`;
    setSends((previous) => ({ ...previous, [key]: { phase: 'sending' } }));
    send
      .mutateAsync(
        recipient.kind === 'friend'
          ? { userId: recipient.user.id }
          : { channelId: recipient.channel.channelId },
      )
      .then(() => {
        setSends((previous) => ({ ...previous, [key]: { phase: 'sent' } }));
      })
      .catch((error: unknown) => {
        const reason =
          error instanceof ApiRequestError && error.code === ErrorCode.RATE_LIMITED
            ? 'invite.sending.tooManyInARow'
            : error instanceof ApiRequestError && error.code === ErrorCode.MISSING_PERMISSIONS
              ? 'invite.sending.noLongerAllowed'
              : 'invite.sending.error';
        setSends((previous) => ({ ...previous, [key]: { phase: 'error', reason } }));
      });
  };

  const change = (next: boolean): void => {
    if (!next) {
      setSearch('');
      setAdjusting(false);
      setSends({});
      setNormalChosen(false);
    }
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogContent
        title={
          voiceChannel
            ? t('invite.titleVoice', { channel: voiceChannel.name })
            : t('invite.title', { name: server.name })
        }
        description={
          voiceChannel
            ? t('invite.descriptionVoice', { channel: voiceChannel.name, name: server.name })
            : t('invite.description')
        }
        size="md"
      >
        <div className="flex flex-col gap-5">
          {paused && server.joinsPause ? (
            <p
              role="status"
              data-joins-paused=""
              data-still-icons
              className="flex items-start gap-2.5 rounded-card bg-surface-ground px-4 py-3 text-sm text-secondary ring-1 ring-inset ring-warning/40"
            >
              <CirclePause aria-hidden="true" className="mt-px size-4 shrink-0 text-warning" />
              <span>{t('invite.pause', { until: formatPauseUntil(server.joinsPause.until) })}</span>
            </p>
          ) : null}
          {recipients.length === 0 ? (
            <p className="rounded-card bg-surface-ground px-4 py-3 text-sm text-secondary ring-1 ring-inset ring-line">
              {t('invite.noFriends')}
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              <div className="relative">
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted"
                />
                <Input
                  type="search"
                  aria-label={t('invite.searchLabel')}
                  placeholder={t('invite.searchPlaceholder')}
                  autoComplete="off"
                  spellCheck={false}
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value);
                  }}
                  className="pl-8"
                />
              </div>

              {filtered.length === 0 ? (
                <p className="px-2 py-4 text-sm text-muted">{t('invite.noResults')}</p>
              ) : (
                <div
                  ref={listRef}
                  role="list"
                  aria-label={t('invite.friendsAndGroups')}
                  className="-mx-2 max-h-[min(312px,38dvh)] overflow-y-auto px-2"
                >
                  <div className="relative" style={{ height: virtual.getTotalSize() }}>
                    {virtual.getVirtualItems().map((row) => {
                      const recipient = filtered[row.index];
                      if (!recipient) return null;
                      return (
                        <div
                          key={recipient.key}
                          role="listitem"
                          className="absolute inset-x-0 top-0"
                          style={{
                            height: row.size,
                            transform: `translateY(${String(row.start)}px)`,
                          }}
                        >
                          <RecipientRow
                            recipient={recipient}
                            alreadyIn={
                              recipient.kind === 'friend' &&
                              members?.[recipient.user.id] !== undefined
                            }
                            state={code ? sends[`${code}:${recipient.key}`] : undefined}
                            available={code !== undefined && (usingCustom || !create.isPending)}
                            onInvite={() => {
                              invite(recipient);
                            }}
                          />
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-col gap-2 border-t border-line pt-5">
            <p className="text-sm font-medium text-secondary">{t('invite.shareLink')}</p>
            <div className="flex h-12 items-center gap-2 rounded-card bg-surface-ground pl-4 pr-1.5 ring-1 ring-inset ring-line">
              {/* In streamer mode, "Invite hidden" on top (docs/00); it copies the same. */}
              <div
                data-private="invite"
                data-hidden-label={t('common:streamer.inviteHidden')}
                className="flex min-w-0 flex-1"
              >
                <input
                  readOnly
                  value={
                    !usingCustom && (create.isPending || waiting) ? t('invite.creatingLink') : link
                  }
                  aria-label={t('invite.link')}
                  onFocus={(event) => {
                    event.target.select();
                  }}
                  className="min-w-0 flex-1 bg-transparent font-mono text-sm text-primary outline-none"
                />
              </div>
              <Button size="sm" disabled={link === ''} onClick={copy}>
                {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                {copied ? t('common:actions.copied') : t('common:actions.copy')}
              </Button>
            </div>

            {usingCustom ? (
              <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
                <span>{t('invite.overview.custom')}</span>
                <Button
                  variant="link"
                  size="sm"
                  aria-expanded={adjusting}
                  onClick={() => {
                    setAdjusting((previous) => !previous);
                  }}
                  className="h-auto px-0 text-sm"
                >
                  {adjusting ? t('invite.keepAsIs') : t('invite.createAnother')}
                </Button>
              </p>
            ) : create.isError ? (
              <p role="alert" className="text-sm text-danger-text">
                {create.error instanceof ApiRequestError &&
                create.error.code === ErrorCode.RATE_LIMITED
                  ? t('invite.tooManyError')
                  : t('invite.error')}
              </p>
            ) : (
              <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
                <span>
                  <LinkSummary expiry={applied.expiry} uses={applied.uses} />
                </span>
                <Button
                  variant="link"
                  size="sm"
                  aria-expanded={adjusting}
                  onClick={() => {
                    setAdjusting((previous) => !previous);
                  }}
                  className="h-auto px-0 text-sm"
                >
                  {adjusting ? t('invite.keepAsIs') : t('invite.change')}
                </Button>
                {custom !== null && !adjusting ? (
                  <Button
                    variant="link"
                    size="sm"
                    onClick={() => {
                      setNormalChosen(false);
                    }}
                    className="h-auto px-0 text-sm"
                  >
                    {t('invite.useCustom')}
                  </Button>
                ) : null}
              </p>
            )}

            {adjusting ? (
              <div className="flex animate-[fade-in_150ms_var(--ease-out)] flex-col gap-4 pt-2">
                <div className="grid grid-cols-2 gap-3">
                  <NativeSelect
                    label={t('invite.expiresAfter')}
                    value={String(expiry)}
                    onChange={(value) => {
                      setExpiry(Number(value));
                    }}
                  >
                    {EXPIRIES.map((option) => (
                      <option key={option.seconds} value={option.seconds}>
                        {t(option.text)}
                      </option>
                    ))}
                  </NativeSelect>
                  <NativeSelect
                    label={t('invite.uses')}
                    value={String(uses)}
                    onChange={(value) => {
                      setUses(Number(value));
                    }}
                  >
                    {USES.map((count) => (
                      <option key={count} value={count}>
                        {count === 0 ? t('invite.unlimited') : t('invite.usesCount', { count })}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
                <Button
                  variant="secondary"
                  className="self-start"
                  disabled={!channelId || create.isPending}
                  onClick={() => {
                    if (!channelId) return;
                    generate(
                      { channelId, maxUses: uses, maxAgeSeconds: expiry },
                      {
                        onSuccess: () => {
                          setApplied({ expiry, uses });
                          setAdjusting(false);
                          setNormalChosen(true);
                        },
                      },
                    );
                  }}
                >
                  {t('invite.createWithThis')}
                </Button>
              </div>
            ) : null}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
