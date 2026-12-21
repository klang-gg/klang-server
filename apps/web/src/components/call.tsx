/**
 * Calls in DMs and groups (docs/05): the call buttons, the call panel with its tiles (video or
 * avatar), the incoming call notice and the row that records it in the conversation.
 */
import { callDuration, callRow } from '@klang/client/call-row';
import { callTiles, type CallTile } from '@klang/client/call-tiles';
import {
  liveProfile,
  selectUser,
  useCallsOutsideRequests,
  useGatewayStore,
  useProfile,
} from '@klang/client/gateway-store';
import { layoutGrid } from '@klang/client/video-grid';
import type { Message, PublicUser } from '@klang/shared';
import {
  Avatar,
  Button,
  IconButton,
  MenuAtPoint,
  MenuSeparator,
  Tooltip,
  cn,
  onRightClick,
} from '@klang/ui';
import { Maximize, Maximize2, Minimize, PhoneOff } from '@klang/ui/icons';
import { useNavigate } from '@tanstack/react-router';
import type { TFunction } from 'i18next';
import type { Track as LiveKitTrack } from 'livekit-client';
import { LayoutGrid, MonitorUp, Phone, PhoneIncoming, PhoneMissed, Video } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter, type Formatter } from '../i18n/format.js';
import { SafeTrans } from '../i18n/safe-trans.js';
import {
  canRingAgain,
  startCall,
  declineCall,
  useCallParticipants,
  useCall,
  useRinging,
  ringAgain,
} from '../lib/calls.js';
import { useCallNotification } from '../lib/desktop.js';
import { serverAvatarOf } from '../lib/guild-profile.js';
import { useNickname } from '../lib/nicknames.js';
import type { OpenProfile } from '../lib/profile-card.js';
import { startTone, stopTone } from '../lib/sounds.js';
import { readItem } from '../lib/stored-item.js';
import { selectStreamerActive, useStreamerMode } from '../lib/streamer-mode.js';
import { pickTone } from '../lib/voice-sounds.js';
import {
  cameraTrack,
  screenTrack,
  prewarmVoice,
  leaveVoice,
  watchScreen,
  useVoice,
  volumeOf,
} from '../lib/voice.js';

import type { UserMenuOptions } from './user-menu.js';
import {
  CameraButton,
  ScreenShareButton,
  VoiceButtons,
  ScreenVolume,
  VoiceStateIcons,
  VoiceVolumeItems,
} from './voice.js';

/** Whether I'm in (or joining) this channel's call. */
function useAmInside(channelId: string): boolean {
  return useVoice((state) => state.channelId === channelId && state.connection !== 'out');
}

/** Call and video call, in the conversation header. Hidden if you're already in. */
export function CallButtons({
  guildId,
  channelId,
}: {
  readonly guildId: string;
  readonly channelId: string;
}) {
  const { t } = useTranslation('voice');
  const inside = useAmInside(channelId);
  const ongoing = useCall(channelId) !== undefined;
  if (inside) return null;
  return (
    <>
      <IconButton
        label={ongoing ? t('call.join') : t('call.call')}
        animation="jolt"
        // Hovering is almost calling: voice gets warmed up (docs/05, joining voice).
        onPointerEnter={prewarmVoice}
        onClick={() => {
          void startCall(guildId, channelId, false);
        }}
        className={cn(ongoing && 'text-online')}
      >
        <Phone aria-hidden="true" />
      </IconButton>
      <IconButton
        label={ongoing ? t('call.joinWithVideo') : t('call.videoCall')}
        onPointerEnter={prewarmVoice}
        onClick={() => {
          void startCall(guildId, channelId, true);
        }}
      >
        <Video aria-hidden="true" />
      </IconButton>
    </>
  );
}

/** A LiveKit track hooked to a `<video>`. It's re-attached if it changes. */
function TrackVideo({
  track,
  mirror,
  fit,
}: {
  readonly track: LiveKitTrack;
  /** Your own camera is shown mirrored, like a mirror. */
  readonly mirror?: boolean;
  /** Whole (`contain`), like a screen; otherwise, filling the tile. */
  readonly fit?: boolean;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    track.attach(video);
    return () => {
      track.detach(video);
    };
  }, [track]);
  return (
    <video
      ref={ref}
      autoPlay
      muted
      playsInline
      className={cn(
        'absolute inset-0 size-full',
        fit ? 'object-contain' : 'object-cover',
        mirror && '-scale-x-100',
      )}
    />
  );
}

