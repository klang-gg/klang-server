/**
 * Interactions delivered over HTTP (Klang 0.0.26, U5; docs/12, 6.2, 12.4 and 12.5; docs/09,
 * outbound requests to interactions URLs; docs/01, the interaction's path): how "serverless"
 * bots (a Cloudflare Worker, a Lambda) get them.
 *
 * **The request**, as Discord makes it, so its libraries (`discord-interactions` and the others)
 * verify it unchanged: a `POST` of the interaction's JSON with `Content-Type: application/json`,
 * `X-Signature-Timestamp` (Unix seconds) and `X-Signature-Ed25519`, the hex Ed25519 signature of
 * `timestamp + body` with the application's **private** key (app-signing-keys.ts); the bot checks
 * it with the public one the portal shows. Our own User-Agent.
 *
 * **The defences of link previews** (link-previews/network.ts, `safePost`): https only (http
 * only to the machine itself, with `INTERACTIONS_ALLOW_LOCAL`, development and tests), no user
 * or password in the URL, the usual port, the name resolved here and every address on the
 * Internet (no private, loopback, link-local or metadata ones), the connection to the checked
 * address, **no redirect followed**, the answer read up to 256 KiB and a strict deadline.
 *
 * **Where it runs**: in the API that created the interaction, right after storing it
 * (`deliverInteraction`), without making the person's `POST` wait. Why not a queue: the bot has
 * 3 seconds from the interaction's creation, the payload is already built in memory, and a queue
 * would add a hop (and a process) to the one path where latency is the product. Several APIs
 * are fine: each one delivers its own interactions, once. A process that dies with requests on
 * their way loses them, but nothing is left hanging: the deadline sweep (U6,
 * interaction-responses.ts) tells the person "the app didn't respond" 3 seconds after, from
 * whichever API holds its lock. On a normal shutdown the API waits for them (`drain…`, index.ts).
 *
 * **The answer**: the body of a 2xx **is** the callback (`respondToInteraction`, U6), with the
 * same validation, events and race as `POST …/callback`. A 2xx with no body is Discord's way of
 * saying "I answered through the callback" (its docs: respond with a 202 and no body): nothing is
 * failed, and if no callback comes the sweep fails it at the 3 seconds. Anything else (an error
 * status, a body that isn't a callback, too large, too late, a network error) is
 * `failInteraction`: "the app didn't respond" to the person. If the bot had already answered
 * through the callback, that does nothing (`interaction-ack:{id}`, `SET NX`). **No retries**: as in
 * Discord, an interaction is delivered once.
 *
 * **Caps**, so one bot (or a slow URL) can't hold the API's sockets: 50 requests on their way per
 * application and 500 per process; past them, the interaction fails at once.
 *
 * **Saving a URL** (`checkInteractionsEndpoint`): Discord's check, from the same code. A correctly
 * signed `PING` (type 1) has to get `200` with `{"type":1}`, and one with a bad signature `401`.
 * Otherwise the URL isn't saved, and the error says which part failed (`InteractionsUrlCheck`).
 */
import { randomBytes, type KeyObject } from 'node:crypto';

import { compatId, type ApiAnyInteraction } from '@klang/bot-api';
import { and, eq, isNull, schema } from '@klang/db';
import { ErrorCode, generate, type InteractionsUrlCheck } from '@klang/shared';
import { signInteraction, type InteractionRecord } from '@klang/shared/server-only';
import type { FastifyBaseLogger } from 'fastify';

import { ensureVerifyKey, signingKeyOf } from './app-signing-keys.js';
import { BotApiResponseError } from './bot-rest/plugin.js';
import { forgetApplicationCatalogues } from './command-catalogue.js';
import { db } from './db.js';
import { env } from './env.js';
import { ApiError } from './errors.js';
import { failInteraction, respondToInteraction } from './interaction-responses.js';
import { isLoopback } from './link-previews/addresses.js';
import { FetchFailure, checkUrl, safePost, type Resolver } from './link-previews/network.js';

