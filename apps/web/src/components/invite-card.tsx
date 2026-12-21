import { useGatewayStore } from '@klang/client/gateway-store';
import type { InvitePreview } from '@klang/shared';
import { Avatar, Button, Skeleton, cn, personColor } from '@klang/ui';
import { Check } from '@klang/ui/icons';
import { Link, useNavigate } from '@tanstack/react-router';
import { Link2Off, Volume2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { ApiRequestError } from '../lib/api.js';
import { joinVoiceFromInvite } from '../lib/join-from-invite.js';
import { useInvitePreview, useJoinServer, useServerErrorMessages } from '../lib/servers.js';
import { inviteButton } from '../lib/voice-invite.js';
import { useVoice } from '../lib/voice.js';

import { BannerImage } from './banner.js';

/**
 * The strip at the top: the one in the server's colour, like the profile's with each
 * person's (docs/08). With a banner, the image covers it once loaded; without one, the
 * strip is what you see. It has the same height with and without a banner, and also while
 * loading: a card that changes height when its data arrives makes the message list jump.
 */
export function stripBackground(name: string): string {
  const base = personColor(name, null);
  return `linear-gradient(135deg, color-mix(in oklch, ${base} 85%, white), color-mix(in oklch, ${base} 75%, black))`;
}

/**
 * The skeleton shared by every state: a 48 px strip, the caption and a 44 px row (name
 * and figures). That way loading, valid, expired or failed all measure the same.
 */
function Frame({
  strip,
  caption,
  icon,
  title,
  detail,
  action,
  label,
}: {
  readonly strip: ReactNode;
  readonly caption: ReactNode;
  readonly icon: ReactNode;
  readonly title: ReactNode;
  readonly detail: ReactNode;
  readonly action?: ReactNode;
  readonly label: string;
}) {
  return (
    <section
      aria-label={label}
      data-animates-images
      data-invite-card=""
      className="@container w-full max-w-[420px] overflow-hidden rounded-card bg-surface-raised shadow-raised"
    >
      <div className="relative h-12 overflow-hidden">{strip}</div>
      <div className="flex flex-col gap-2 px-3.5 pb-3.5 pt-3">
        <p className="h-4 truncate text-xs font-medium text-muted">{caption}</p>
        {/* When narrow (mobile), the button drops to its own full-width line: beside it,
            the name and the figures were cut down to three letters. */}
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex h-11 min-w-0 flex-1 basis-[200px] items-center gap-3">
            {icon}
            <div className="min-w-0 flex-1">
              <div className="h-6 truncate text-lg font-semibold">{title}</div>
              <div className="flex h-5 items-center gap-3 truncate text-sm text-secondary">
                {detail}
              </div>
            </div>
          </div>
          {action ? (
            <div className="flex shrink-0 @max-[339px]:w-full @max-[339px]:*:w-full">{action}</div>
          ) : null}
        </div>
      </div>
    </section>
  );
}

export function Stat({ dot, children }: { readonly dot: string; readonly children: ReactNode }) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', dot)} />
      <span data-tabular className="truncate">
        {children}
      </span>
    </span>
  );
}

type VoiceChannel = NonNullable<InvitePreview['voiceChannel']>;

/**
 * An invite's voice channel, in one line: its speaker (green if someone is in, as in the
 * channel list), its name and, stacked on top of each other, who is inside. A private
 * channel's name is unknown: "A voice channel".
 */