/**
 * A tile: someone's camera (or their avatar), or the screen they're sharing. It's enlarged
 * with its button or with a double click; someone else's screen also has to be asked for
 * (it's megabits: it isn't downloaded without looking at it, docs/05). The right click (or
 * the menu key) opens that person's menu, the same as everywhere, with their volume on top.
 */
function Tile({
  data,
  enlarged,
  small,
  size,
  amInside,
  onEnlarge,
  onMenu,
}: {
  readonly data: CallTile;
  readonly enlarged: boolean;
  /** In the strip below the enlarged one. */
  readonly small: boolean;
  /** In the grid, the size it gets (repartir); otherwise, its place's. */
  readonly size?: { readonly width: number; readonly height: number } | undefined;
  /** Whether I'm in the call: only then do I hear them (and can be silenced for me). */
  readonly amInside: boolean;
  readonly onEnlarge: (key: string | null) => void;
  readonly onMenu: (tile: CallTile, name: string, x: number, y: number) => void;
}) {
  const { t } = useTranslation('voice');
  const { content, isMe, ringing, key, voiceState } = data;
  const user = useProfile(data.user);
  const speaking = useVoice((state) => content === 'camera' && state.speaking.has(user.id));
  // I don't have their encryption key yet (or decryption fails): they can't be heard or seen.
  const encrypting = useVoice((state) => !isMe && !ringing && state.peersWithoutKey.has(user.id));
  const watching = useVoice((state) => state.watching === user.id);
  // It repaints when a camera or a screen arrives, leaves or changes; the track is checked on
  // every paint.
  useVoice((state) => state.camerasVersion + state.screensVersion);
  const track = content === 'camera' ? cameraTrack(user.id) : screenTrack(user.id);
  const mustRequest = content === 'screen' && !isMe && !watching;
  // In a server voice channel, their nickname there wins (docs/02, nicknames). In a DM or a
  // group there isn't one: their name shows.
  const guildId = useVoice((state) => state.guildId);
  const shown = useNickname(guildId, user.id) ?? user.displayName;
  // And their own avatar there (P3).
  const serverAvatar = useGatewayStore((state) => serverAvatarOf(state, guildId, user.id));
  const name = isMe ? t('chip.you', { name: shown }) : shown;
  const label =
    content === 'screen'
      ? t('chip.screenOf', { name })
      : ringing
        ? t('chip.calling', { name: shown })
        : shown;

  // Their volume is read on every paint; the panel repaints when the menu that changes it closes.
  const mutedForMe = amInside && !isMe && !ringing && volumeOf(user.id) === 0;

  const startWatching = (): void => {
    watchScreen(user.id);
    onEnlarge(key);
  };

  return (
    <li
      data-speaking={speaking ? 'yes' : undefined}
      data-animates-images
      aria-label={label}
      // Focusable, so the menu key opens its menu also on an enlarged or ringing tile, which
      // have no button inside (docs/08, right-click menus).
      tabIndex={0}
      style={size ? { width: size.width, height: size.height } : undefined}
      onDoubleClick={() => {
        if (mustRequest) startWatching();
        else onEnlarge(enlarged ? null : key);
      }}
      {...onRightClick((x, y) => {
        onMenu(data, shown, x, y);
      })}
      className={cn(
        'group/tile relative flex shrink-0 items-center justify-center overflow-hidden rounded-card shadow-raised',
        content === 'screen' ? 'bg-black' : 'bg-surface-raised',
        enlarged ? 'size-full' : size ? undefined : 'aspect-video h-full',
        'outline-2 -outline-offset-2 outline-transparent transition-[outline-color] duration-150',
        // Whose menu is open: lit while choosing, like a row (docs/08, right-click menus).
        speaking ? 'outline-online' : 'data-menu-open:outline-line-strong',
        'focus-visible:outline-accent-hover',
        ringing && 'opacity-60',
      )}
    >
      {track && !mustRequest ? (
        <TrackVideo
          track={track}
          mirror={isMe && content === 'camera'}
          fit={content === 'screen' || enlarged}
        />
      ) : content === 'screen' ? (
        mustRequest ? (
          <div className="flex flex-col items-center gap-2 px-3 text-center">
            {small ? null : (
              <p className="text-sm text-secondary">{t('chip.sharing', { name: shown })}</p>
            )}
            <Button size="sm" className="rounded-full" onClick={startWatching}>
              <MonitorUp aria-hidden="true" />
              {t('chip.watchScreen')}
            </Button>
          </div>
        ) : (
          <p className="text-sm text-muted">{t('chip.loading')}</p>
        )
      ) : (
        <Avatar
          name={user.displayName}
          src={serverAvatar ?? user.avatarUrl}
          accentColor={user.accentColor}
          size={small ? 'lg' : 'xl'}
          className={cn(ringing && 'animate-pulse')}
        />
      )}

      <span className="absolute bottom-1.5 left-1.5 flex max-w-[calc(100%-12px)] items-center gap-1 rounded-ui bg-black/55 px-1.5 py-0.5 text-xs font-medium text-white">
        {content === 'screen' ? <MonitorUp aria-hidden="true" className="size-3 shrink-0" /> : null}
        <span className="min-w-0 truncate">{ringing ? t('chip.nameCalling', { name }) : name}</span>
        {encrypting ? (
          <span className="shrink-0 font-normal text-white/75">· {t('chip.encrypting')}</span>
        ) : null}
        {/* Muted or deafened, on their camera's tile (their screen has its own sound). */}
        {voiceState && content === 'camera' ? (
          <VoiceStateIcons state={voiceState} mutedForMe={mutedForMe} overVideo />
        ) : null}
      </span>

      {/* The enlarged one has its controls with text, always in sight (in the panel). */}
      {ringing || mustRequest || enlarged ? null : (
        <Tooltip label={t('chip.expand')} side="top">
          <button
            type="button"
            aria-label={t('chip.expandLabel', { label })}
            onClick={() => {
              onEnlarge(key);
            }}
            className="absolute right-1.5 top-1.5 flex size-7 items-center justify-center rounded-ui bg-black/55 text-white opacity-0 outline-none transition-opacity duration-150 hover:bg-black/75 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-accent-hover group-hover/tile:opacity-100"
          >
            <Maximize2 aria-hidden="true" className="size-4" />
          </button>
        </Tooltip>
      )}
    </li>
  );
}

