/**
 * Voice in the interface: who is in each channel, the call bar and the mute and deafen
 * buttons.
 *
 * Who is in a channel comes from the gateway (instantly, for everyone); who is speaking,
 * from LiveKit, and it's only known while inside the same channel.
 */
import {
  liveProfile,
  selectUser,
  useLiveConversation,
  useGatewayStore,
  useMembers,
  useProfile,
} from '@klang/client/gateway-store';
import {
  SCREEN_SHARE_QUALITIES,
  Permission,
  qualityFits,
  pickScreenShareQuality,
  getEntitlements,
  canMoveTo,
  type PublicUser,
  type Server,
  type ServerChannel,
  type VoiceState,
} from '@klang/shared';
import {
  Avatar,
  Button,
  IconButton,
  LiveBadge,
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
  Tooltip,
  cn,
} from '@klang/ui';
import {
  AudioWaveform,
  Check,
  Lock,
  Maximize,
  Maximize2,
  MessageCircle,
  Minimize,
  Minimize2,
  Mic,
  MicOff,
  PhoneOff,
  UserRound,
  X,
} from '@klang/ui/icons';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  ChevronUp,
  Headphones,
  HeadphoneOff,
  MonitorOff,
  MonitorUp,
  PictureInPicture2,
  TriangleAlert,
  Video,
  VideoOff,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { formatterFor, useFormatter } from '../i18n/format.js';
import { useSellsPlans } from '../lib/instance.js';
import { useOpenProfile, type OpenProfile } from '../lib/profile-card.js';
import { can } from '../lib/servers.js';
import { useUpdateSettings } from '../lib/session.js';
import { readItem } from '../lib/stored-item.js';
import { usePlan } from '../lib/subscription.js';
import {
  moderateVoice,
  toggleCamera,
  toggleDeafen,
  unlockAudio,
  toggleMute,
  clearVoiceError,
  clearVoiceWarning,
  startScreenShare,
  stopScreenShare,
  chooseScreenQuality,
  joinVoice,
  screenTrack,
  watchScreen,
  setVolume,
  setScreenVolume,
  leaveVoice,
  useVoice,
  volumeOf,
  screenVolumeOf,
} from '../lib/voice.js';
import { MAX_VOLUME, NORMAL_VOLUME } from '../lib/volume.js';

import { ProfileDialog } from './profile-dialog.js';
import { QualityUpgradeDialog } from './subscription.js';
import { VoiceChatSidebar } from './voice-chat-sidebar.js';
import { CONNECTION_KEY, NetworkIndicator } from './voice-connection.js';
import { startVoiceDrag } from './voice-drag.js';
import { CallBarVoiceStatus } from './voice-status.js';
import { VolumeSlider } from './volume-slider.js';

const NOBODY: Readonly<Record<string, VoiceState>> = {};

/** A server's voice states, with a fine-grained selector: the rest doesn't repaint. */
function useServerVoiceStates(guildId: string): Readonly<Record<string, VoiceState>> {
  return useGatewayStore((state) => state.voiceStates[guildId] ?? NOBODY);
}

/** How many people are in a voice channel: for the row's "2/5". */
export function useVoiceOccupancy(guildId: string, channelId: string): number {
  const ofServer = useServerVoiceStates(guildId);
  return useMemo(
    () => Object.values(ofServer).filter((state) => state.channelId === channelId).length,
    [ofServer, channelId],
  );
}

/** Since when there are people in a voice channel, or null if it's empty. */
export function useVoiceChannelSince(guildId: string, channelId: string): string | null {
  const ofServer = useServerVoiceStates(guildId);
  return useMemo(
    () =>
      Object.values(ofServer)
        .filter((state) => state.channelId === channelId)
        .map((state) => state.channelSince)
        .filter(Boolean)
        .sort()[0] ?? null,
    [ofServer, channelId],
  );
}

