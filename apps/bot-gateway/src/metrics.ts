/**
 * The bot gateway's metrics, in Prometheus' text format and by hand, like the people's gateway
 * (apps/gateway/src/metrics.ts). Plus what docs/12 (12.7) asks for from the first day: the events
 * sent per application, and why connections close.
 *
 * The per-application label is fine in the closed beta (a few dozen bots). When it opens, it goes
 * to the top applications only.
 */
import {
  createLatencyHistogram,
  createTimingWindow,
  type TimingSample,
  type TimingWindow,
} from '@klang/gateway-core';

const FANOUT_BUCKETS_MS = [1, 5, 10, 25, 50, 100, 250, 1000] as const;

let activeConnections = 0;
let eventsDropped = 0;
let identifies = 0;
let resumes = 0;
let refused = 0;

const dispatchedByApplication = new Map<string, number>();
const closesByCode = new Map<number, number>();

const fanoutCounts = new Array<number>(FANOUT_BUCKETS_MS.length).fill(0);
let fanoutTotal = 0;
let fanoutSum = 0;

/**
 * How long a handshake takes, by phase (Klang 0.0.26, docs/01, "Medir el READY"): the
 * histograms for `/metrics` and the windows logged every ten minutes as `ready timing`.
 */
const readyHistogram = createLatencyHistogram();
const resumeHistogram = createLatencyHistogram();
export const handshakeWindows: Readonly<Record<'identify' | 'resume', TimingWindow>> = {
  identify: createTimingWindow(),
  resume: createTimingWindow(),
};

export function connectionOpened(): void {
  activeConnections++;
}

export function connectionClosed(): void {
  activeConnections--;
}

export function eventDispatched(applicationId: string): void {
  dispatchedByApplication.set(applicationId, (dispatchedByApplication.get(applicationId) ?? 0) + 1);
}

/** A socket that couldn't keep up and was closed. */
export function eventDropped(): void {
  eventsDropped++;
}

export function identified(): void {
  identifies++;
}

export function resumed(): void {
  resumes++;
}

/** An upgrade turned away: its IP is past the ceiling of failed token checks (U20). */
export function connectionRefused(): void {
  refused++;
}

/** A connection we closed, by its close code. */
export function closedWith(code: number): void {
  closesByCode.set(code, (closesByCode.get(code) ?? 0) + 1);
}

/** Milliseconds between the event arriving over pubsub and it being written to the sockets. */
export function fanoutObserved(milliseconds: number): void {
  fanoutTotal++;
  fanoutSum += milliseconds;
  for (const [index, bound] of FANOUT_BUCKETS_MS.entries()) {
    if (milliseconds <= bound) fanoutCounts[index] = (fanoutCounts[index] ?? 0) + 1;
  }
}

/**
 * A valid `IDENTIFY` until its `READY` was written (`ready`) and until the last of its
 * `GUILD_CREATE`s (`total`), by phase.
 */
export function readyObserved(sample: TimingSample): void {
  readyHistogram.observe(sample);
  handshakeWindows.identify.observe(sample);
}

/** A valid `RESUME` until its `RESUMED` was written (the replay included), by phase. */
export function resumeObserved(sample: TimingSample): void {
  resumeHistogram.observe(sample);
  handshakeWindows.resume.observe(sample);
}

export function render(): string {
  const lines: string[] = [
    '# HELP dc_bot_gateway_connections_active Bot WebSocket connections open right now.',
    '# TYPE dc_bot_gateway_connections_active gauge',
    `dc_bot_gateway_connections_active ${String(activeConnections)}`,
    '# HELP dc_bot_gateway_events_dispatched_total Dispatches written, by application.',
    '# TYPE dc_bot_gateway_events_dispatched_total counter',
  ];
  for (const [application, count] of dispatchedByApplication) {
    lines.push(
      `dc_bot_gateway_events_dispatched_total{application="${application}"} ${String(count)}`,
    );
  }
  lines.push(
    '# HELP dc_bot_gateway_events_dropped_total Events lost by closing a slow socket.',
    '# TYPE dc_bot_gateway_events_dropped_total counter',
    `dc_bot_gateway_events_dropped_total ${String(eventsDropped)}`,
    '# HELP dc_bot_gateway_identifies_total Sessions started with IDENTIFY.',
    '# TYPE dc_bot_gateway_identifies_total counter',
    `dc_bot_gateway_identifies_total ${String(identifies)}`,
    '# HELP dc_bot_gateway_resumes_total Sessions resumed with RESUME.',
    '# TYPE dc_bot_gateway_resumes_total counter',
    `dc_bot_gateway_resumes_total ${String(resumes)}`,
    '# HELP dc_bot_gateway_refused_total Upgrades refused: the IP failed too many token checks.',
    '# TYPE dc_bot_gateway_refused_total counter',
    `dc_bot_gateway_refused_total ${String(refused)}`,
    '# HELP dc_bot_gateway_closes_total Connections closed by the gateway, by close code.',
    '# TYPE dc_bot_gateway_closes_total counter',
  );
  for (const [code, count] of closesByCode) {
    lines.push(`dc_bot_gateway_closes_total{code="${String(code)}"} ${String(count)}`);
  }
  lines.push(
    '# HELP dc_bot_gateway_fanout_seconds Fanout latency, from pubsub to socket.',
    '# TYPE dc_bot_gateway_fanout_seconds histogram',
  );
  for (const [index, bound] of FANOUT_BUCKETS_MS.entries()) {
    lines.push(
      `dc_bot_gateway_fanout_seconds_bucket{le="${String(bound / 1000)}"} ${String(fanoutCounts[index] ?? 0)}`,
    );
  }
  lines.push(
    `dc_bot_gateway_fanout_seconds_bucket{le="+Inf"} ${String(fanoutTotal)}`,
    `dc_bot_gateway_fanout_seconds_sum ${String(fanoutSum / 1000)}`,
    `dc_bot_gateway_fanout_seconds_count ${String(fanoutTotal)}`,
    ...readyHistogram.render(
      'dc_bot_gateway_ready_seconds',
      'From a valid IDENTIFY to its READY (ready) and its last GUILD_CREATE (total), by phase.',
    ),
    ...resumeHistogram.render(
      'dc_bot_gateway_resume_seconds',
      'From a valid RESUME to its RESUMED written, replay included, by phase.',
    ),
    '',
  );
  return lines.join('\n');
}