/** The controls that go over a video: readable over any image. */
const BUTTON_OVER_VIDEO =
  'flex h-8 items-center gap-1.5 rounded-full bg-black/60 px-3 text-sm font-medium text-white backdrop-blur-sm outline-none transition-colors duration-150 hover:bg-black/80 focus-visible:outline-2 focus-visible:outline-accent-hover';

/** How long the enlarged one's controls take to go away with the mouse still. */
const CONTROLS_MS = 2500;

/** What separates the tiles (`gap-3`). */
const GAP = 12;

/** The panel's height, chosen by dragging its edge: remembered in this browser. */
const HEIGHT = { min: 180, default: 260, storageKey: 'klang:call:height' } as const;

function savedHeight(): number {
  try {
    const saved = Number(readItem(localStorage, HEIGHT.storageKey));
    return Number.isFinite(saved) && saved >= HEIGHT.min ? saved : HEIGHT.default;
  } catch {
    return HEIGHT.default;
  }
}

function saveHeight(height: number): void {
  try {
    localStorage.setItem(HEIGHT.storageKey, String(Math.round(height)));
  } catch {
    // Without storage, it goes back to the usual one on reload.
  }
}

/**
 * The conversation's call, between the header and the messages: who's in, their cameras and
 * screens, who it's ringing for and the controls. It only shows if there's a call or I'm in
 * it. Its height is changed by dragging the bottom edge.
 */