function duration(sinceMs: number): string {
  const total = Math.max(0, Math.floor((Date.now() - sinceMs) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return hours > 0
    ? `${String(hours)}:${String(minutes).padStart(2, '0')}:${seconds}`
    : `${String(minutes)}:${seconds}`;
}

/**
 * How long the room has had people in it. Only it repaints, once per second: the rest of
 * the list doesn't notice.
 */
export function RoomTimer({ since }: { readonly since: string }) {
  const { t } = useTranslation('voice');
  const start = Date.parse(since);
  const [text, setText] = useState(() => duration(start));
  useEffect(() => {
    const clock = setInterval(() => {
      setText(duration(start));
    }, 1000);
    return () => {
      clearInterval(clock);
    };
  }, [start]);
  return (
    <span
      data-tabular
      aria-label={t('room.activeFor', { duration: text })}
      className="shrink-0 font-mono text-2xs text-online"
    >
      {text}
    </span>
  );
}

/**
 * A person's volume, in the menu that opens when clicking them: their voice's or, with
 * `screen`, their screen's sound, which go separately (lowering who talks doesn't lower their
 * video, nor the other way round).
 */
function VolumeControl({
  userId,
  name,
  screen = false,
}: {
  readonly userId: string;
  readonly name: string;
  readonly screen?: boolean;
}) {
  const { t } = useTranslation('voice');
  const [value, setValue] = useState(() => (screen ? screenVolumeOf(userId) : volumeOf(userId)));
  // Where you can't go past 100 % (docs/05), what really plays is shown.
  const max = useVoice((s) => (s.boostAvailable ? MAX_VOLUME : NORMAL_VOLUME));
  const id = `${screen ? 'screen-volume' : 'volume'}-${userId}`;
  return (
    <div className="flex flex-col gap-2 px-2 pb-2 pt-1">
      <label htmlFor={id} className="flex justify-between text-xs text-muted">
        <span>{screen ? t('viewer.volume') : t('volume.from', { name })}</span>
        <span data-tabular>{t('volume.percentage', { value: Math.min(value, max) })}</span>
      </label>
      <VolumeSlider
        id={id}
        value={value}
        onChange={(next) => {
          setValue(next);
          if (screen) setScreenVolume(userId, next);
          else setVolume(userId, next);
        }}
      />
    </div>
  );
}

/**
 * Someone's volume in their menu, with the item that silences it (or brings it back): their
 * voice ("Mute for me") or, with `screen`, the sound of the screen they share. Only for
 * someone I hear: in my channel or call, and not me.
 */
export function VoiceVolumeItems({
  userId,
  name,
  screen = false,
}: {
  readonly userId: string;
  readonly name: string;
  readonly screen?: boolean;
}) {
  const { t } = useTranslation('voice');
  const silenced = (screen ? screenVolumeOf(userId) : volumeOf(userId)) === 0;
  const set = screen ? setScreenVolume : setVolume;
  return (
    <>
      <VolumeControl userId={userId} name={name} screen={screen} />
      <MenuItem
        onSelect={() => {
          set(userId, silenced ? 100 : 0);
        }}
      >
        {silenced ? <Volume2 aria-hidden="true" /> : <VolumeX aria-hidden="true" />}
        {screen
          ? silenced
            ? t('viewer.enableAudio')
            : t('viewer.mute')
          : silenced
            ? t('participant.unmuteForMe')
            : t('participant.muteForMe')}
      </MenuItem>
    </>
  );
}

/**
 * How someone is in voice: muted, deafened (by themselves or by a moderator), silenced for
 * you, still without their key. They say how it is, they're not buttons: still even if what
 * holds them is (docs/08). The same in a voice channel's list and on a call's tile.
 */
export function VoiceStateIcons({
  state,
  mutedForMe,
  encrypting = false,
  overVideo = false,
}: {
  readonly state: VoiceState;
  /** I've set their volume to 0 (only meaningful if I'm in their channel and it's not me). */
  readonly mutedForMe: boolean;
  readonly encrypting?: boolean;
  /** On a call's tile: over an image, on the dark label, smaller and in white. */
  readonly overVideo?: boolean;
}) {
  const { t } = useTranslation('voice');
  const muted = state.selfMute || state.mute;
  const deafened = state.selfDeaf || state.deaf;
  const size = overVideo ? 'size-3' : 'size-3.5';
  // Over the image the tokens of the theme don't read (a light theme's grey on black): white
  // dimmed for what the person did, the bright red for what a moderator did.
  const own = overVideo ? 'text-white/80' : 'text-muted';
  const forced = overVideo ? 'text-danger' : 'text-danger-text';
  return (
    <span
      data-still-icons
      className={cn('flex shrink-0 items-center empty:hidden', overVideo ? 'gap-1' : 'gap-2')}
    >
      {encrypting ? (
        <Lock
          aria-label={t('participant.encrypting')}
          className={cn(size, 'shrink-0 animate-pulse text-warning')}
        />
      ) : null}
      {mutedForMe ? (
        <VolumeX
          aria-label={t('participant.mutedForYou')}
          className={cn(size, 'shrink-0', forced)}
        />
      ) : null}
      {state.deaf ? (
        <HeadphoneOff
          aria-label={t('participant.deafenedByModerator')}
          className={cn(size, 'shrink-0', forced)}
        />
      ) : deafened ? (
        <HeadphoneOff
          aria-label={t('participant.deafened')}
          className={cn(size, 'shrink-0', own)}
        />
      ) : state.mute ? (
        <MicOff
          aria-label={t('participant.mutedByModerator')}
          className={cn(size, 'shrink-0', forced)}
        />
      ) : muted ? (
        <MicOff aria-label={t('participant.muted')} className={cn(size, 'shrink-0', own)} />
      ) : null}
    </span>
  );
}

/**
 * What a person's menu has in voice, before any moderation: whose it is, their profile and,
 * if I hear them, their volume and "Mute for me". In a voice channel's list; a call's
 * tile opens the whole person's menu instead, with `VoiceVolumeItems` on top.
 */
function VoicePersonMenuItems({
  user,
  name,
  isMe,
  canHearThem,
  onViewProfile,
}: {
  readonly user: PublicUser;
  readonly name: string;
  readonly isMe: boolean;
  /** Whether I'm in the same channel or call: only then does their volume make sense. */
  readonly canHearThem: boolean;
  readonly onViewProfile: OpenProfile;
}) {
  const { t } = useTranslation('voice');
  return (
    <>
      <MenuLabel>{name}</MenuLabel>
      <MenuItem
        onSelect={() => {
          onViewProfile(user);
        }}
      >
        <UserRound aria-hidden="true" />
        {t('participant.viewProfile')}
      </MenuItem>
      {canHearThem && !isMe ? (
        <>
          <MenuSeparator />
          <VoiceVolumeItems userId={user.id} name={name} />
        </>
      ) : null}
    </>
  );
}

/** A person inside a voice channel. */
function ParticipantRow({
  state,
  nickname,
  serverAvatar,
  speaking,
  isMe,
  canHearThem,
  onViewProfile,
  onViewScreen,
  moderation,
}: {
  readonly state: VoiceState;
  /** Their nickname in the server, if any: it wins over their name. */
  readonly nickname: string | null;
  /** Their own avatar in the server (P3), if any: it wins over their usual one. */
  readonly serverAvatar: string | null;
  readonly speaking: boolean;
  readonly isMe: boolean;
  /** Whether I'm in the same channel: only then does their volume make sense. */
  readonly canHearThem: boolean;
  readonly onViewProfile: OpenProfile;
  readonly onViewScreen: (userId: string) => void;
  /** What I can do to them as a moderator in this channel (the server checks it again). */
  readonly moderation: Moderation | null;
}) {
  const { t } = useTranslation('voice');
  const [options, setOptions] = useState(false);
  // With their current profile: the voice state's copy is from when they joined.
  const person = useProfile(state.user);
  const name = nickname ?? person.displayName;
  const silencedForMe = volumeOf(state.userId) === 0;
  // I don't have their encryption key yet (or decrypting fails): they can't be heard (docs/05).
  const encrypting = useVoice((s) => canHearThem && !isMe && s.peersWithoutKey.has(state.userId));
  // Whoever can be moved to another channel, also by dragging them (voice-drag.ts).
  const origin =
    moderation?.move && moderation.channels.length > 0 && !isMe
      ? { guildId: moderation.guildId, userId: state.userId, fromChannelId: state.channelId }
      : null;

  return (
    <li data-speaking={speaking ? 'yes' : undefined} className="flex items-center gap-1">
      <Menu open={options} onOpenChange={setOptions}>
        <MenuTrigger asChild>
          <button
            type="button"
            aria-label={t('participant.viewProfileAndOptions', { name })}
            data-draggable={origin ? '' : undefined}
            // Left click, profile; right, options. The menu doesn't open on press (what the
            // trigger would do), only with the right click or the menu key.
            // Dragging, if I can move them, takes them to another channel (voice-drag.ts).
            onPointerDown={(event) => {
              event.preventDefault();
              startVoiceDrag(origin, event);
            }}
            onClick={(event) => {
              onViewProfile(state.user, event.currentTarget);
            }}
            onContextMenu={(event) => {
              event.preventDefault();
              setOptions(true);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                onViewProfile(state.user);
              } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                event.preventDefault();
                setOptions(true);
              }
            }}
            className="flex h-7 w-full items-center gap-2 rounded-ui px-1.5 text-left outline-none transition-colors duration-150 ease-out hover:bg-surface-raised focus-visible:outline-2 focus-visible:outline-accent-hover data-[state=open]:bg-surface-raised"
          >
            {/*
              The ring goes on top of the avatar and inside, right on its edge: outside and
              with a gap it came out as a circle bigger than the photo. The container is flex
              so it measures what the avatar does (inline it took the text line's height).
            */}
            <span className="relative flex shrink-0 rounded-full">
              <Avatar
                size="xs"
                name={person.displayName}
                src={serverAvatar ?? person.avatarUrl}
                accentColor={person.accentColor}
              />
              <span
                aria-hidden="true"
                className={cn(
                  'pointer-events-none absolute inset-0 rounded-full ring-2 ring-inset transition-[box-shadow] duration-75',
                  speaking ? 'ring-online' : 'ring-transparent',
                )}
              />
            </span>
            <span
              className={cn(
                'min-w-0 flex-1 truncate text-sm',
                speaking ? 'text-primary' : 'text-secondary',
              )}
            >
              {name}
            </span>
            <VoiceStateIcons
              state={state}
              encrypting={encrypting}
              mutedForMe={canHearThem && silencedForMe && !isMe}
            />
          </button>
        </MenuTrigger>
        <MenuContent align="start" side="right">
          <VoicePersonMenuItems
            user={state.user}
            name={name}
            isMe={isMe}
            canHearThem={canHearThem}
            onViewProfile={onViewProfile}
          />
          {moderation && !isMe ? <ModeratorActions state={state} moderation={moderation} /> : null}
        </MenuContent>
      </Menu>
      {state.selfStream ? (
        <LiveBadge
          label={t('participant.watchScreenOf', { name })}
          onClick={() => {
            onViewScreen(state.userId);
          }}
          className="mr-1"
        >
          {t('participant.live')}
        </LiveBadge>
      ) : null}
    </li>
  );
}

