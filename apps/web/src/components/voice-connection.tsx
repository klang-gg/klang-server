/**
 * The voice bar's network indicator (docs/05, network indicator), like Discord's: the
 * signal icon in the quality's colour; on hover, the ping; on click, the "Voice connection"
 * panel with the latency chart, the server, the average and last latency, the outbound packet
 * loss and the encryption, described as it is.
 */
import { Button, IconButton, Popover, PopoverContent, PopoverTrigger, cn } from '@klang/ui';
import { Lock } from '@klang/ui/icons';
import { Signal, TriangleAlert } from 'lucide-react';
import { useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';

import { useFormatter } from '../i18n/format.js';
import { toClipboard } from '../lib/menu-actions.js';
import {
  NETWORK_WINDOW_MS,
  voiceServerInfo,
  useNetworkSampling,
  useVoiceNetwork,
} from '../lib/network-sampling.js';
import {
  HIGH_LOSS_PERCENT,
  networkQuality,
  receivedLayer,
  codecDisplayName,
  summarize,
  routeKind,
  type NetworkQuality,
  type VideoFlow,
  type MediaStats,
  type NetworkSample,
  type NetworkRoute,
} from '../lib/voice-network.js';
import {
  e2eeState,
  watchedScreen,
  joinTimings,
  useVoice,
  type VoiceConnection,
} from '../lib/voice.js';

const NO_SAMPLES: readonly NetworkSample[] = [];

/** The colour of the icon and of the quality dot: the presence ones, not the accent (docs/08). */
const QUALITY_COLOR: Record<NetworkQuality, string> = {
  good: 'text-online',
  fair: 'text-warning',
  poor: 'text-danger-text',
  unknown: 'text-muted',
};

/** The same on the button, which doesn't change colour on hover: the colour is the data. */
const BUTTON_QUALITY_COLOR: Record<NetworkQuality, string> = {
  good: 'text-online hover:text-online',
  fair: 'text-warning hover:text-warning',
  poor: 'text-danger-text hover:text-danger-text',
  unknown: 'text-muted hover:text-muted',
};

/** The quality in the debug data, which goes in English. */
const QUALITY_IN_ENGLISH: Record<NetworkQuality, string> = {
  good: 'good',
  fair: 'fair',
  poor: 'poor',
  unknown: 'unknown',
};

/** The current channel's samples (another channel's don't count). */
function useSamples(): readonly NetworkSample[] {
  const channel = useVoice((state) => state.channelId);
  return useVoiceNetwork((state) => (state.channel === channel ? state.samples : NO_SAMPLES));
}

/** The voice bar's icon: signal, tooltip with the ping and the panel on click. */
/**
 * The i18n keys (`voice`) of the voice store's values, which aren't renamed here: the
 * connection (`sidebar.connection`) and the quality (`network.quality`).
 */
export const CONNECTION_KEY = {
  connecting: 'connecting',
  connected: 'connected',
  reconnecting: 'reconnecting',
} as const satisfies Record<Exclude<VoiceConnection, 'out'>, string>;

const QUALITY_KEY = {
  good: 'good',
  fair: 'fair',
  poor: 'poor',
  unknown: 'unknown',
} as const satisfies Record<NetworkQuality, string>;

export function NetworkIndicator({
  connection,
}: {
  readonly connection: Exclude<VoiceConnection, 'out'>;
}) {
  const { t } = useTranslation('voice');
  const channel = useVoice((state) => state.channelId);
  const connected = connection === 'connected';
  useNetworkSampling(channel, connected);
  const samples = useSamples();
  const liveKitQuality = useVoiceNetwork((state) => state.quality);
  const { last } = summarize(samples.slice(-1));
  const quality = connected ? networkQuality(liveKitQuality, last) : 'unknown';

  // The tooltip is only the number, like in Discord; screen readers hear what it is.
  const tooltip =
    connected && last !== null
      ? t('network.ms', { value: last })
      : t(`sidebar.connection.${CONNECTION_KEY[connection]}`);
  const label =
    connected && last !== null
      ? t('network.labelWithPing', {
          value: last,
          quality: t(`network.quality.${QUALITY_KEY[quality]}`),
        })
      : t('network.label');

  return (
    <Popover>
      <PopoverTrigger asChild>
        <IconButton
          label={tooltip}
          aria-label={label}
          size="xs"
          animation={false}
          data-quality={quality}
          className={cn(BUTTON_QUALITY_COLOR[quality], !connected && 'animate-pulse')}
        >
          <Signal aria-hidden="true" />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent side="top" align="start" className="w-[min(340px,calc(100vw-16px))]">
        <NetworkPanel quality={quality} />
      </PopoverContent>
    </Popover>
  );
}

/** The "Voice connection" panel. */
function NetworkPanel({ quality }: { readonly quality: NetworkQuality }) {
  const { t } = useTranslation('voice');
  const { number: formatNumber } = useFormatter();
  const samples = useSamples();
  const { average, last, loss } = summarize(samples);
  const server = voiceServerInfo();
  const media = useVoiceNetwork((state) => state.media);
  const sharing = useVoice((state) => state.sharing);
  const camera = useVoice((state) => state.cameraOn);
  const watching = useVoice((state) => state.watching !== null);
  const broadcast = useVoice((state) => state.stream);
  const [copied, setCopied] = useState(false);

  const ms = (value: number | null): string =>
    value === null ? t('network.noData') : t('network.ms', { value });
  const percent =
    loss === null
      ? t('network.noData')
      : t('network.percentage', {
          value: formatNumber(loss, { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
        });

  const copy = (): void => {
    // In English and untranslated: it's for pasting into a report or sending to the team, not
    // for reading in the app, and this way it's the same in every language.
    const encryption = e2eeState();
    const data = {
      server: server && {
        host: server.host,
        url: server.url,
        region: server.region,
        nodeId: server.node,
        version: server.version,
        e2ee: server.e2ee,
      },
      quality: QUALITY_IN_ENGLISH[quality],
      averageLatencyMs: average,
      lastLatencyMs: last,
      outboundPacketLossPercent: loss,
      // How long each step of the last voice join took, in ms since it was clicked.
      joinTimings: joinTimings(),
      // End-to-end encryption (docs/05): which key I encrypt with, how many times it has
      // changed and how many people I have the key of. No one's ids.
      encryption: encryption && {
        keyIndex: encryption.keyIndex,
        keyRotations: encryption.rotations,
        peersWithKey: encryption.peersWithKey,
        peersWithoutKey: encryption.peersWithoutKey,
      },
      // What the system decided for my screen (docs/05, screen sharing).
      screenShare: broadcast && {
        codec: broadcast.codec,
        hardwareExpected: broadcast.hardware,
        mode: broadcast.mode === 'motion' ? 'motion' : 'detail',
      },
      media: media ? mediaInEnglish(media) : null,
      // The screen I'm watching: the height of the top layer and the viewer, which the
      // requested layer depends on (adaptive stream).
      watching: watchedScreen(),
      samples: samples.map((m) => ({
        time: new Date(m.t).toISOString(),
        rttMs: m.rtt,
        packetsSent: m.sent,
        packetsLost: m.lost,
      })),
      userAgent: navigator.userAgent,
    };
    void toClipboard(JSON.stringify(data, null, 2)).then((ok) => {
      if (!ok) return;
      setCopied(true);
      setTimeout(() => {
        setCopied(false);
      }, 1500);
    });
  };

  return (
    <section aria-label={t('network.title')} className="flex flex-col gap-3 p-4">
      <header className="flex items-center justify-between gap-3">
        <h2 className="text-base font-semibold text-primary">{t('network.title')}</h2>
        <span className="flex items-center gap-1.5 text-xs font-medium text-secondary">
          <Signal aria-hidden="true" className={cn('size-3.5', QUALITY_COLOR[quality])} />
          {t(`network.quality.${QUALITY_KEY[quality]}`)}
        </span>
      </header>

      <LatencyChart samples={samples} />

      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
        <dt className="text-muted">{t('network.server')}</dt>
        <dd className="min-w-0 truncate text-right font-medium text-primary" title={server?.host}>
          {server === null
            ? t('network.noData')
            : server.region === null
              ? server.host
              : t('network.serverInRegion', { server: server.host, region: server.region })}
        </dd>
        <dt className="text-muted">{t('network.media')}</dt>
        <dd data-tabular className="text-right font-medium text-primary">
          {ms(average)}
        </dd>
        <dt className="text-muted">{t('network.last')}</dt>
        <dd data-tabular className="text-right font-medium text-primary">
          {ms(last)}
        </dd>
        <dt className="text-muted">{t('network.missed')}</dt>
        <dd
          data-tabular
          className={cn(
            'text-right font-medium',
            loss !== null && loss >= HIGH_LOSS_PERCENT ? 'text-warning' : 'text-primary',
          )}
        >
          {percent}
        </dd>
        <dt className="text-muted">{t('network.route')}</dt>
        <dd className="text-right font-medium text-primary">
          <RouteText route={media?.route ?? null} />
        </dd>
        {media?.audioOut?.kbps != null ? (
          <>
            <dt className="text-muted">{t('network.yourMicrophone')}</dt>
            <dd data-tabular className="text-right font-medium text-primary">
              {t('network.audio', {
                codec: codecDisplayName(media.audioOut.codec) ?? '—',
                kbps: media.audioOut.kbps,
              })}
            </dd>
          </>
        ) : null}
        {(sharing || camera) && media?.videoOut ? (
          <VideoRow
            title={sharing ? t('network.yourScreen') : t('network.yourCamera')}
            stream={media.videoOut}
          />
        ) : null}
        {media?.videoIn ? (
          <VideoRow
            title={watching ? t('network.watching') : t('network.receiving')}
            stream={media.videoIn}
            layer={
              watching ? receivedLayer(media.videoIn.height, watchedScreen()?.height ?? null) : null
            }
          />
        ) : null}
      </dl>

      {loss !== null && loss >= HIGH_LOSS_PERCENT ? (
        <p
          role="status"
          className="flex gap-2 rounded-ui bg-surface-ground px-3 py-2 text-xs text-secondary text-pretty"
        >
          <TriangleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0 text-warning" />
          {t('network.notice')}
        </p>
      ) : null}

      <div className="flex items-start gap-2 border-t border-line pt-3">
        <Lock aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-muted" />
        <p className="min-w-0 text-xs text-muted text-pretty">
          <span className="font-medium text-secondary">
            {server?.e2ee ? t('network.encryption.e2ee') : t('network.encryption.title')}
          </span>{' '}
          {server?.e2ee ? t('network.encryption.e2eeText') : t('network.encryption.text')}
        </p>
      </div>

      <Button variant="secondary" size="sm" onClick={copy} className="self-start">
        {copied ? t('network.copied') : t('network.copy')}
      </Button>
    </section>
  );
}

/** Which way the connection goes: direct UDP (the good one), TCP or a TURN relay. */
function RouteText({ route }: { readonly route: NetworkRoute | null }) {
  const { t } = useTranslation('voice');
  const kind = routeKind(route);
  if (kind === 'unknown') return t('network.noData');
  if (kind === 'relay') {
    return route?.relayProtocol
      ? t('network.routes.relay', { protocol: route.relayProtocol.toUpperCase() })
      : t('network.routes.relayWithoutProtocol');
  }
  return t(`network.routes.${kind}`);
}

/** A video going out or coming in: codec and whether it's hardware; below, size, fps and Mbps. */
function VideoRow({
  title,
  stream,
  layer = null,
}: {
  readonly title: string;
  readonly stream: VideoFlow;
  /** When receiving a screen: whether the top layer or a low one arrives. */
  readonly layer?: 'high' | 'low' | null;
}) {
  const { t } = useTranslation('voice');
  const { number: formatNumber } = useFormatter();
  const freezes = stream.reception?.freezes ?? 0;
  const codec = codecDisplayName(stream.codec) ?? '—';
  const limited =
    stream.limitation === 'cpu' ||
    stream.limitation === 'bandwidth' ||
    stream.limitation === 'other'
      ? stream.limitation
      : null;
  // Across both columns: the label on the left doesn't take room from the codec.
  return (
    <div className="col-span-2 flex items-start justify-between gap-4">
      <dt className="shrink-0 text-muted">{title}</dt>
      <dd className="flex min-w-0 flex-col items-end text-right">
        <span className="font-medium text-primary">
          {stream.hardware === true
            ? t('network.codecHardware', { codec })
            : stream.hardware === false
              ? t('network.codecSoftware', { codec })
              : codec}
        </span>
        {stream.width !== null && stream.height !== null ? (
          <span data-tabular className="text-xs text-muted">
            {t('network.video', {
              width: stream.width,
              height: stream.height,
              fps: stream.fps ?? 0,
              mbps: formatNumber((stream.kbps ?? 0) / 1000, {
                minimumFractionDigits: 1,
                maximumFractionDigits: 1,
              }),
            })}
          </span>
        ) : null}
        {limited ? (
          <span className="text-xs text-warning">{t(`network.limited.${limited}`)}</span>
        ) : null}
        {/* When receiving: whether it has stalled (the stutters) and whether the low layer arrives. */}
        {freezes > 0 ? (
          <span data-tabular className="text-xs text-warning">
            {t('network.frozen', {
              count: freezes,
              seconds: formatNumber(stream.reception?.frozenSeconds ?? 0, {
                maximumFractionDigits: 1,
              }),
            })}
          </span>
        ) : null}
        {layer === 'low' ? (
          <span className="text-xs text-muted">{t('network.lowLayer')}</span>
        ) : null}
      </dd>
    </div>
  );
}

/** The media, with English names, for the debug data. */
function mediaInEnglish(media: MediaStats) {
  const video = (stream: VideoFlow | null) =>
    stream && {
      codec: stream.codec,
      // The negotiated profile (in H.264, profile-level-id: 64… High, 42… Baseline).
      codecParameters: stream.params,
      averageQp: stream.averageQp,
      scalabilityMode: stream.scalability,
      qualityLimitationResolutionChanges: stream.resolutionChanges,
      keyFramesEncoded: stream.keyFrames,
      hugeFramesSent: stream.hugeFrames,
      implementation: stream.implementation,
      hardware: stream.hardware,
      width: stream.width,
      height: stream.height,
      fps: stream.fps,
      kbps: stream.kbps,
      targetKbps: stream.targetKbps,
      qualityLimitationReason: stream.limitation,
      qualityLimitationDurations: stream.durations,
      encodeMsPerFrame: stream.msPerFrame,
      reception: stream.reception && {
        fpsReceived: stream.reception.receivedFps,
        fpsDecoded: stream.reception.decodedFps,
        framesDropped: stream.reception.dropped,
        freezeCount: stream.reception.freezes,
        totalFreezesDurationS: stream.reception.frozenSeconds,
        jitterBufferMsPerFrame: stream.reception.jitterMs,
        pliCount: stream.reception.pli,
        nackCount: stream.reception.nack,
      },
      source: stream.source && {
        width: stream.source.width,
        height: stream.source.height,
        fps: stream.source.fps,
      },
    };
  return {
    outboundAudio: media.audioOut,
    inboundAudio: media.audioIn,
    outboundVideo: video(media.videoOut),
    inboundVideo: video(media.videoIn),
    route: media.route && {
      candidateType: media.route.type,
      protocol: media.route.protocol,
      relayProtocol: media.route.relayProtocol,
      currentRoundTripTimeMs: media.route.rttMs,
    },
  };
}

const WIDTH = 300;
const HEIGHT = 72;

/**
 * The latency of the last few minutes, in our own SVG: a 2 px line in the interface's grey
 * (a single series: the title names it, no legend) over a faint grid, and on hover, the
 * measurement at that moment. Where it couldn't be measured, the line breaks instead of
 * making something up.
 */
function LatencyChart({ samples }: { readonly samples: readonly NetworkSample[] }) {
  const { t } = useTranslation('voice');
  const [hovered, setHovered] = useState<number | null>(null);
  const now = samples.at(-1)?.t ?? 0;
  const measured = samples.filter((m) => m.rtt !== null);
  // The ceiling, rounded to tens and never below 100 ms: with everything at 19 ms, the line
  // has no reason to look like a mountain.
  const max = Math.max(
    100,
    Math.ceil((Math.max(0, ...measured.map((m) => m.rtt ?? 0)) * 1.2) / 10) * 10,
  );
  const x = (m: NetworkSample): number => WIDTH - ((now - m.t) / NETWORK_WINDOW_MS) * WIDTH;
  const y = (rtt: number): number => HEIGHT - 2 - (rtt / max) * (HEIGHT - 4);

  // Unbroken segments: a gap (without measurement) starts another.
  const segments: NetworkSample[][] = [];
  let segment: NetworkSample[] = [];
  for (const m of samples) {
    if (m.rtt === null) {
      if (segment.length > 0) segments.push(segment);
      segment = [];
    } else segment.push(m);
  }
  if (segment.length > 0) segments.push(segment);

  const selected = hovered === null ? null : (samples[hovered] ?? null);

  const onMove = (event: ReactPointerEvent<SVGSVGElement>): void => {
    const box = event.currentTarget.getBoundingClientRect();
    const px = ((event.clientX - box.left) / box.width) * WIDTH;
    let best: number | null = null;
    let distance = Infinity;
    samples.forEach((m, i) => {
      if (m.rtt === null) return;
      const d = Math.abs(x(m) - px);
      if (d < distance) {
        distance = d;
        best = i;
      }
    });
    setHovered(best);
  };

  return (
    <figure className="flex flex-col gap-1">
      <div className="relative">
        <svg
          viewBox={`0 0 ${String(WIDTH)} ${String(HEIGHT)}`}
          preserveAspectRatio="none"
          role="img"
          aria-label={t('network.chart', {
            average: summarize(samples).average ?? '—',
          })}
          className="block h-[72px] w-full overflow-visible rounded-ui bg-surface-ground"
          onPointerMove={onMove}
          onPointerLeave={() => {
            setHovered(null);
          }}
        >
          {/* Grid: the half and the ceiling, recessive. */}
          {[0.5, 1].map((part) => (
            <line
              key={part}
              x1={0}
              x2={WIDTH}
              y1={y(max * part)}
              y2={y(max * part)}
              className="stroke-(--border)"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {segments.map((points, i) => {
            const line = points.map((m) => `${String(x(m))},${String(y(m.rtt ?? 0))}`).join(' ');
            const from = points[0];
            const to = points.at(-1);
            return (
              <g key={i}>
                {from && to && from !== to ? (
                  <polygon
                    points={`${String(x(from))},${String(HEIGHT)} ${line} ${String(x(to))},${String(HEIGHT)}`}
                    className="fill-(--text-secondary) opacity-10"
                  />
                ) : null}
                <polyline
                  points={line}
                  fill="none"
                  className="stroke-(--text-secondary)"
                  strokeWidth={2}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            );
          })}
          {selected?.rtt != null ? (
            <line
              x1={x(selected)}
              x2={x(selected)}
              y1={0}
              y2={HEIGHT}
              className="stroke-(--text-muted)"
              strokeWidth={1}
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
        </svg>
        {/* The ceiling, inside the chart at the top right. */}
        <span
          aria-hidden="true"
          data-tabular
          className="pointer-events-none absolute right-1.5 top-1 text-2xs text-muted"
        >
          {t('network.ms', { value: max })}
        </span>
        {selected?.rtt != null ? (
          <span
            data-tabular
            className="pointer-events-none absolute top-1 -translate-x-1/2 rounded-ui bg-surface-overlay px-1.5 py-0.5 text-xs font-medium text-primary shadow-overlay"
            style={{ left: `${String(Math.min(90, Math.max(10, (x(selected) / WIDTH) * 100)))}%` }}
          >
            {t('network.ms', { value: selected.rtt })}
          </span>
        ) : null}
      </div>
      <figcaption className="flex justify-between text-2xs text-muted">
        <span>{t('network.minutesAgo', { count: NETWORK_WINDOW_MS / 60_000 })}</span>
        <span>{t('network.now')}</span>
      </figcaption>
    </figure>
  );
}