export function CallPanel({
  guildId,
  channelId,
  people,
  personOptions,
}: {
  readonly guildId: string;
  readonly channelId: string;
  /** Me and the others in the conversation, to paint whoever it's ringing for. */
  readonly people: readonly PublicUser[];
  /**
   * A person's menu, the same one as everywhere (`useUserMenu`, with the conversation's
   * group): a tile's right click opens it, with the call's volume on top.
   */
  readonly personOptions: UserMenuOptions;
}) {
  const { t } = useTranslation(['voice', 'menus']);
  const call = useCall(channelId);
  const inCall = useCallParticipants(guildId, channelId);
  const amInside = useAmInside(channelId);
  const ringingIds = useRinging(call);
  const me = useGatewayStore(selectUser);
  // Whose screen I'm downloading: only then does its sound play, and its volume make sense.
  const watching = useVoice((state) => state.watching);
  const [enlarged, setEnlarged] = useState<string | null>(null);
  // A tile's menu, one for the whole panel: whose tile and where it was opened.
  const [menu, setMenu] = useState<{
    readonly key: string;
    readonly name: string;
    readonly x: number;
    readonly y: number;
  } | null>(null);
  const [height, setHeight] = useState(savedHeight);
  const [fullscreen, setFullscreen] = useState(false);
  // The enlarged one's controls: in sight when moving the mouse over it, and gone after a
  // still moment or on leaving, like in a video player.
  const [controls, setControls] = useState(true);
  const hideRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showControls = useCallback(() => {
    setControls(true);
    if (hideRef.current) clearTimeout(hideRef.current);
    hideRef.current = setTimeout(() => {
      // With keyboard focus inside, they stay: otherwise what's focused would disappear.
      if (!stageRef.current?.querySelector('[data-controls]:focus-within')) setControls(false);
    }, CONTROLS_MS);
  }, []);
  useEffect(
    () => () => {
      if (hideRef.current) clearTimeout(hideRef.current);
    },
    [],
  );
  const panelRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [space, setSpace] = useState({ width: 0, height: 0 });
  const gridRef = useRef<HTMLUListElement | null>(null);
  const observerRef = useRef<ResizeObserver | null>(null);
  /** The grid measures its space every time it changes (dragging the edge, the window…). */
  const measureGrid = useCallback((ul: HTMLUListElement | null) => {
    observerRef.current?.disconnect();
    gridRef.current = ul;
    if (!ul) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      setSpace({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(ul);
    observerRef.current = observer;
  }, []);

  // The waiting tone is set by `CallRingtone`, for the whole app: it keeps ringing even if
  // you go to another conversation while you wait for them to answer.

  // While the panel shows, this call's screens are shown here and not floating.
  const visible = call !== undefined || inCall.length > 0 || amInside;
  useEffect(() => {
    if (!visible) return;
    useVoice.setState({ callPanelChannel: channelId });
    return () => {
      if (useVoice.getState().callPanelChannel === channelId)
        useVoice.setState({ callPanelChannel: null });
    };
  }, [visible, channelId]);

  // Escape also changes fullscreen: it's listened to, not assumed.
  useEffect(() => {
    const onChange = (): void => {
      setFullscreen(
        document.fullscreenElement !== null && document.fullscreenElement === stageRef.current,
      );
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
    };
  }, []);

  if (!visible) {
    // With the call over, nothing stays enlarged or with its menu open for the next one: their
    // tiles come back with the same keys (`camera:<id>`), ringing or not.
    if (enlarged !== null) setEnlarged(null);
    if (menu !== null) setMenu(null);
    return null;
  }

  const inCallIds = new Set(inCall.map((voiceState) => voiceState.userId));
  const ringing = people.filter((p) => ringingIds.includes(p.id) && !inCallIds.has(p.id));
  const offerRingAgain = canRingAgain({
    people: people.map((p) => p.id),
    me: me?.id,
    inCall: inCallIds,
    ringing: ringingIds,
  });

  // Me first, then the others in the order they joined: nobody moves when muting (call-tiles.ts).
  const tiles = callTiles({ inCall, ringing, myId: me?.id });
  // If what's enlarged is no longer there (stopped sharing, hung up), it goes back to the grid,
  // and it's forgotten: otherwise sharing again brought it back enlarged, at the top and
  // without the room that enlarging gives (or, for the others, as an enlarged "Watch stream").
  // Adjusted while rendering, as React suggests, and not in an effect: no frame paints it.
  const big = tiles.find((tile) => tile.key === enlarged);
  if (enlarged !== null && big === undefined) setEnlarged(null);
  const rest = big ? tiles.filter((tile) => tile !== big) : tiles;
  // The menu goes with its tile: if they hang up (or stop sharing) with it open, it closes, and
  // it's forgotten, or it would open again by itself when the tile comes back.
  const menuTile = menu ? tiles.find((tile) => tile.key === menu.key) : undefined;
  if (menu !== null && menuTile === undefined) setMenu(null);
  const openMenu = (tile: CallTile, name: string, x: number, y: number): void => {
    setMenu({ key: tile.key, name, x, y });
  };
  const gridTileSize = layoutGrid(space, rest.length, GAP);
  // Someone else's enlarged screen, being watched: its sound's volume goes with its controls.
  const screenSound =
    big?.content === 'screen' && !big.isMe && amInside && watching === big.user.id
      ? big.user.id
      : null;

  /** The room the conversation leaves: the panel doesn't go past 80 %, so it doesn't cover the rest. */
  const max = (): number =>
    Math.round((panelRef.current?.parentElement?.clientHeight ?? 1000) * 0.8);
  const clamp = (value: number): number => Math.min(Math.max(value, HEIGHT.min), max());

  const enlarge = (key: string | null): void => {
    setEnlarged(key);
    if (key !== null) showControls();
    // Enlarging something in a short panel enlarges nothing: it's given room.
    const target = Math.round(max() * 0.75);
    if (key !== null && height < target) setHeight(target);
  };

  const toggleFullscreen = (): void => {
    if (fullscreen) void document.exitFullscreen();
    else void stageRef.current?.requestFullscreen();
  };

  /** Dragging the bottom edge changes the height. */
  const startDrag = (start: ReactPointerEvent<HTMLDivElement>): void => {
    start.preventDefault();
    const from = height;
    const origin = start.clientY;
    const onMove = (event: PointerEvent): void => {
      setHeight(clamp(from + event.clientY - origin));
    };
    const onRelease = (event: PointerEvent): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onRelease);
      saveHeight(clamp(from + event.clientY - origin));
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onRelease);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const next = clamp(height + (event.key === 'ArrowDown' ? 32 : -32));
    setHeight(next);
    saveHeight(next);
  };

  return (
    <section
      ref={panelRef}
      aria-label={t('panel.title')}
      style={{ height }}
      className="relative flex shrink-0 animate-[fade-in_150ms_var(--ease-out)] flex-col border-b border-line bg-surface-ground px-4 pb-3 pt-4"
    >
      <div
        ref={stageRef}
        className={cn('relative flex min-h-0 flex-1 flex-col gap-3', fullscreen && 'bg-black p-3')}
      >
        {big ? (
          <ul
            className={cn('relative min-h-0 flex-1', !controls && fullscreen && 'cursor-none')}
            onPointerMove={showControls}
            onPointerEnter={showControls}
            onPointerLeave={() => {
              if (hideRef.current) clearTimeout(hideRef.current);
              hideRef.current = setTimeout(() => {
                setControls(false);
              }, 300);
            }}
          >
            <Tile
              data={big}
              enlarged
              small={false}
              amInside={amInside}
              onEnlarge={enlarge}
              onMenu={openMenu}
            />
            {/* Two different actions, with their name: with two similar icons it wasn't clear
                which went back to the grid and which made it full screen. */}
            <div
              data-controls
              onFocus={() => {
                setControls(true);
              }}
              onBlur={showControls}
              className={cn(
                'absolute right-2 top-2 flex items-center gap-1.5 transition-opacity duration-200',
                controls ? 'opacity-100' : 'pointer-events-none opacity-0',
              )}
            >
              {screenSound ? (
                // Remounted when the menu opens or closes: the menu changes the same volume.
                <div
                  key={menu ? 'menu' : 'controls'}
                  className="flex h-8 items-center rounded-full bg-black/60 pr-3 backdrop-blur-sm"
                >
                  <ScreenVolume userId={screenSound} />
                </div>
              ) : null}
              <button
                type="button"
                onClick={() => {
                  enlarge(null);
                }}
                className={BUTTON_OVER_VIDEO}
              >
                <LayoutGrid aria-hidden="true" className="size-4" />
                {t('panel.showEveryone')}
              </button>
              <button type="button" onClick={toggleFullscreen} className={BUTTON_OVER_VIDEO}>
                {fullscreen ? (
                  <Minimize aria-hidden="true" className="size-4" />
                ) : (
                  <Maximize aria-hidden="true" className="size-4" />
                )}
                {fullscreen ? t('panel.exitFullScreen') : t('panel.fullScreen')}
              </button>
            </div>
          </ul>
        ) : null}
        {big && rest.length > 0 ? (
          // The strip below the enlarged one: centred, and scrolling if it doesn't fit.
          <ul className="flex h-20 shrink-0 justify-center-safe gap-3 overflow-x-auto">
            {rest.map((tile) => (
              <Tile
                key={tile.key}
                data={tile}
                enlarged={false}
                small
                amInside={amInside}
                onEnlarge={enlarge}
                onMenu={openMenu}
              />
            ))}
          </ul>
        ) : null}
        {big ? null : (
          <ul
            ref={measureGrid}
            className="flex min-h-0 flex-1 flex-wrap content-center justify-center gap-3"
          >
            {rest.map((tile) => (
              <Tile
                key={tile.key}
                data={tile}
                enlarged={false}
                small={false}
                size={gridTileSize}
                amInside={amInside}
                onEnlarge={enlarge}
                onMenu={openMenu}
              />
            ))}
          </ul>
        )}
      </div>

      <div className="mt-3 flex shrink-0 items-center justify-center gap-2">
        {amInside ? (
          <>
            <div className="flex items-center gap-1 rounded-full bg-surface-raised p-1 shadow-raised">
              <VoiceButtons />
              <CameraButton />
              <ScreenShareButton />
            </div>
            {offerRingAgain ? (
              <Button
                variant="secondary"
                size="sm"
                className="rounded-full"
                onClick={() => {
                  ringAgain(channelId);
                }}
              >
                <PhoneIncoming aria-hidden="true" />
                {t('panel.callAgain')}
              </Button>
            ) : null}
            <Button
              variant="danger"
              size="sm"
              className="rounded-full"
              onClick={leaveVoice}
              aria-label={t('panel.hangUp')}
            >
              <PhoneOff aria-hidden="true" />
              {t('panel.hangUp')}
            </Button>
          </>
        ) : (
          <>
            <Button
              size="sm"
              className="rounded-full bg-success text-white hover:bg-success hover:brightness-110"
              onClick={() => {
                void startCall(guildId, channelId, false);
              }}
            >
              <Phone aria-hidden="true" />
              {t('panel.join')}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              className="rounded-full"
              onClick={() => {
                void startCall(guildId, channelId, true);
              }}
            >
              <Video aria-hidden="true" />
              {t('panel.withVideo')}
            </Button>
          </>
        )}
      </div>

      {menu && menuTile ? (
        <MenuAtPoint
          x={menu.x}
          y={menu.y}
          label={t('menus:person.label', { name: menu.name })}
          onClose={() => {
            setMenu(null);
          }}
        >
          {personOptions(menuTile.user, menu.name, {
            // While I'm in, on top, what's most used in a call: their volume (on a screen's
            // tile, its sound's) and silencing it for me. Not on my own tiles.
            before:
              amInside && menuTile.voiceState !== undefined && !menuTile.isMe ? (
                <>
                  <VoiceVolumeItems
                    userId={menuTile.user.id}
                    name={menu.name}
                    screen={menuTile.content === 'screen'}
                  />
                  <MenuSeparator />
                </>
              ) : undefined,
          })}
        </MenuAtPoint>
      ) : null}

      {/* The bottom edge: dragged (or the arrows are used) to change the height. */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('panel.resize')}
        aria-valuemin={HEIGHT.min}
        aria-valuenow={height}
        tabIndex={0}
        onPointerDown={startDrag}
        onKeyDown={onKeyDown}
        className="group/edge absolute inset-x-0 -bottom-1.5 z-10 flex h-3 cursor-row-resize touch-none items-center justify-center outline-none"
      >
        <span className="h-1 w-10 rounded-full bg-line-strong opacity-0 transition-opacity duration-150 group-hover/edge:opacity-100 group-focus-visible/edge:opacity-100" />
      </div>
    </section>
  );
}