interface Moderation {
  readonly guildId: string;
  readonly mute: boolean;
  readonly deafen: boolean;
  readonly move: boolean;
  /** The other voice channels I can move people to. */
  readonly channels: readonly { readonly id: string; readonly name: string }[];
}

/** What a moderator can do with someone in voice: mute, deafen, move, disconnect. */
function ModeratorActions({
  state,
  moderation,
}: {
  readonly state: VoiceState;
  readonly moderation: Moderation;
}) {
  const { t } = useTranslation('voice');
  const { guildId } = moderation;
  const change = (patch: { mute?: boolean; deaf?: boolean; channelId?: string | null }) => {
    void moderateVoice(guildId, state.userId, patch);
  };
  return (
    <>
      <MenuSeparator />
      <MenuLabel>{t('moderation.title')}</MenuLabel>
      {moderation.mute ? (
        <MenuItem
          onSelect={() => {
            change({ mute: !state.mute });
          }}
        >
          {state.mute ? <Mic aria-hidden="true" /> : <MicOff aria-hidden="true" />}
          {state.mute ? t('moderation.serverUnmute') : t('moderation.mute')}
        </MenuItem>
      ) : null}
      {moderation.deafen ? (
        <MenuItem
          onSelect={() => {
            change({ deaf: !state.deaf });
          }}
        >
          {state.deaf ? <Headphones aria-hidden="true" /> : <HeadphoneOff aria-hidden="true" />}
          {state.deaf ? t('moderation.serverUndeafen') : t('moderation.deafen')}
        </MenuItem>
      ) : null}
      {moderation.move && moderation.channels.length > 0 ? (
        <>
          <MenuSeparator />
          <MenuLabel>{t('moderation.moveTo')}</MenuLabel>
          <p className="px-2 pb-1 text-xs text-muted">{t('moderation.dragHint')}</p>
          {moderation.channels.map((channel) => (
            <MenuItem
              key={channel.id}
              onSelect={() => {
                change({ channelId: channel.id });
              }}
            >
              <Volume2 aria-hidden="true" />
              {channel.name}
            </MenuItem>
          ))}
        </>
      ) : null}
      {moderation.move ? (
        <>
          <MenuSeparator />
          <MenuItem
            danger
            onSelect={() => {
              change({ channelId: null });
            }}
          >
            <PhoneOff aria-hidden="true" />
            {t('moderation.disconnect')}
          </MenuItem>
        </>
      ) : null}
    </>
  );
}

/**
 * The people in a voice channel, below its row in the list. Clicking someone opens their
 * profile (with their roles here); the right click, their options.
 */