/** Who's asking, in every request to a bot's URL. */
export const INTERACTIONS_USER_AGENT = 'Klang-Interactions/1.0 (+https://klang.gg)';

/** The most of a bot's answer that's read: a callback with a 4000-character message and embeds fits. */
export const MAX_ANSWER_BYTES = 256 * 1024;
/** Requests on their way at once, per application and per process. */
export const MAX_IN_FLIGHT_PER_APPLICATION = 50;
export const MAX_IN_FLIGHT = 500;
/** Each request of the URL's check: a cold start (a Lambda) gets a bit more than an interaction. */
export const CHECK_TIMEOUT_MS = 5000;

// --- The URL ----------------------------------------------------------------------------------

function withoutBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/**
 * The URL to send to, or `null` if Klang never sends there: https (with the link previews' rules:
 * no credentials, the usual port, a real domain); http only to the machine itself with
 * `allowLocal` (`INTERACTIONS_ALLOW_LOCAL`, which also opens its ports). Where the name points is
 * checked when sending (`safePost`).
 */
export function interactionsEndpointUrl(text: string, allowLocal: boolean): URL | null {
  let url: URL;
  try {
    url = checkUrl(text, allowLocal);
  } catch {
    return null;
  }
  if (url.protocol === 'https:') return url;
  const host = withoutBrackets(url.hostname);
  return allowLocal && (host === 'localhost' || isLoopback(host)) ? url : null;
}

/** For the tests: who resolves the names (the system's otherwise). */
let resolver: Resolver | undefined;
export function setInteractionsResolverForTests(next: Resolver | undefined): void {
  resolver = next;
}

/** The headers of a signed request: the signature is over `timestamp + body`, exactly. */
function signedHeaders(key: KeyObject, body: string, badSignature = false): Record<string, string> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  // A bad one is still a well-formed signature (128 hex characters), of something else.
  const signature = signInteraction(key, timestamp, badSignature ? `${body} ` : body);
  return {
    'content-type': 'application/json',
    accept: 'application/json',
    'user-agent': INTERACTIONS_USER_AGENT,
    'x-signature-ed25519': signature,
    'x-signature-timestamp': timestamp,
  };
}

function post(url: URL, key: KeyObject, body: string, signal: AbortSignal, bad = false) {
  return safePost(url, {
    body,
    headers: signedHeaders(key, body, bad),
    signal,
    maxBytes: MAX_ANSWER_BYTES,
    allowLocal: env.INTERACTIONS_ALLOW_LOCAL,
    ...(resolver === undefined ? {} : { resolver }),
  });
}

// --- Delivering an interaction ----------------------------------------------------------------

const inFlightByApplication = new Map<string, number>();
let inFlight = 0;
const running = new Set<Promise<unknown>>();

/** Why a delivery ended as it did, for the logs and the tests. */
export type HttpDeliveryOutcome =
  | 'answered'
  | 'answered_by_callback'
  | 'refused_answer'
  | 'error_status'
  | 'not_a_callback'
  | 'too_large'
  | 'unreachable'
  | 'timeout'
  | 'no_url'
  | 'no_key'
  | 'busy';

export interface HttpDelivery {
  readonly record: InteractionRecord;
  /** The interaction in Discord's shape, built once (the same that goes by gateway). */
  readonly payload: ApiAnyInteraction;
  readonly url: string;
  readonly log: FastifyBaseLogger;
}

/**
 * Sends the interaction to the bot's URL **without waiting** (the person's `POST` doesn't), within
 * the caps. Returns whether it went out (`false`: over a cap, and it failed at once).
 */