/**
 * The whole app's ringtone: the incoming one when you're being called and the outgoing one
 * while you wait for them to answer (the rules, in `pickTone`). It renders nothing; it
 * lives next to the incoming call notice, so it rings whatever screen you're on.
 */
export function CallRingtone() {
  const me = useGatewayStore((state) => state.user?.id ?? null);
  const doNotDisturb = useGatewayStore((state) => state.user?.status === 'dnd');
  // Not a call in your message requests (R2): it doesn't ring nor show.
  const calls = useCallsOutsideRequests();
  const guildId = useVoice((state) => (state.connection === 'out' ? null : state.guildId));
  const inVoiceIn = useVoice((state) => (state.connection === 'out' ? null : state.channelId));
  const ofServer = useGatewayStore((state) =>
    guildId === null ? undefined : state.voiceStates[guildId],
  );
  // Ringing expires by itself, without an event: it's checked again when it's time.
  const [now, setNow] = useState(() => Date.now());
  const computed = pickTone({
    calls,
    serverVoiceStates: ofServer,
    me,
    voiceChannelId: inVoiceIn,
    doNotDisturb,
    now,
  });
  // In streamer mode, an incoming call is shown but doesn't ring (docs/00): it'd be heard on
  // the stream. The one you make does: it's what you hear while waiting.
  const noIncomingTone = useStreamerMode(
    (state) => selectStreamerActive(state) && state.preferences.sounds,
  );
  const { until } = computed;
  const tone = computed.tone === 'incoming' && noIncomingTone ? null : computed.tone;

  useEffect(() => {
    if (until === null) return;
    const wait = setTimeout(
      () => {
        setNow(Date.now());
      },
      Math.max(0, until - Date.now()) + 50,
    );
    return () => {
      clearTimeout(wait);
    };
  }, [until]);

  useEffect(() => {
    if (tone === null) return;
    startTone(tone);
    return () => {
      stopTone();
    };
  }, [tone]);

  return null;
}