export function VoiceParticipants({
  server,
  channel,
}: {
  readonly server: Server;
  readonly channel: ServerChannel;
}) {
  const ofServer = useServerVoiceStates(server.id);
  const members = useMembers(server.id);
  const me = useGatewayStore(selectUser);
  const speaking = useVoice((state) => state.speaking);
  const myChannel = useVoice((state) => (state.connection === 'out' ? null : state.channelId));
  const [profile, setProfile] = useState<PublicUser | null>(null);
  const viewProfile = useOpenProfile(setProfile, server.id);
  const { t } = useTranslation('voice');
  // Only the language: the whole format is a new object on every paint.
  const { language } = useFormatter();

  const inside = useMemo(() => {
    const { compare } = formatterFor(language);
    return Object.values(ofServer)
      .filter((state) => state.channelId === channel.id)
      .map((state) => {
        const member = members[state.userId];
        const nickname = member?.nickname ?? null;
        return {
          state,
          nickname,
          // Their own avatar in this server (P3), if their member is loaded.
          serverAvatar: member?.avatarUrl ?? null,
          name: nickname ?? liveProfile(state.user).displayName,
        };
      })
      .sort((a, b) => compare(a.name, b.name));
  }, [ofServer, members, channel.id, language]);

  if (inside.length === 0) return null;

  // What I can do as a moderator here; the server checks it again, with the hierarchy,
  // which can't be seen from here.
  const permissions = channel.permissions;
  const moderation: Moderation | null =
    can(permissions, Permission.MUTE_MEMBERS) ||
    can(permissions, Permission.DEAFEN_MEMBERS) ||
    can(permissions, Permission.MOVE_MEMBERS)
      ? {
          guildId: server.id,
          mute: can(permissions, Permission.MUTE_MEMBERS),
          deafen: can(permissions, Permission.DEAFEN_MEMBERS),
          move: can(permissions, Permission.MOVE_MEMBERS),
          channels: server.channels
            .filter(
              (c) => c.type === 'voice' && c.id !== channel.id && canMoveTo(BigInt(c.permissions)),
            )
            .map((c) => ({ id: c.id, name: c.name })),
        }
      : null;

  return (
    <>
      <ul
        aria-label={t('room.inChannel', { channel: channel.name })}
        // They hang from the channel with a vertical guide below its icon: they read as
        // what's inside that channel and not as more channels in the list.
        className="mb-1.5 ml-[17px] mt-0.5 flex flex-col gap-0.5 border-l border-line pl-2"
        // What's pressed here (and in the menus that come out of here, which also bubble in
        // React) can't reach the channel's row: otherwise, whoever can reorder dragged the
        // channel when moving someone's volume.
        onPointerDown={(event) => {
          event.stopPropagation();
        }}
      >
        {inside.map(({ state, nickname, serverAvatar }) => (
          <ParticipantRow
            key={state.userId}
            state={state}
            nickname={nickname}
            serverAvatar={serverAvatar}
            speaking={speaking.has(state.userId) && !state.selfMute && !state.mute}
            isMe={state.userId === me?.id}
            canHearThem={myChannel === channel.id}
            onViewProfile={viewProfile}
            moderation={moderation}
            onViewScreen={(id) => {
              // To watch a screen you have to be in the channel, like in Discord.
              void (async () => {
                if (myChannel !== channel.id) await joinVoice(server.id, channel.id, server.tier);
                watchScreen(id);
              })();
            }}
          />
        ))}
      </ul>
      <ProfileDialog
        user={profile}
        server={server}
        onClose={() => {
          setProfile(null);
        }}
      />
    </>
  );
}

const WHERE_YOU_ARE =
  'block truncate rounded-sm text-xs text-muted outline-none hover:text-secondary hover:underline focus-visible:outline-2 focus-visible:outline-accent-hover';

/**
 * The ongoing call, above your card: where you are and the hang-up button. If joining
 * failed, the reason, which can be dismissed.
 */