export function deliverByHttp(delivery: HttpDelivery): boolean {
  const { record, log } = delivery;
  const forApplication = inFlightByApplication.get(record.applicationId) ?? 0;
  if (inFlight >= MAX_IN_FLIGHT || forApplication >= MAX_IN_FLIGHT_PER_APPLICATION) {
    log.warn(
      { applicationId: record.applicationId, inFlight, forApplication },
      'interaction: too many HTTP deliveries on their way, failed at once',
    );
    void failInteraction(record).catch((error: unknown) => {
      log.error({ err: error }, 'interaction: could not fail an HTTP delivery');
    });
    return false;
  }
  inFlight++;
  inFlightByApplication.set(record.applicationId, forApplication + 1);
  const task = deliver(delivery)
    .catch((error: unknown) => {
      log.error({ err: error, interactionId: record.id }, 'interaction: HTTP delivery failed');
    })
    .finally(() => {
      inFlight--;
      const left = (inFlightByApplication.get(record.applicationId) ?? 1) - 1;
      if (left <= 0) inFlightByApplication.delete(record.applicationId);
      else inFlightByApplication.set(record.applicationId, left);
      running.delete(task);
    });
  running.add(task);
  return true;
}

/**
 * Waits (at most `ms`) for the deliveries on their way: on a normal shutdown, so a deploy doesn't
 * cut bots off mid-answer. Each one has 3 seconds at most anyway.
 */
export async function drainInteractionDeliveries(ms: number): Promise<void> {
  if (running.size === 0) return;
  await Promise.race([
    Promise.allSettled([...running]),
    new Promise((resolve) => setTimeout(resolve, ms).unref()),
  ]);
}

/** How many deliveries are on their way in this process (the tests look). */
export function interactionDeliveriesInFlight(): number {
  return inFlight;
}

async function deliver(delivery: HttpDelivery): Promise<HttpDeliveryOutcome> {
  const { record, log } = delivery;
  const started = performance.now();
  const outcome = await attempt(delivery);
  const ms = Math.round(performance.now() - started);
  const failed = outcome !== 'answered' && outcome !== 'answered_by_callback';
  if (failed && outcome !== 'refused_answer') await failInteraction(record);
  log[failed ? 'info' : 'debug'](
    { interactionId: record.id, applicationId: record.applicationId, outcome, ms },
    'interaction delivered by HTTP',
  );
  return outcome;
}

async function attempt(delivery: HttpDelivery): Promise<HttpDeliveryOutcome> {
  const { record, log } = delivery;
  const url = interactionsEndpointUrl(delivery.url, env.INTERACTIONS_ALLOW_LOCAL);
  if (url === null) return 'no_url';
  const key = await signingKeyOf(record.applicationId);
  if (key === null) return 'no_key';
  // 3 seconds from the interaction's creation, not from here.
  const left = record.deadline - Date.now();
  if (left <= 0) return 'timeout';

  let answer;
  try {
    answer = await post(url, key, JSON.stringify(delivery.payload), AbortSignal.timeout(left));
  } catch (error) {
    if (error instanceof FetchFailure && error.message.includes('took too long')) return 'timeout';
    log.debug(
      { interactionId: record.id, err: error instanceof FetchFailure ? error.message : error },
      'interaction: the bot’s URL could not be reached',
    );
    return 'unreachable';
  }
  if (answer.status < 200 || answer.status >= 300) return 'error_status';
  if (answer.tooLarge) return 'too_large';
  const text = answer.body.toString('utf8').trim();
  // "I answer through the callback" (a 202 with no body, in Discord's words): its own answer, or
  // the sweep's timeout at the 3 seconds, decide.
  if (text === '') return 'answered_by_callback';

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return 'not_a_callback';
  }
  try {
    await respondToInteraction(record, body, { withResponse: false, log });
    return 'answered';
  } catch (error) {
    if (!(error instanceof BotApiResponseError)) throw error;
    log.info(
      {
        interactionId: record.id,
        applicationId: record.applicationId,
        answer: error.response.body,
      },
      'interaction: the bot’s HTTP answer was refused',
    );
    // A refused answer fails it, unless someone already decided (a callback won, or the timeout):
    // `failInteraction` only claims what's still unclaimed.
    await failInteraction(record);
    return 'refused_answer';
  }
}

// --- Saving a URL: Discord's check ------------------------------------------------------------