/**
 * You're being called: the notice, wherever you go in the app, with its tone. It disappears on
 * joining, on declining, when the caller hangs up or after 45 seconds.
 */
export function IncomingCall() {
  const { t } = useTranslation('voice');
  const me = useGatewayStore(selectUser);
  // Not a call in your message requests (R2): it doesn't ring nor show.
  const calls = useCallsOutsideRequests();
  const conversations = useGatewayStore((state) => state.privateChannels);
  const inVoiceIn = useVoice((state) => (state.connection === 'out' ? null : state.channelId));
  const navigate = useNavigate();

  // The first one ringing for me that I'm not in.
  const candidates = Object.values(calls).filter((call) => call.channelId !== inVoiceIn);
  const first = candidates.find((call) => call.ringing.some((r) => r.userId === me?.id));
  const ringingIds = useRinging(first);
  const ringsForMe = first !== undefined && me !== null && ringingIds.includes(me.id);

  // Its tone is set by `CallRingtone`, with the same rules (and "Do not disturb").
  const conversation = ringsForMe
    ? conversations.find((c) => c.channelId === first.channelId)
    : undefined;
  // With their current profile (the notice lasts as long as it rings, and repaints with the call).
  const people = conversation?.recipients.map((p) => liveProfile(p)) ?? [];
  const caller = ringsForMe ? people.find((p) => p.id === first.startedBy) : undefined;
  const title =
    conversation?.name ??
    (conversation?.type === 'group'
      ? people.map((p) => p.displayName).join(', ')
      : (caller?.displayName ?? t('incoming.someone')));
  const inGroup = conversation?.type === 'group';
  const subtitle =
    inGroup && caller
      ? t('incoming.callingGroup', { name: caller.displayName })
      : t('incoming.callingYou');

  // On desktop, with the window behind: to the front and a system notification (docs/01).
  useCallNotification(
    ringsForMe
      ? {
          channelId: first.channelId,
          titulo: title,
          body: subtitle,
          icon: (inGroup ? conversation.iconUrl : caller?.avatarUrl) ?? null,
        }
      : null,
  );

  if (!ringsForMe) return null;

  const accept = (withVideo: boolean): void => {
    void navigate({ to: '/messages/$channelId', params: { channelId: first.channelId } });
    void startCall(first.guildId, first.channelId, withVideo);
  };

  return (
    <div
      role="alertdialog"
      aria-label={t('incoming.callFrom', { name: title })}
      className="fixed left-1/2 top-4 z-50 flex w-[min(360px,calc(100vw-32px))] -translate-x-1/2 animate-[pop-in_180ms_var(--ease-out)] items-center gap-3 rounded-card bg-surface-overlay p-3 shadow-overlay"
    >
      <span className="relative shrink-0">
        <span
          aria-hidden="true"
          className="absolute inset-0 animate-ping rounded-full bg-online/30"
        />
        <Avatar
          name={caller?.displayName ?? title}
          src={conversation?.type === 'group' ? conversation.iconUrl : caller?.avatarUrl}
          accentColor={caller?.accentColor}
          shape={conversation?.type === 'group' ? 'square' : 'round'}
          size="lg"
          animate="always"
        />
      </span>
      <div className="min-w-0 flex-1 leading-tight">
        <p className="truncate text-base font-semibold">{title}</p>
        <p className="truncate text-sm text-secondary">{subtitle}</p>
      </div>
      <IconButton
        label={t('incoming.decline')}
        className="rounded-full bg-danger text-on-danger hover:bg-danger hover:text-on-danger hover:brightness-110"
        animation="tilt"
        onClick={() => {
          declineCall(first.channelId);
        }}
      >
        <PhoneOff aria-hidden="true" />
      </IconButton>
      <IconButton
        label={t('incoming.acceptWithVideo')}
        className="rounded-full bg-surface-raised text-primary hover:bg-surface-hover"
        onClick={() => {
          accept(true);
        }}
      >
        <Video aria-hidden="true" />
      </IconButton>
      <IconButton
        label={t('incoming.accept')}
        className="rounded-full bg-success text-white hover:bg-success hover:text-white hover:brightness-110"
        animation="jolt"
        onClick={() => {
          accept(false);
        }}
      >
        <Phone aria-hidden="true" />
      </IconButton>
    </div>
  );
}