export function VoiceBar() {
  const { t } = useTranslation('voice');
  const {
    connection,
    guildId,
    channelId,
    error,
    warnings,
    needsReload: reload,
    audioBlocked: soundBlocked,
  } = useVoice();
  const server = useGatewayStore((state) => state.servers.find((s) => s.id === guildId));
  const channel = server?.channels.find((c) => c.id === channelId);
  // In a DM or group, the call is named like the conversation.
  const conversation = useLiveConversation(
    useGatewayStore(
      (state) => state.privateChannels.find((c) => c.channelId === channelId) ?? null,
    ),
  );
  const callName = conversation
    ? (conversation.name ?? conversation.recipients.map((p) => p.displayName).join(', '))
    : null;

  if (connection === 'out') {
    if (!error) return null;
    return (
      <div
        role="alert"
        className="flex items-start gap-2 border-b border-line px-2.5 py-2 text-sm text-danger-text"
      >
        <p className="min-w-0 flex-1">{error}</p>
        {/* A tab from before a version that requires it (docs/05): reloading fixes it. */}
        {reload ? (
          <Button
            size="sm"
            onClick={() => {
              window.location.reload();
            }}
          >
            {t('sidebar.reload')}
          </Button>
        ) : null}
        <IconButton
          tooltip={false}
          label={t('sidebar.dismiss')}
          size="xs"
          onClick={clearVoiceError}
        >
          <X aria-hidden="true" />
        </IconButton>
      </div>
    );
  }

  const connected = connection === 'connected';
  const callLabel = callName === null ? null : t('sidebar.callWith', { name: callName });
  const channelLabel = server && channel ? `${channel.name} / ${server.name}` : null;
  const place =
    callLabel !== null && channelId !== null
      ? {
          label: callLabel,
          link: (
            <Link to="/messages/$channelId" params={{ channelId }} className={WHERE_YOU_ARE}>
              {callLabel}
            </Link>
          ),
        }
      : server && channel && channelLabel !== null
        ? {
            label: channelLabel,
            link: (
              <Link
                to="/servers/$guildId/$channelId"
                params={{ guildId: server.id, channelId: channel.id }}
                className={WHERE_YOU_ARE}
              >
                {channelLabel}
              </Link>
            ),
          }
        : null;
  return (
    <>
      {/* What went wrong in the middle of a call (the microphone, the screen limit…):
          visible and with its reason, not hidden in an icon. */}
      {error ? (
        <div
          role="alert"
          data-tone="error"
          className="flex items-start gap-2 border-b border-line px-2.5 py-2 text-sm text-danger-text"
        >
          <p className="min-w-0 flex-1">{error}</p>
          <IconButton
            tooltip={false}
            label={t('sidebar.dismiss')}
            size="xs"
            onClick={clearVoiceError}
          >
            <X aria-hidden="true" />
          </IconButton>
        </div>
      ) : null}
      {/* What is about to go wrong (your screen or camera above your plan, before it's
          withdrawn), in amber like what goes wrong in the voice, with its triangle: shape
          and colour. Red only once it has been withdrawn, which replaces it (docs/08). */}
      {(['screen', 'camera'] as const).map((source) => {
        const warning = warnings[source];
        return warning ? (
          <div
            key={source}
            role="alert"
            data-tone="warning"
            className="flex items-start gap-2 border-b border-line px-2.5 py-2 text-sm text-warning"
          >
            <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
            <p className="min-w-0 flex-1">{warning}</p>
            <IconButton
              tooltip={false}
              label={t('sidebar.dismiss')}
              size="xs"
              onClick={() => {
                clearVoiceWarning(source);
              }}
            >
              <X aria-hidden="true" />
            </IconButton>
          </div>
        ) : null;
      })}
      {soundBlocked ? (
        <div className="flex items-center gap-2 border-b border-line px-2.5 py-2">
          <p className="min-w-0 flex-1 text-sm text-secondary">{t('sidebar.audioPaused')}</p>
          <Button size="sm" onClick={unlockAudio}>
            {t('sidebar.enableAudio')}
          </Button>
        </div>
      ) : null}
      {/* Tight on purpose: with the camera in a call there are four buttons and the sidebar
          is 320 px. No gap before the buttons (each one already has air around its icon), and
          the longest status (Russian and Turkish "reconnecting", 125-126 px) still fits. */}
      <div className="flex items-center gap-1 border-b border-line px-2 py-2">
        {/* The ping on hover and, when clicked, the network panel. */}
        <NetworkIndicator connection={connection} />
        <div className="min-w-0 flex-1 leading-tight" aria-live="polite">
          {/* One line, always: with the camera in a call there are four buttons, and the
              status broke in two ("Voice / connected"). */}
          <p
            className={cn(
              'truncate text-sm font-semibold',
              connected ? 'text-online' : 'text-secondary',
            )}
          >
            {t(`sidebar.connection.${CONNECTION_KEY[connection]}`)}
          </p>
          {/* Where you are, and clicking it takes you there: to the voice channel's chat or to
              the conversation. Cut to fit, and whole on hover, as in Discord. */}
          {place !== null ? (
            <Tooltip label={place.label} side="top">
              {place.link}
            </Tooltip>
          ) : (
            <p className="truncate text-xs text-muted">{t('sidebar.voiceChannel')}</p>
          )}
        </div>
        {/* Side by side, without a gap: the room goes to the text. Each hit area stays 44 px
            tall but only as wide as its button, so one never covers the one next to it. */}
        <div className="-ml-1 flex shrink-0 items-center [&_button]:after:w-full">
          {conversation ? <CameraButton /> : null}
          <ScreenShareButton />
          <NoiseButton />
          <IconButton label={t('sidebar.logOut')} size="sm" animation="tilt" onClick={leaveVoice}>
            <PhoneOff aria-hidden="true" />
          </IconButton>
        </div>
      </div>
      {/* The channel's status (docs/05): in a server one, where the call is shown. */}
      {server && channel?.type === 'voice' ? (
        <CallBarVoiceStatus guildId={server.id} channel={channel} />
      ) : null}
    </>
  );
}

/** Mute and deafen: always on your card, whether you're in a call or not. */
export function VoiceButtons() {
  const { t } = useTranslation('voice');
  const muted = useVoice((state) => state.muted);
  const deafened = useVoice((state) => state.deafened);
  const keyHeld = useVoice((state) => state.pttPressed);
  const pushToTalk = useGatewayStore((state) => state.settings?.pttEnabled ?? false);
  // Whatever a moderator has set on me wins: it's said, and the button doesn't undo it.
  const guildId = useVoice((state) => (state.connection === 'out' ? null : state.guildId));
  const myState = (state: ReturnType<typeof useGatewayStore.getState>) => {
    const me = state.user?.id;
    return guildId === null || me === undefined ? undefined : state.voiceStates[guildId]?.[me];
  };
  const moderated = {
    mute: useGatewayStore((state) => myState(state)?.mute ?? false),
    deaf: useGatewayStore((state) => myState(state)?.deaf ?? false),
  };
  const micClosed = muted || deafened;

  return (
    <>
      {moderated.mute ? (
        <IconButton
          label={t('buttons.mutedByModerator')}
          size="sm"
          aria-disabled="true"
          className="cursor-not-allowed text-danger-text hover:bg-transparent"
        >
          <MicOff aria-hidden="true" />
        </IconButton>
      ) : (
        <IconButton
          label={micClosed ? t('buttons.unmute') : t('buttons.mute')}
          animation="jolt"
          aria-pressed={micClosed}
          size="sm"
          onClick={toggleMute}
          className={cn(micClosed && 'text-danger-text', keyHeld && 'text-online')}
        >
          {micClosed ? <MicOff aria-hidden="true" /> : <Mic aria-hidden="true" />}
        </IconButton>
      )}
      {moderated.deaf ? <span className="sr-only">{t('buttons.deafenedByModerator')}</span> : null}
      <IconButton
        label={deafened ? t('buttons.unmuteForMe') : t('buttons.deafen')}
        animation="jolt"
        aria-pressed={deafened}
        size="sm"
        onClick={toggleDeafen}
        className={cn((deafened || moderated.deaf) && 'text-danger-text')}
      >
        {deafened || moderated.deaf ? (
          <HeadphoneOff aria-hidden="true" />
        ) : (
          <Headphones aria-hidden="true" />
        )}
      </IconButton>
      {pushToTalk ? <span className="sr-only">{t('buttons.pushToTalkOn')}</span> : null}
    </>
  );
}

/**
 * Noise suppression, at hand in the call. It shows the **real** state of the filter on the
 * published track, not the setting: if RNNoise couldn't load, it shows here.
 */
