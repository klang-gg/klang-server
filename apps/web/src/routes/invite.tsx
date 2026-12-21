import { useGatewayStore } from '@klang/client/gateway-store';
import { ErrorCode, isJoinsPauseActive, type Server, type InvitePreview } from '@klang/shared';
import { Avatar, Button, Skeleton } from '@klang/ui';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { CirclePause, Link2Off } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { TermsNotice, BrandMark } from '../components/auth-card.js';
import { BannerImage } from '../components/banner.js';
import { Stat, VoiceLine, stripBackground } from '../components/invite-card.js';
import { useFormatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import { ApiRequestError, api } from '../lib/api.js';
import { authClient, signUpBlockedMessage } from '../lib/auth-client.js';
import { joinVoiceFromInvite } from '../lib/join-from-invite.js';
import { openInApp, appOffer } from '../lib/open-in-app.js';
import { useInvitePreview, useJoinServer, useServerErrorMessages } from '../lib/servers.js';
import { currentUserKey, useCurrentUser } from '../lib/session.js';
import { inviteButton } from '../lib/voice-invite.js';
import { useVoice } from '../lib/voice.js';
import { inviteRoute } from '../router.js';

/**
 * An invite link: `/invite/abcd2345` (docs/08, invite page).
 *
 * A card with the server as it looks from inside —its banner (or its color), its icon,
 * its name, who's inviting you and how many people there are— and a single action. With a
 * session, join with one click (or go, if you're already in). Without a session, you also
 * see where it leads, and you join without signing up —anonymous users are first-class
 * citizens (docs/00)—: the new account joins in the same step, from a link to inside the
 * server with no forms.
 *
 * Below, on a computer and outside the app, "Open in app" (lib/open-in-app.ts).
 */
export function Invite() {
  const { code } = inviteRoute.useParams();
  const { data: user, isPending } = useCurrentUser();
  const signedIn = Boolean(user);
  const preview = useInvitePreview(code, { withSession: signedIn, enabled: !isPending });

  if (isPending) return null;

  return (
    <section
      className={`m-auto flex w-full max-w-[400px] animate-[rise-in_420ms_var(--ease-out)_both] flex-col gap-3 ${signedIn ? 'p-4' : ''}`}
    >
      {preview.isPending ? (
        <LoadingCard />
      ) : preview.isError ? (
        <InvalidCard signedIn={signedIn} />
      ) : (
        <ValidCard code={code} preview={preview.data} signedIn={signedIn} />
      )}
      {preview.isSuccess ? <OpenInApp key={code} code={code} /> : null}
    </section>
  );
}

/**
 * The shell: banner on top (5:2, like the profile's), the icon mounted on its edge and
 * the body. The same in all three states, so nothing jumps when the data arrives.
 */
function CardShell({
  banner,
  icon,
  children,
  label,
}: {
  readonly banner: ReactNode;
  readonly icon: ReactNode;
  readonly children: ReactNode;
  readonly label: string;
}) {
  return (
    <article
      aria-label={label}
      data-invite-page=""
      className="overflow-hidden rounded-overlay bg-surface-raised shadow-raised"
    >
      <div className="relative aspect-[5/2] overflow-hidden">{banner}</div>
      <div className="flex flex-col px-5 pb-5">
        {/* The icon bites into the banner, with a ring in the card's color (concentric
            radii: the icon's 22 plus the ring's 4). */}
        <div className="relative -mt-11 mb-3 w-fit rounded-[26px] bg-surface-raised p-1">
          {icon}
        </div>
        {children}
      </div>
    </article>
  );
}

function LoadingCard() {
  const { t } = useTranslation('servers');
  return (
    <CardShell
      label={t('invitePage.checking')}
      banner={<Skeleton className="size-full rounded-none" />}
      icon={<Skeleton className="size-20 rounded-[22px]" />}
    >
      <Skeleton className="h-4 w-48" />
      <Skeleton className="mt-3 h-6 w-40" />
      <Skeleton className="mt-3 h-4 w-44" />
      <Skeleton className="mt-6 h-11 w-full" />
    </CardShell>
  );
}

function InvalidCard({ signedIn }: { readonly signedIn: boolean }) {
  const { t } = useTranslation('servers');
  return (
    <CardShell
      label={t('invitePage.invalid.title')}
      banner={<div className="size-full bg-surface-hover" />}
      icon={
        <span className="flex size-20 items-center justify-center rounded-[22px] bg-surface-ground text-muted ring-1 ring-inset ring-line">
          <Link2Off aria-hidden="true" className="size-6" />
        </span>
      }
    >
      <h1 className="text-2xl font-semibold text-balance">{t('invitePage.invalid.title')}</h1>
      <p className="mt-2 text-base text-secondary text-pretty">{t('invitePage.invalid.text')}</p>
      <Button asChild variant="secondary" size="lg" className="mt-6 w-full">
        {signedIn ? (
          <Link to="/messages">{t('invitePage.invalid.goToMessages')}</Link>
        ) : (
          <Link to="/">{t('invitePage.invalid.goToKlang')}</Link>
        )}
      </Button>
    </CardShell>
  );
}

function ValidCard({
  code,
  preview,
  signedIn,
}: {
  readonly code: string;
  readonly preview: InvitePreview;
  readonly signedIn: boolean;
}) {
  const { t } = useTranslation('servers');
  const { guild, inviter } = preview;
  const voice = preview.voiceChannel ?? null;
  // The server's raid protection (docs/02): whether joins are paused, or whether it
  // requires an account age that a freshly created guest account wouldn't have.
  const pause = preview.joinsPaused ?? null;
  const paused = isJoinsPauseActive(
    pause === null ? null : { until: pause.until, automatic: false },
  );
  const needsAccountAge = !signedIn && (preview.minAccountAgeSeconds ?? 0) > 0;

  return (
    <CardShell
      label={t('card.inviteTo', { name: guild.name })}
      banner={
        <div className="size-full" style={{ backgroundImage: stripBackground(guild.name) }}>
          {guild.bannerUrl === null ? null : <BannerImage src={guild.bannerUrl} />}
        </div>
      }
      icon={
        <Avatar name={guild.name} src={guild.iconUrl} shape="square" size="xl" animate="always" />
      }
    >
      <p className="flex min-w-0 items-center gap-2 text-sm text-secondary">
        {inviter === null ? (
          t('invitePage.youAreInvited')
        ) : (
          <>
            <Avatar name={inviter.displayName} src={inviter.avatarUrl} size="xs" />
            <span className="truncate">
              <SafeTrans
                t={t}
                i18nKey="invitePage.invitesYou"
                values={{ name: inviter.displayName }}
                components={{ name: <span className="font-medium text-primary" /> }}
              />
            </span>
          </>
        )}
      </p>
      <h1 className="mt-1.5 text-2xl font-semibold break-words text-balance">{guild.name}</h1>
      <p className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-secondary">
        <Stat dot="bg-online">{t('card.online', { count: guild.onlineCount })}</Stat>
        <Stat dot="bg-muted">{t('card.members', { count: guild.memberCount })}</Stat>
      </p>
      {voice === null ? null : (
        // Which voice channel it leads to: accepting puts you in it if you can join.
        <div className="mt-4 flex h-11 items-center rounded-card bg-surface-ground px-3 text-sm text-secondary">
          <span className="sr-only">{t('invitePage.voice.leadsTo')}</span>
          <VoiceLine channel={voice} onGround />
        </div>
      )}
      {paused || needsAccountAge ? (
        <JoinNotice
          pausedUntil={paused ? (pause?.until ?? null) : undefined}
          minAccountAge={needsAccountAge ? (preview.minAccountAgeSeconds ?? 0) : 0}
        />
      ) : null}
      <div className="mt-6 flex flex-col gap-3">
        {signedIn ? (
          <AcceptSignedIn
            code={code}
            guildId={guild.id}
            voiceChannelId={voice?.id ?? null}
            paused={paused}
          />
        ) : (
          <GuestJoin
            code={code}
            voiceChannelId={voice?.id ?? null}
            noGuest={paused || needsAccountAge}
          />
        )}
      </div>
    </CardShell>
  );
}

/**
 * Why you won't be able to join now (docs/02, raid protection), before
 * clicking: joins paused (with when it'll be possible), or, without a session, the account
 * age the server requires and that a new guest account wouldn't have.
 */
function JoinNotice({
  pausedUntil,
  minAccountAge,
}: {
  /** `undefined`: no pause; `null`: until they're resumed; otherwise, until when (ISO). */
  readonly pausedUntil: string | null | undefined;
  readonly minAccountAge: number;
}) {
  const { t } = useTranslation('servers');
  const f = useFormatter();
  const text =
    pausedUntil === undefined
      ? t('invitePage.raids.accountAge', { accountAge: f.duration(minAccountAge) })
      : pausedUntil === null
        ? t('invitePage.raids.pauseIndefinite')
        : t('invitePage.raids.pause', {
            timeLeft: f.timeLeft(Math.max(0, (Date.parse(pausedUntil) - Date.now()) / 1000)),
          });
  return (
    <p
      role="status"
      data-join-notice={pausedUntil === undefined ? 'account-age' : 'paused'}
      data-still-icons
      className="mt-4 flex items-start gap-2.5 rounded-card bg-surface-ground px-3 py-2.5 text-sm text-secondary ring-1 ring-inset ring-warning/40"
    >
      <CirclePause aria-hidden="true" className="mt-px size-4 shrink-0 text-warning" />
      <span className="text-pretty">{text}</span>
    </p>
  );
}

function AcceptSignedIn({
  code,
  guildId,
  voiceChannelId,
  paused,
}: {
  readonly code: string;
  readonly guildId: string;
  /** The voice channel it leads to, if it's a voice invite. */
  readonly voiceChannelId: string | null;
  /** The server's joins are paused: joining isn't offered (the notice says so). */
  readonly paused: boolean;
}) {
  const { t } = useTranslation('servers');
  const { whyJoinFailed: whyCantJoin } = useServerErrorMessages();
  const join = useJoinServer();
  const navigate = useNavigate();
  const inside = useGatewayStore((state) => state.servers.some((s) => s.id === guildId));
  const myVoiceChannelId = useVoice((state) =>
    state.connection === 'out' ? null : state.channelId,
  );
  const button = inviteButton({
    isMember: inside,
    voiceChannelId,
    myVoiceChannelId,
  });

  if (button === 'join-voice' && voiceChannelId !== null) {
    return (
      <Button
        size="lg"
        className="w-full"
        onClick={() => {
          void joinVoiceFromInvite(guildId, voiceChannelId);
          void navigate({ to: '/servers/$guildId', params: { guildId } });
        }}
      >
        {t('invitePage.voice.join')}
      </Button>
    );
  }

  if (inside) {
    return (
      <Button asChild size="lg" className="w-full">
        <Link to="/servers/$guildId" params={{ guildId }}>
          {t('invitePage.goToServer')}
        </Link>
      </Button>
    );
  }

  return (
    <>
      <Button
        size="lg"
        className="w-full"
        disabled={join.isPending || paused}
        onClick={() => {
          join.mutate(code, {
            onSuccess: (server) => {
              if (voiceChannelId !== null) void joinVoiceFromInvite(server.id, voiceChannelId);
              void navigate({ to: '/servers/$guildId', params: { guildId: server.id } });
            },
          });
        }}
      >
        {join.isPending
          ? t('status.joining')
          : voiceChannelId === null
            ? t('invitePage.accept')
            : t('invitePage.voice.accept')}
      </Button>
      {join.isError ? (
        <p role="alert" className="text-sm text-danger-text">
          {whyCantJoin(join.error)}
        </p>
      ) : null}
    </>
  );
}

function GuestJoin({
  code,
  voiceChannelId,
  noGuest,
}: {
  readonly code: string;
  readonly voiceChannelId: string | null;
  /**
   * A new guest account couldn't join (joins paused, or the server requires older
   * accounts): creating one for nothing isn't offered; signing in with yours remains.
   */
  readonly noGuest: boolean;
}) {
  const { t } = useTranslation('servers');
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const joinAsGuest = useMutation({
    mutationFn: async () => {
      const { error } = await authClient.signIn.anonymous();
      if (error) {
        throw new Error(signUpBlockedMessage(error) ?? t('invitePage.signedOut.logInFailed'));
      }
      return api.post<Server>(`/api/v1/invites/${code}`);
    },
    onSuccess: async (server) => {
      await queryClient.invalidateQueries({ queryKey: currentUserKey });
      // The account is new: voice waits for the gateway to bring the server.
      if (voiceChannelId !== null) void joinVoiceFromInvite(server.id, voiceChannelId);
      void navigate({ to: '/servers/$guildId', params: { guildId: server.id } });
    },
  });

  if (noGuest) {
    return (
      <Button asChild size="lg" variant="secondary" className="w-full">
        <Link to="/auth/login" search={{ redirect: `/invite/${code}` }}>
          {t('invitePage.signedOut.logIn')}
        </Link>
      </Button>
    );
  }

  return (
    <>
      <Button
        size="lg"
        className="w-full"
        disabled={joinAsGuest.isPending}
        onClick={() => {
          joinAsGuest.mutate();
        }}
      >
        {joinAsGuest.isPending ? t('status.joining') : t('invitePage.signedOut.continueAndJoin')}
      </Button>
      {joinAsGuest.isError ? (
        <p role="alert" className="text-sm text-danger-text">
          {/* The pause or the account age (docs/02) say when; the rest, as always. */}
          {joinAsGuest.error instanceof ApiRequestError &&
          (joinAsGuest.error.code === ErrorCode.JOINS_PAUSED ||
            joinAsGuest.error.code === ErrorCode.ACCOUNT_TOO_NEW)
            ? joinAsGuest.error.message
            : t('invitePage.signedOut.error')}
        </p>
      ) : null}
      <p className="text-sm text-muted text-pretty">{t('invitePage.signedOut.description')}</p>
      <TermsNotice atEntry />
      <p className="text-sm text-muted">
        <SafeTrans
          t={t}
          i18nKey="invitePage.signedOut.haveAccount"
          components={{
            anchor: (
              // With an account: sign in and come back here, to accept the invite.
              <Link
                to="/auth/login"
                search={{ redirect: `/invite/${code}` }}
                className="font-medium text-accent-text hover:underline"
              />
            ),
          }}
        />
      </p>
    </>
  );
}

/**
 * "Open in app", below the card: on a computer and outside the app itself. Where it's
 * attempted on its own (lib/open-in-app.ts) it says so and lets you stay here; if
 * there's no app, nothing happened and the page stays whole. It never covers the card
 * nor waits for anything.
 */
function OpenInApp({ code }: { readonly code: string }) {
  const { t } = useTranslation('servers');
  const [offer] = useState(() => appOffer(code));
  const [attempted, setAttempted] = useState(offer.auto);
  const [dismissed, setDismissed] = useState(false);
  // In strict mode effects run twice: the attempt, only once.
  const launched = useRef(false);

  useEffect(() => {
    if (!offer.auto || launched.current) return;
    launched.current = true;
    openInApp(code);
  }, [offer.auto, code]);

  if (!offer.offer || dismissed) return null;

  return (
    <aside
      aria-label={t('invitePage.app.label')}
      className="flex flex-col gap-3 rounded-card bg-surface-raised px-4 py-3 shadow-raised"
    >
      <div className="flex items-center gap-3">
        <BrandMark className="size-8 shrink-0 rounded-ui shadow-none [&_svg]:size-4" />
        <p role="status" className="min-w-0 flex-1 text-sm text-secondary text-pretty">
          {attempted ? t('invitePage.app.opening') : t('invitePage.app.question')}
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          size="sm"
          onClick={() => {
            setAttempted(true);
            openInApp(code);
          }}
        >
          {t('invitePage.app.open')}
        </Button>
        {attempted ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setDismissed(true);
            }}
          >
            {t('invitePage.app.continue')}
          </Button>
        ) : null}
      </div>
    </aside>
  );
}