export function VoiceLine({
  channel,
  onGround = false,
}: {
  readonly channel: VoiceChannel;
  /**
   * On the dark well (the invite page) and not on the card: the avatars' ring takes the
   * colour of what is underneath, and there is room to say how many there are.
   */
  readonly onGround?: boolean;
}) {
  const { t } = useTranslation('servers');
  const inside = channel.inside;
  const anyone = inside !== null && inside.count > 0;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <Volume2
        aria-hidden="true"
        className={cn('size-4 shrink-0', anyone ? 'text-online' : 'text-muted')}
      />
      <span className="truncate font-medium text-primary">
        {channel.name ?? t('card.voice.privateChannel')}
      </span>
      {anyone ? (
        <span
          className="ml-1 flex shrink-0 items-center"
          aria-label={t('card.voice.inside', { count: inside.count })}
          title={inside.people.map((p) => p.displayName).join(', ')}
        >
          <span aria-hidden="true" className="flex -space-x-1.5">
            {inside.people.map((person, i) => (
              <span
                key={i}
                className={cn(
                  'rounded-full ring-2',
                  onGround ? 'ring-surface-ground' : 'ring-surface-raised',
                )}
              >
                <Avatar size="xs" name={person.displayName} src={person.avatarUrl} />
              </span>
            ))}
          </span>
          {onGround ? (
            <span aria-hidden="true" data-tabular className="ml-2 text-xs text-muted">
              {t('card.voice.inside', { count: inside.count })}
            </span>
          ) : inside.count > inside.people.length ? (
            <span aria-hidden="true" data-tabular className="ml-1.5 text-xs text-muted">
              +{inside.count - inside.people.length}
            </span>
          ) : null}
        </span>
      ) : null}
    </span>
  );
}

/**
 * A Klang invite link inside a message, rendered as a card: which server it leads to, how
 * many people there are and a button to join (or to go, if you are already in).
 *
 * The preview is fetched by code and shared (`useInvitePreview`): the same invite pasted
 * ten times in a channel is a single request. While it arrives the skeleton shows at the
 * same height, and an expired or revoked one says so in its place, without a button.
 */