function NoiseButton() {
  const { t } = useTranslation('voice');
  const filter = useVoice((state) => state.filter);
  const requested = useGatewayStore((state) => state.settings?.noiseSuppression ?? true);
  const save = useUpdateSettings();
  const label = filter ? t('buttons.noiseSuppression.enabled') : t('buttons.noiseSuppression.off');

  return (
    <IconButton
      animation="beat"
      label={label}
      aria-pressed={filter !== null}
      data-suppression={filter ?? 'none'}
      size="sm"
      onClick={() => {
        save.mutate({ noiseSuppression: !requested });
      }}
      className={cn(filter && 'text-accent-text')}
    >
      <AudioWaveform aria-hidden="true" />
    </IconButton>
  );
}

/** Turn the camera on or off. */
export function CameraButton({ size = 'sm' }: { readonly size?: 'sm' | 'md' }) {
  const { t } = useTranslation('voice');
  const camera = useVoice((state) => state.cameraOn);
  return (
    <IconButton
      label={camera ? t('buttons.cameraOff') : t('buttons.cameraOn')}
      aria-pressed={camera}
      size={size}
      onClick={() => {
        void toggleCamera();
      }}
      className={cn(camera && 'text-online')}
    >
      {/* The icon says what it does when pressed (on, turn it off); the green says it's on. */}
      {camera ? <VideoOff aria-hidden="true" /> : <Video aria-hidden="true" />}
    </IconButton>
  );
}

/**
 * Share the screen, or stop doing it. Only if the channel lets you (SCREEN_SHARE); in a DM
 * or group you always can (their permissions are fixed, docs/04).
 */
export function ScreenShareButton() {
  const { t } = useTranslation('voice');
  const sharing = useVoice((state) => state.sharing);
  const guildId = useVoice((state) => state.guildId);
  const channelId = useVoice((state) => state.channelId);
  const canShare = useGatewayStore((state) => {
    if (state.privateChannels.some((c) => c.channelId === channelId)) return true;
    const permissions = state.servers
      .find((s) => s.id === guildId)
      ?.channels.find((c) => c.id === channelId)?.permissions;
    return permissions !== undefined && can(permissions, Permission.SCREEN_SHARE);
  });
  if (!canShare) return null;

  const label = sharing ? t('buttons.stopSharing') : t('buttons.screenShare');
  return (
    <span className="inline-flex items-center">
      <IconButton
        animation="rise"
        label={label}
        aria-pressed={sharing}
        size="sm"
        onClick={() => {
          void (sharing ? stopScreenShare() : startScreenShare());
        }}
        className={cn(sharing && 'text-online')}
      >
        {sharing ? <MonitorOff aria-hidden="true" /> : <MonitorUp aria-hidden="true" />}
      </IconButton>
      <ScreenQuality />
    </span>
  );
}

/**
 * Your screen's quality, in a menu next to the button: it's chosen before or while sharing.
 * What the plan doesn't allow shows with a padlock and leads to upgrading (your account or,
 * in a server, the server), without blocking anything that is allowed.
 */
function ScreenQuality() {
  const { t } = useTranslation('voice');
  const chosen = useVoice((state) => state.chosenQuality);
  const current = useVoice((state) => state.currentQuality);
  const guildId = useVoice((state) => state.guildId);
  const plan = usePlan();
  const server = useGatewayStore((state) =>
    guildId === null ? null : (state.servers.find((s) => s.id === guildId) ?? null),
  );
  const [locked, setLocked] = useState<(typeof SCREEN_SHARE_QUALITIES)[number] | null>(null);
  const [upgrading, setUpgrading] = useState(false);
  // Where nothing is sold (a self-hosted install, docs/14), what's above the install's limit
  // isn't offered: there's no plan that unlocks it.
  const billing = useSellsPlans();

  const max = getEntitlements(server, plan).maxScreenShareQuality;
  const inUse = current ?? pickScreenShareQuality(chosen, max);

  return (
    <>
      <Menu>
        <MenuTrigger asChild>
          {/* Narrow and without IconButton's enlarged touch area: that area covered the
              centre of the share button and the click opened this menu. */}
          <button
            type="button"
            aria-label={t('quality.title')}
            className="flex h-8 w-4 items-center justify-center rounded-ui text-muted outline-none transition-colors duration-150 ease-out hover:bg-surface-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-accent-hover data-[state=open]:text-primary"
          >
            <ChevronUp aria-hidden="true" className="size-3.5" />
          </button>
        </MenuTrigger>
        <MenuContent side="top" align="center">
          <MenuLabel>{t('quality.title')}</MenuLabel>
          {SCREEN_SHARE_QUALITIES.map((option) => {
            const fits = qualityFits(option.quality, max);
            if (!fits && !billing) return null;
            const checked =
              fits && option.quality.height === inUse.height && option.quality.fps === inUse.fps;
            return (
              <MenuItem
                key={option.id}
                onSelect={() => {
                  if (fits) void chooseScreenQuality(option.id);
                  else {
                    setLocked(option);
                    setUpgrading(true);
                  }
                }}
              >
                <span className="flex-1">
                  {t('quality.name', { height: option.quality.height, fps: option.quality.fps })}
                </span>
                <span data-still-icons className="contents">
                  {checked ? <Check aria-label={t('quality.inUse')} /> : null}
                  {fits ? null : <Lock aria-label={t('quality.needsUpgrade')} />}
                </span>
              </MenuItem>
            );
          })}
        </MenuContent>
      </Menu>
      {upgrading ? (
        <QualityUpgradeDialog
          quality={locked}
          server={server}
          onClose={() => {
            setUpgrading(false);
            setLocked(null);
          }}
        />
      ) : null}
    </>
  );
}

/** Stored in localStorage (`klang:voice:corner`). */
type Corner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';

/** Where the small window sticks. The bottom ones leave room for the message box. */
const CORNERS: Record<Corner, string> = {
  'top-left': 'left-4 top-16',
  'top-right': 'right-4 top-16',
  'bottom-left': 'bottom-24 left-4',
  'bottom-right': 'bottom-24 right-4',
};

