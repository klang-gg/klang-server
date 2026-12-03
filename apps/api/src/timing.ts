/**
 * How long each request takes and on what (docs/01, measuring a message's path).
 *
 * Every request to `/api/` carries its timing in the async context: how many statements it
 * sends to Postgres (the pool counts them, `onQuery` in db.ts) and how long each phase
 * marked with `phase()` lasts. It goes out in the `Server-Timing` header, which the browser
 * shows in the network tab (Timing) and which `infra/latency/measure.mjs` reads:
 *
 *   Server-Timing: session;dur=1.2, permissions;dur=0.1, insert;dur=7.9, db;desc="3 queries", total;dur=12.4
 *
 * Only times and a number, never what was queried nor with what. It costs one object per
 * request and one increment per query.
 *
 * Drizzle counts each statement when it's issued, in the context of whoever issues it, so
 * one that waits for a pool connection to free up isn't charged to another request. What
 * it doesn't see are the transactions' `BEGIN` and `COMMIT`: two more round trips each.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

import { redactUrlTokens } from '@klang/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';

interface Phase {
  readonly name: string;
  readonly ms: number;
}

interface Timing {
  readonly start: number;
  queries: number;
  readonly phases: Phase[];
  /** Phases started and not finished: where a request that doesn't respond is stuck. */
  readonly inProgress: string[];
}

/** Past this without responding, where it got stuck is written to the log. */
const UNANSWERED_MS = 10_000;

const storage = new AsyncLocalStorage<Timing>();
const byRequest = new WeakMap<FastifyRequest, Timing>();
const watchdogs = new WeakMap<FastifyRequest, NodeJS.Timeout>();

/** The Postgres pool calls it with every statement (db.ts). */
export function countQuery(): void {
  const timing = storage.getStore();
  if (timing) timing.queries++;
}

/**
 * Times a stretch of the request. Outside a request (a background job) it just runs it.
 * The name goes to the header as is: one word, no spaces or accents.
 */
export async function phase<T>(name: string, work: () => Promise<T>): Promise<T> {
  const timing = storage.getStore();
  if (!timing) return work();
  const start = performance.now();
  timing.inProgress.push(name);
  try {
    return await work();
  } finally {
    timing.phases.push({ name, ms: performance.now() - start });
    const i = timing.inProgress.lastIndexOf(name);
    if (i >= 0) timing.inProgress.splice(i, 1);
  }
}

function round(ms: number): string {
  return ms.toFixed(1);
}

/** The `Server-Timing` header of a timing. */
export function serverTiming(timing: Timing, now = performance.now()): string {
  const parts = timing.phases.map((f) => `${f.name};dur=${round(f.ms)}`);
  parts.push(`db;desc="${String(timing.queries)} queries"`);
  parts.push(`total;dur=${round(now - timing.start)}`);
  return parts.join(', ');
}

/**
 * Hooks the timing into Fastify. It goes **before** the global rate limit (server.ts),
 * which is where the session is resolved: that way it also counts what it costs to know
 * who's calling.
 *
 * The context is opened in `preHandler` and not in `onRequest`: the body is read between
 * the two, through stream events, and what's opened before doesn't always reach the route.
 */
export function registerTiming(app: FastifyInstance): void {
  app.addHook('preHandler', (request, _reply, done) => {
    if (!request.url.startsWith('/api/') || request.method === 'OPTIONS') {
      done();
      return;
    }
    const timing: Timing = {
      start: performance.now(),
      queries: 0,
      phases: [],
      inProgress: [],
    };
    byRequest.set(request, timing);
    // A request that doesn't respond hangs without leaving a trace: this says which one and
    // in what phase (the finished ones and the ones still open). Event ones (SSE) last on
    // purpose and don't count.
    if (!request.url.endsWith('/events')) {
      const watchdog = setTimeout(() => {
        request.log.warn(
          {
            url: redactUrlTokens(request.url),
            method: request.method,
            inProgress: timing.inProgress,
            phases: timing.phases,
            queries: timing.queries,
          },
          'request without response',
        );
      }, UNANSWERED_MS);
      watchdog.unref();
      watchdogs.set(request, watchdog);
    }
    storage.enterWith(timing);
    done();
  });

  app.addHook('onResponse', (request, _reply, done) => {
    const watchdog = watchdogs.get(request);
    if (watchdog) clearTimeout(watchdog);
    done();
  });
  app.addHook('onRequestAbort', (request, done) => {
    const watchdog = watchdogs.get(request);
    if (watchdog) clearTimeout(watchdog);
    done();
  });

  app.addHook('onSend', (request, reply, payload, done) => {
    const timing = byRequest.get(request);
    if (timing) {
      reply.header('server-timing', serverTiming(timing));
      // So the web can read it (Performance API and the network tab), being another origin.
      const origin = reply.getHeader('access-control-allow-origin');
      if (typeof origin === 'string') reply.header('timing-allow-origin', origin);
    }
    done(null, payload);
  });
}