/** How long it lasted, said the way it's said: "12 minutes", "1 hour and 5 minutes", "a few seconds". */
function readableDuration(ms: number, t: TFunction<'voice'>, f: Formatter): string {
  const duration = callDuration(ms);
  if (duration === null) return t('duration.fewSeconds');
  const { hours, minutes } = duration;
  if (hours === 0) return t('duration.minutes', { count: minutes });
  const h = t('duration.hours', { count: hours });
  // "1 hour and 5 minutes": each language puts its own "and" (Intl.ListFormat).
  return minutes === 0 ? h : f.list([h, t('duration.minutes', { count: minutes })]);
}

/** A call's row in the conversation: ongoing, missed or with how long it lasted. */
export function CallRow({
  message,
  isMine,
  time,
  onViewProfile,
}: {
  readonly message: Message;
  readonly isMine: boolean;
  readonly time: string;
  readonly onViewProfile: OpenProfile;
}) {
  const { t } = useTranslation('voice');
  const f = useFormatter();
  const amInside = useAmInside(message.channelId);
  // Which sentence, and whether "Join" goes with it: the phone's row says the same (docs/19).
  const { sentence, missed, canJoin } = callRow(message, { isMine, amInside });
  // With their current name, like in a normal message, and it leads to their profile. The name
  // goes in each language's sentence (`<quien>{{nombre}}</quien>`), not in here.
  const author = useProfile(message.author);
  const name = author?.displayName ?? t('row.someone');
  const who = author ? (
    <button
      type="button"
      onClick={(event) => {
        onViewProfile(author, event.currentTarget);
      }}
      className="font-semibold text-primary outline-none hover:underline focus-visible:underline"
    />
  ) : (
    <span className="font-semibold text-primary" />
  );

  return (
    <div className="flex items-center gap-3 py-1 pl-[18px]">
      <span
        aria-hidden="true"
        className={cn(
          'flex size-6 shrink-0 items-center justify-center',
          missed ? 'text-danger-text' : 'text-online',
        )}
      >
        {missed ? <PhoneMissed className="size-4" /> : <Phone className="size-4" />}
      </span>
      <p className="min-w-0 text-base text-secondary">
        {sentence.kind === 'ongoing' ? (
          <SafeTrans t={t} i18nKey="row.ongoing" values={{ name }} components={{ who }} />
        ) : sentence.kind === 'noAnswer' ? (
          t('row.noAnswer')
        ) : sentence.kind === 'missed' ? (
          <SafeTrans t={t} i18nKey="row.missed" values={{ name }} components={{ who }} />
        ) : (
          <SafeTrans
            t={t}
            i18nKey="row.ended"
            values={{ name, duration: readableDuration(sentence.durationMs, t, f) }}
            components={{ who }}
          />
        )}{' '}
        <time dateTime={message.createdAt} className="text-xs text-muted">
          {time}
        </time>
      </p>
      {canJoin ? (
        <Button
          size="sm"
          className="ml-1 h-7 shrink-0 rounded-full bg-success px-3 text-white hover:bg-success hover:brightness-110"
          onClick={() => {
            void startCall(message.guildId, message.channelId, false);
          }}
        >
          {t('row.join')}
        </Button>
      ) : null}
    </div>
  );
}