function savedCorner(): Corner {
  try {
    const saved = readItem(localStorage, 'klang:voice:corner');
    return saved !== null && Object.hasOwn(CORNERS, saved) ? (saved as Corner) : 'top-right';
  } catch {
    return 'top-right';
  }
}

function saveCorner(corner: Corner): void {
  try {
    localStorage.setItem('klang:voice:corner', corner);
  } catch {
    // It's forgotten on reload. Nothing more.
  }
}

/**
 * The volume of a screen's sound, separate from the voice of whoever shares it. Over the
 * image: in the screen viewer's bar and in the controls of an enlarged screen in a call.
 */
export function ScreenVolume({ userId }: { readonly userId: string }) {
  const { t } = useTranslation('voice');
  const [value, setValue] = useState(() => screenVolumeOf(userId));
  const silent = value === 0;
  return (
    <div className="flex items-center gap-1.5">
      <IconButton
        label={silent ? t('viewer.enableAudio') : t('viewer.mute')}
        size="sm"
        className="text-white/80 hover:bg-white/10 hover:text-white"
        onClick={() => {
          const next = silent ? 100 : 0;
          setValue(next);
          setScreenVolume(userId, next);
        }}
      >
        {silent ? <VolumeX aria-hidden="true" /> : <Volume2 aria-hidden="true" />}
      </IconButton>
      <VolumeSlider
        label={t('viewer.volume')}
        value={value}
        onChange={(next) => {
          setValue(next);
          setScreenVolume(userId, next);
        }}
        onDark
        // Up to 500 %, somewhat wider than when it went up to 100: so each step is noticeable.
        className="w-32"
      />
    </div>
  );
}

/**
 * Someone's screen. Large it takes the main panel; minimized it stays in a small window in
 * the corner and you can keep chatting (also in DMs: it lives in the frame, not in the page).
 * It also goes fullscreen or to a floating system window (Picture-in-Picture), even outside
 * the tab.
 *
 * Large, and in a server voice channel, it carries that channel's chat on its right
 * (docs/05, text in voice channels): you watch the screen and write at the same time.
 *
 * The `<video>` is always the same one: switching mode doesn't unmount it or flicker.
 */