/** The URL's check failed: `INTERACTIONS_URL_INVALID` with which part (and what it answered). */
export class InteractionsUrlError extends ApiError {
  constructor(
    readonly check: InteractionsUrlCheck,
    readonly answered: number | null = null,
  ) {
    super(ErrorCode.INTERACTIONS_URL_INVALID, 400, {
      check,
      ...(answered === null ? {} : { status: answered }),
    });
  }
}

function failureCheck(error: unknown): InteractionsUrlCheck {
  if (!(error instanceof FetchFailure)) return 'unreachable';
  if (error.message.includes('closed address')) return 'closed_address';
  // `port 8443 not allowed`, not a host that happens to contain the word (support.example.com).
  if (/^port \S* not allowed$/.test(error.message)) return 'invalid_url';
  if (error.message.includes('took too long')) return 'timeout';
  return 'unreachable';
}

/**
 * Refuses at once a URL Klang never sends to (`invalid_url`), before spending the check's bucket:
 * no request goes out for it.
 */
export function assertSendableUrl(text: string): void {
  if (interactionsEndpointUrl(text, env.INTERACTIONS_ALLOW_LOCAL) === null) {
    throw new InteractionsUrlError('invalid_url');
  }
}

/** A `PING` as Discord sends it to check a URL: no person, no channel, a token that opens nothing. */
function pingBody(applicationId: bigint): string {
  return JSON.stringify({
    id: compatId(generate()),
    application_id: compatId(applicationId),
    type: 1,
    token: randomBytes(72).toString('base64url'),
    version: 1,
  });
}

async function send(url: URL, key: KeyObject, body: string, bad: boolean) {
  try {
    return await post(url, key, body, AbortSignal.timeout(CHECK_TIMEOUT_MS), bad);
  } catch (error) {
    throw new InteractionsUrlError(failureCheck(error));
  }
}

/**
 * Discord's check of an interactions URL, signed with the application's key (made if it had
 * none): a valid `PING` → `200` with `{"type":1}`, then a badly signed one → `401`. Throws
 * `InteractionsUrlError` with the part that failed; returns the URL as it'll be stored.
 */
export async function checkInteractionsEndpoint(
  text: string,
  application: { readonly id: bigint; readonly verifyKey: string | null },
): Promise<string> {
  const url = interactionsEndpointUrl(text, env.INTERACTIONS_ALLOW_LOCAL);
  if (url === null) throw new InteractionsUrlError('invalid_url');
  await ensureVerifyKey(application);
  const key = await signingKeyOf(application.id.toString());
  if (key === null) throw new Error('the application’s signing key does not open');

  const good = await send(url, key, pingBody(application.id), false);
  let pong: unknown = null;
  try {
    pong = JSON.parse(good.body.toString('utf8'));
  } catch {
    // Not JSON: not a PONG.
  }
  const isPong =
    typeof pong === 'object' && pong !== null && (pong as { type?: unknown }).type === 1;
  if (good.status !== 200 || good.tooLarge || !isPong) {
    throw new InteractionsUrlError('ping', good.status);
  }

  const bad = await send(url, key, pingBody(application.id), true);
  if (bad.status !== 401) throw new InteractionsUrlError('bad_signature', bad.status);
  return url.href;
}

/**
 * Saves (or clears, with `null`) an application's interactions URL, after the check. Its command
 * catalogues go (here and, by Valkey, in the other APIs): the next interaction already goes the
 * new way. Returns the URL stored.
 */
export async function setInteractionsEndpoint(
  application: { readonly id: bigint; readonly verifyKey: string | null },
  url: string | null,
): Promise<string | null> {
  const stored = url === null ? null : await checkInteractionsEndpoint(url, application);
  await db
    .update(schema.applications)
    .set({ interactionsEndpointUrl: stored })
    .where(and(eq(schema.applications.id, application.id), isNull(schema.applications.deletedAt)));
  await forgetApplicationCatalogues(application.id);
  return stored;
}
