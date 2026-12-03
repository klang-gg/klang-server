/**
 * Who measures the voice network (docs/05, network indicator): a `getStats()` reading
 * every few seconds, and only while the voice bar is shown (that is, while you're in a call).
 * It's one report per WebRTC connection every 3 s: nothing compared with the active-speaker
 * meter, which reads the receivers twelve times per second. The last five minutes are kept,
 * for the graph.
 */
import { useEffect } from 'react';
import { create } from 'zustand';

import { mediaDetails, sampleFrom, type MediaStats, type NetworkSample } from './voice-network.js';
import { microphoneTrackId, connectedRoom } from './voice.js';

/** How often it's read. */
export const NETWORK_SAMPLE_INTERVAL_MS = 3_000;
/** How much is kept (and what the graph spans). */
export const NETWORK_WINDOW_MS = 5 * 60_000;

interface NetworkState {
  /** The window's readings, from oldest to newest. */
  readonly samples: readonly NetworkSample[];
  /** The quality LiveKit computes (`ConnectionQuality`: `excellent`, `poor`…). */
  readonly quality: string | null;
  /** The channel these samples belong to: on changing channel it starts from zero. */
  readonly channel: string | null;
  /** What's sent and received, with which codec and through where (the last reading). */
  readonly media: MediaStats | null;
}

export const useVoiceNetwork = create<NetworkState>(() => ({
  samples: [],
  quality: null,
  channel: null,
  media: null,
}));

/** The previous reading, to get the kbps of what moved between the two. */
let previousLines: Line[] | null = null;

type Line = Parameters<typeof sampleFrom>[0][number];

async function linesOf(report: Promise<RTCStatsReport> | undefined): Promise<Line[]> {
  if (!report) return [];
  try {
    const lines: Line[] = [];
    (await report).forEach((line: Line) => {
      lines.push(line);
    });
    return lines;
  } catch {
    return [];
  }
}

async function measure(channel: string): Promise<void> {
  const current = connectedRoom();
  if (!current) return;
  const transports = current.room.engine.pcManager;
  if (!transports) return;
  const t = Date.now();
  // With a single connection (the normal case in livekit-client 2), everything goes through the
  // publishing one; with two, the audio sent goes through that one and the ping can be read
  // from either.
  const [published, received] = await Promise.all([
    linesOf(transports.publisher.getStats()),
    linesOf(transports.subscriber?.getStats()),
  ]);
  let sample = sampleFrom(published, t);
  if (sample.rtt === null) sample = { ...sample, rtt: sampleFrom(received, t).rtt };
  // With a single connection everything is in the publishing one; with two, they're joined.
  const all = [...published, ...received];
  const media = mediaDetails(all, previousLines, microphoneTrackId());
  previousLines = all;

  const quality = current.room.localParticipant.connectionQuality as string;
  useVoiceNetwork.setState((state) => {
    const kept = (state.channel === channel ? state.samples : []).filter(
      (m) => t - m.t <= NETWORK_WINDOW_MS,
    );
    return { channel, quality, media, samples: [...kept, sample] };
  });
}

/**
 * Measures while the caller is mounted (the voice bar's indicator), in the current channel.
 * One measurement on mounting, to have a ping as soon as possible, and then every `CADA_MS`.
 */
export function useNetworkSampling(channel: string | null, connected: boolean): void {
  useEffect(() => {
    if (channel === null || !connected) return;
    previousLines = null;
    void measure(channel);
    const timer = setInterval(() => {
      void measure(channel);
    }, NETWORK_SAMPLE_INTERVAL_MS);
    return () => {
      clearInterval(timer);
    };
  }, [channel, connected]);
}

/** A LiveKit text, or `null` if it doesn't come or comes empty (like the region on a self-hosted one). */
function orNull(text: string | undefined): string | null {
  return text === undefined || text === '' ? null : text;
}

/** What's known about the voice server: its name (from the URL) and what LiveKit tells. */
export function voiceServerInfo(): {
  readonly host: string;
  readonly url: string;
  readonly region: string | null;
  readonly node: string | null;
  readonly version: string | null;
  readonly e2ee: boolean;
} | null {
  const current = connectedRoom();
  if (!current) return null;
  let host = current.url;
  try {
    host = new URL(current.url).host;
  } catch {
    // The URL stays as is.
  }
  const info = current.room.serverInfo;
  return {
    host,
    url: current.url,
    region: orNull(info?.region),
    node: orNull(info?.nodeId),
    version: orNull(info?.version),
    e2ee: current.room.isE2EEEnabled,
  };
}