export function ScreenShareViewer() {
  const { t } = useTranslation('voice');
  // With the call panel in view, the screen is shown inside it.
  const inPanel = useVoice(
    (state) => state.callPanelChannel !== null && state.callPanelChannel === state.channelId,
  );
  const watching = useVoice((state) => (inPanel ? null : state.watching));
  // It re-attaches every time a screen arrives or leaves.
  const version = useVoice((state) => state.screensVersion);
  const guildId = useVoice((state) => state.guildId);
  const channelId = useVoice((state) => state.channelId);
  const chatInViewer = useVoice((state) => state.chatInViewer);
  // The chat only exists in a server voice channel: in a DM or a group, the conversation is
  // already below the call panel.
  const withChat = useGatewayStore(
    (state) =>
      state.servers
        .find((server) => server.id === guildId)
        ?.channels.some((channel) => channel.id === channelId && channel.type === 'voice') ?? false,
  );
  const navigate = useNavigate();
  const name = useGatewayStore((state) =>
    guildId !== null && watching !== null
      ? (state.members[guildId]?.[watching]?.nickname ??
        state.profiles[watching]?.displayName ??
        state.voiceStates[guildId]?.[watching]?.user.displayName ??
        '')
      : '',
  );
  const frame = useRef<HTMLDivElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [loading, setLoading] = useState(true);
  const [mini, setMini] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [floating, setFloating] = useState(false);
  const [corner, setCorner] = useState<Corner>(savedCorner);
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const me = useGatewayStore((state) => state.user?.id);
  const isMine = watching === me;

  /**
   * The small window can be dragged and, when released, it sticks to the panel's nearest
   * corner: it can be taken to any edge without being left halfway covering something.
   */
  const startDrag = (start: ReactPointerEvent<HTMLDivElement>): void => {
    if ((start.target as HTMLElement).closest('button')) return;
    const panel = frame.current?.parentElement;
    if (!panel) return;
    const origin = { x: start.clientX, y: start.clientY };
    let moved = false;
    const move = (event: PointerEvent): void => {
      const x = event.clientX - origin.x;
      const y = event.clientY - origin.y;
      if (!moved && Math.hypot(x, y) < 4) return;
      moved = true;
      setDrag({ x, y });
    };
    const release = (event: PointerEvent): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', release);
      setDrag(null);
      if (!moved) return;
      const box = panel.getBoundingClientRect();
      const next: Corner = `${event.clientY < box.top + box.height / 2 ? 'top' : 'bottom'}-${event.clientX < box.left + box.width / 2 ? 'left' : 'right'}`;
      setCorner(next);
      saveCorner(next);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', release);
  };

  useEffect(() => {
    const element = video.current;
    if (watching === null || !element) return;
    const track = screenTrack(watching);
    setLoading(!track);
    if (!track) return;
    track.attach(element);
    return () => {
      track.detach(element);
    };
  }, [watching, version]);

  // The fullscreen state is also changed by Escape: it's listened to, not assumed.
  useEffect(() => {
    const onChange = (): void => {
      setFullscreen(
        document.fullscreenElement !== null && document.fullscreenElement === frame.current,
      );
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
    };
  }, []);

  // The floating window also opens and closes from the system (React doesn't bring these
  // events): they're listened to on the <video> itself.
  useEffect(() => {
    const element = video.current;
    if (!element) return;
    const enter = (): void => {
      setFloating(true);
    };
    const leave = (): void => {
      setFloating(false);
    };
    element.addEventListener('enterpictureinpicture', enter);
    element.addEventListener('leavepictureinpicture', leave);
    return () => {
      element.removeEventListener('enterpictureinpicture', enter);
      element.removeEventListener('leavepictureinpicture', leave);
    };
  }, [watching]);

  // When you stop watching, everything goes back to its place for next time.
  useEffect(() => {
    if (watching !== null) return;
    setMini(false);
    if (document.pictureInPictureElement) void document.exitPictureInPicture();
  }, [watching]);

  // Large it covers the page: what's below is taken out of focus and keyboard (layout.tsx).
  const covers = watching !== null && !mini;
  useEffect(() => {
    if (!covers) return;
    useVoice.setState({ viewerCovers: true });
    return () => {
      useVoice.setState({ viewerCovers: false });
    };
  }, [covers]);

  if (watching === null) return null;

  const close = (): void => {
    if (document.fullscreenElement) void document.exitFullscreen();
    watchScreen(null);
  };
  const toggleFullscreen = (): void => {
    if (fullscreen) void document.exitFullscreen();
    else void frame.current?.requestFullscreen();
  };
  const toggleFloating = (): void => {
    if (document.pictureInPictureElement) void document.exitPictureInPicture();
    else if (video.current) {
      // The flag that removes the browser's button also blocks requesting it by hand.
      video.current.disablePictureInPicture = false;
      void video.current.requestPictureInPicture();
    }
  };
  const withFloating = 'pictureInPictureEnabled' in document && document.pictureInPictureEnabled;
  const button = 'text-white/80 hover:bg-white/10 hover:text-white';
  const chatOpen = withChat && chatInViewer && !mini && guildId !== null && channelId !== null;
  /** The chat in full screen: its page, with the screen in the small window. */
  const chatFullscreen = (): void => {
    if (guildId === null || channelId === null) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    setMini(true);
    void navigate({ to: '/servers/$guildId/$channelId', params: { guildId, channelId } });
  };

  return (
    <div
      ref={frame}
      role="region"
      aria-label={t('viewer.screenOf', { name })}
      onPointerDown={mini ? startDrag : undefined}
      style={
        mini && drag
          ? { transform: `translate(${String(drag.x)}px, ${String(drag.y)}px)` }
          : undefined
      }
      className={cn(
        'group/viewer z-20 flex animate-[fade-in_150ms_var(--ease-out)] overflow-hidden bg-black',
        mini
          ? cn(
              'absolute aspect-video w-80 touch-none rounded-card shadow-overlay ring-1 ring-white/10',
              CORNERS[corner],
              drag
                ? 'cursor-grabbing'
                : 'cursor-grab transition-[top,right,bottom,left] duration-200 ease-out',
            )
          : 'absolute inset-0',
      )}
    >
      <div className="relative flex min-w-0 flex-1 flex-col">
        <div
          className={cn(
            'flex shrink-0 items-center gap-2 px-3 text-white',
            mini
              ? 'absolute inset-x-0 top-0 z-10 h-10 bg-gradient-to-b from-black/70 to-transparent opacity-0 transition-opacity duration-150 group-hover/viewer:opacity-100 group-focus-within/viewer:opacity-100'
              : 'h-12',
          )}
        >
          <LiveBadge tone="video">{t('viewer.live')}</LiveBadge>
          <p className="min-w-0 flex-1 truncate text-sm font-medium">
            {mini ? name : t('viewer.screenOf', { name })}
          </p>
          {mini ? (
            <IconButton
              label={t('viewer.expand')}
              size="xs"
              className={button}
              onClick={() => {
                setMini(false);
              }}
            >
              <Maximize2 aria-hidden="true" />
            </IconButton>
          ) : (
            <>
              {isMine ? null : <ScreenVolume userId={watching} />}
              {withChat ? (
                <IconButton
                  label={chatOpen ? t('viewer.closeChat') : t('viewer.openChat')}
                  aria-pressed={chatOpen}
                  size="sm"
                  // On mobile there's no room for both: there the chat is its page.
                  className={cn(button, 'max-md:hidden', chatOpen && 'bg-white/10 text-white')}
                  onClick={() => {
                    useVoice.setState({ chatInViewer: !chatOpen });
                  }}
                >
                  <MessageCircle aria-hidden="true" />
                </IconButton>
              ) : null}
              <IconButton
                label={t('viewer.minimize')}
                size="sm"
                className={button}
                onClick={() => {
                  if (fullscreen) void document.exitFullscreen();
                  setMini(true);
                }}
              >
                <Minimize2 aria-hidden="true" />
              </IconButton>
              {withFloating ? (
                <IconButton
                  label={floating ? t('viewer.backToPage') : t('viewer.pictureInPicture')}
                  aria-pressed={floating}
                  size="sm"
                  className={button}
                  onClick={toggleFloating}
                >
                  <PictureInPicture2 aria-hidden="true" />
                </IconButton>
              ) : null}
              <IconButton
                label={fullscreen ? t('viewer.exitFullScreen') : t('viewer.fullScreen')}
                size="sm"
                className={button}
                onClick={toggleFullscreen}
              >
                {fullscreen ? <Minimize aria-hidden="true" /> : <Maximize aria-hidden="true" />}
              </IconButton>
            </>
          )}
          <IconButton
            label={t('viewer.close')}
            tooltip={false}
            size={mini ? 'xs' : 'sm'}
            className={button}
            onClick={close}
          >
            <X aria-hidden="true" />
          </IconButton>
        </div>
        <div className="relative min-h-0 flex-1">
          <video
            ref={video}
            // Without the floating image button the browser paints over the video: ours is
            // already there. The flag is removed right when requesting it (see toggleFloating).
            disablePictureInPicture={!floating}
            autoPlay
            playsInline
            muted
            onLoadedData={() => {
              setLoading(false);
            }}
            // Minimized, clicking it enlarges it again.
            onDoubleClick={() => {
              if (mini) setMini(false);
              else toggleFullscreen();
            }}
            className="size-full object-contain"
          />
          {loading ? (
            <p className="absolute inset-0 flex items-center justify-center text-sm text-white/70">
              {t('viewer.connecting')}
            </p>
          ) : null}
        </div>
      </div>
      {chatOpen ? (
        <VoiceChatSidebar
          guildId={guildId}
          channelId={channelId}
          onClose={() => {
            useVoice.setState({ chatInViewer: false });
          }}
          onFullscreen={chatFullscreen}
        />
      ) : null}
    </div>
  );
}