export function InviteCard({
  code,
  mine,
}: {
  readonly code: string;
  /** The message is yours: the card says you sent it. */
  readonly mine: boolean;
}) {
  const { t } = useTranslation(['servers', 'common']);
  const { whyJoinFailed: whyJoinFailed } = useServerErrorMessages();
  const preview = useInvitePreview(code);
  const join = useJoinServer();
  const navigate = useNavigate();
  const guildId = preview.data?.guild.id;
  const alreadyIn = useGatewayStore((state) =>
    guildId === undefined ? false : state.servers.some((server) => server.id === guildId),
  );
  const myVoiceChannel = useVoice((state) => (state.connection === 'out' ? null : state.channelId));

  const caption = mine ? t('card.labelMine') : t('card.labelOthers');

  if (preview.isPending) {
    return (
      <Frame
        label={t('card.loading')}
        strip={<Skeleton className="size-full rounded-none" />}
        caption={<Skeleton className="h-3 w-44" />}
        icon={<Skeleton className="size-10 shrink-0 rounded-card" />}
        title={<Skeleton className="mt-1 h-4 w-32" />}
        detail={<Skeleton className="h-3 w-40" />}
        action={<Skeleton className="h-8 w-[72px] shrink-0" />}
      />
    );
  }

  if (preview.isError) {
    // A 404 means it is not valid. The rest (no network, the API down) can be retried.
    const invalid =
      preview.error instanceof ApiRequestError &&
      preview.error.status >= 400 &&
      preview.error.status < 500 &&
      preview.error.status !== 429;
    return (
      <Frame
        label={invalid ? t('card.invalid') : t('card.notLoaded')}
        strip={<div className="size-full bg-surface-hover" />}
        caption={caption}
        icon={
          <span className="flex size-10 shrink-0 items-center justify-center rounded-card bg-surface-ground text-muted ring-1 ring-inset ring-line">
            <Link2Off aria-hidden="true" className="size-4" />
          </span>
        }
        title={
          <span className="text-secondary">
            {invalid ? t('card.invalid') : t('card.loadFailed')}
          </span>
        }
        detail={
          <span className="truncate text-muted">
            {invalid
              ? mine
                ? t('card.expiredMine')
                : t('card.expiredOthers')
              : t('card.checkConnection')}
          </span>
        }
        action={
          invalid ? undefined : (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                void preview.refetch();
              }}
            >
              {t('common:actions.retry')}
            </Button>
          )
        }
      />
    );
  }

  const { guild, inviter } = preview.data;
  const voice = preview.data.voiceChannel ?? null;
  const button = inviteButton({
    isMember: alreadyIn,
    voiceChannelId: voice?.id ?? null,
    myVoiceChannelId: myVoiceChannel,
  });
  const goToServer = (): void => {
    void navigate({ to: '/servers/$guildId', params: { guildId: guild.id } });
  };
  // Already in: to the voice channel (if possible; if not, the voice bar says so) and to the server.
  const joinVoice = (): void => {
    if (voice === null) return;
    void joinVoiceFromInvite(guild.id, voice.id);
    goToServer();
  };
  // Who invites: whoever created it, if still in (it may not be who pasted it here).
  const captionWithInviter =
    voice === null
      ? mine || inviter === null
        ? caption
        : t('card.labelFrom', { name: inviter.displayName })
      : mine
        ? t('card.voice.labelMine')
        : inviter === null
          ? t('card.voice.labelOthers')
          : t('card.voice.labelFrom', { name: inviter.displayName });
  const accept = (): void => {
    join
      .mutateAsync(code)
      .then((server) => {
        // A voice one also puts you in the channel as soon as the server arrives.
        if (voice !== null) void joinVoiceFromInvite(server.id, voice.id);
        void navigate({ to: '/servers/$guildId', params: { guildId: server.id } });
      })
      .catch(() => {
        // The card itself says it, where the figures go.
      });
  };

  return (
    <Frame
      label={
        voice === null
          ? t('card.inviteTo', { name: guild.name })
          : t('card.voice.inviteTo', {
              channel: voice.name ?? t('card.voice.privateChannel'),
              name: guild.name,
            })
      }
      strip={
        <div className="size-full" style={{ backgroundImage: stripBackground(guild.name) }}>
          {guild.bannerUrl === null ? null : (
            <BannerImage src={guild.bannerUrl} animate="on-hover" />
          )}
        </div>
      }
      caption={<span title={captionWithInviter}>{captionWithInviter}</span>}
      icon={
        voice === null ? (
          <Avatar name={guild.name} src={guild.iconUrl} shape="square" size="lg" />
        ) : (
          // Voice: the speaker mounted on the icon's corner, in a ring the card's colour, so
          // it reads at a glance that this is not just any invite.
          <span className="relative shrink-0">
            <Avatar name={guild.name} src={guild.iconUrl} shape="square" size="lg" />
            <span className="absolute -bottom-1 -right-1 flex size-5 items-center justify-center rounded-full bg-surface-raised">
              <Volume2 aria-hidden="true" className="size-3 text-secondary" />
            </span>
          </span>
        )
      }
      title={<span title={guild.name}>{guild.name}</span>}
      detail={
        join.isError ? (
          <span role="alert" className="truncate text-danger-text">
            {whyJoinFailed(join.error)}
          </span>
        ) : voice !== null ? (
          // Voice: which channel it leads to and who is there, which is what decides joining now.
          <VoiceLine channel={voice} />
        ) : (
          <>
            <Stat dot="bg-online">{t('card.online', { count: guild.onlineCount })}</Stat>
            <Stat dot="bg-muted">{t('card.members', { count: guild.memberCount })}</Stat>
          </>
        )
      }
      action={
        button === 'join-voice' ? (
          <Button
            size="sm"
            className="shrink-0"
            aria-label={t('card.voice.joinServer', {
              channel: voice?.name ?? t('card.voice.privateChannel'),
            })}
            onClick={joinVoice}
          >
            {t('card.join')}
          </Button>
        ) : button === 'in-channel' ? (
          <Button variant="secondary" size="sm" className="shrink-0" onClick={goToServer}>
            <span data-still-icons className="contents">
              <Check aria-hidden="true" />
            </span>
            {t('card.voice.youAreIn')}
          </Button>
        ) : button === 'go' ? (
          <Button asChild variant="secondary" size="sm" className="shrink-0">
            <Link
              to="/servers/$guildId"
              params={{ guildId: guild.id }}
              aria-label={t('card.joinedGoTo', { name: guild.name })}
            >
              <span data-still-icons className="contents">
                <Check aria-hidden="true" />
              </span>
              {t('card.joined')}
            </Link>
          </Button>
        ) : (
          <Button size="sm" className="shrink-0" disabled={join.isPending} onClick={accept}>
            {join.isPending ? t('card.joining') : t('card.join')}
          </Button>
        )
      }
    />
  );
}
