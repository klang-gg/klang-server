/**
 * Metrics in Prometheus exposition format, written by hand.
 *
 * They're three numbers and a few histograms; a whole dependency for this doesn't pay for
 * itself. If labels, native percentiles or a shared registry are ever needed, it's
 * swapped for `prom-client` without touching whoever uses them.
 */
import {
  createLatencyHistogram,
  createTimingWindow,
  type TimingSample,
  type TimingWindow,
} from '@klang/gateway-core';

const FANOUT_BUCKETS_MS = [1, 5, 10, 25, 50, 100, 250, 1000] as const;

let activeConnections = 0;
let eventsDispatched = 0;
let eventsDropped = 0;
let connectionsRejected = 0;

const fanoutCounts = new Array<number>(FANOUT_BUCKETS_MS.length).fill(0);
let fanoutTotal = 0;
let fanoutSum = 0;

/**
 * How long a handshake takes, by phase (Klang 0.0.26, docs/01, "Medir el READY"): the
 * histograms for `/metrics` and the windows `index.ts` logs every ten minutes as `ready timing`.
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

export function eventDispatched(): void {
  eventsDispatched++;
}

/** A socket that couldn't keep up and has been closed due to backpressure. */
export function eventDropped(): void {
  eventsDropped++;
}

/** A connection rejected at the door by the per-IP limit (docs/01). */
export function connectionRejected(): void {
  connectionsRejected++;
}

/** Milliseconds between the event arriving over pubsub and it being written to the sockets. */
export function fanoutObserved(milliseconds: number): void {
  fanoutTotal++;
  fanoutSum += milliseconds;

  for (const [index, bound] of FANOUT_BUCKETS_MS.entries()) {
    if (milliseconds <= bound) fanoutCounts[index] = (fanoutCounts[index] ?? 0) + 1;
  }
}

/** A valid IDENTIFY until its READY was written, by phase. */
export function readyObserved(sample: TimingSample): void {
  readyHistogram.observe(sample);
  handshakeWindows.identify.observe(sample);
}

/** A valid RESUME until its RESUMED was written (the replay included), by phase. */
export function resumeObserved(sample: TimingSample): void {
  resumeHistogram.observe(sample);
  handshakeWindows.resume.observe(sample);
}

export function render(): string {
  const lines: string[] = [
    '# HELP dc_gateway_connections_active WebSocket connections open right now.',
    '# TYPE dc_gateway_connections_active gauge',
    `dc_gateway_connections_active ${String(activeConnections)}`,
    '# HELP dc_gateway_events_dispatched_total Events written to some socket.',
    '# TYPE dc_gateway_events_dispatched_total counter',
    `dc_gateway_events_dispatched_total ${String(eventsDispatched)}`,
    '# HELP dc_gateway_events_dropped_total Events lost by closing a slow socket.',
    '# TYPE dc_gateway_events_dropped_total counter',
    `dc_gateway_events_dropped_total ${String(eventsDropped)}`,
    '# HELP dc_gateway_connections_rejected_total Connections rejected by the per-IP limit.',
    '# TYPE dc_gateway_connections_rejected_total counter',
    `dc_gateway_connections_rejected_total ${String(connectionsRejected)}`,
    '# HELP dc_gateway_fanout_seconds Fanout latency, from pubsub to socket.',
    '# TYPE dc_gateway_fanout_seconds histogram',
  ];

  for (const [index, bound] of FANOUT_BUCKETS_MS.entries()) {
    lines.push(
      `dc_gateway_fanout_seconds_bucket{le="${String(bound / 1000)}"} ${String(fanoutCounts[index] ?? 0)}`,
    );
  }

  lines.push(
    `dc_gateway_fanout_seconds_bucket{le="+Inf"} ${String(fanoutTotal)}`,
    `dc_gateway_fanout_seconds_sum ${String(fanoutSum / 1000)}`,
    `dc_gateway_fanout_seconds_count ${String(fanoutTotal)}`,
    ...readyHistogram.render(
      'dc_gateway_ready_seconds',
      'From a valid IDENTIFY to its READY written, by phase.',
    ),
    ...resumeHistogram.render(
      'dc_gateway_resume_seconds',
      'From a valid RESUME to its RESUMED written, replay included, by phase.',
    ),
    '',
  );

  return lines.join('\n');
}
