/**
 * Client for Resend's REST API (docs/10, step 7), with `fetch` and without its SDK: it's a
 * single call (`POST /emails`) and this way no other dependency comes in.
 *
 * - It **retries** what may work the second time: a 429 (respecting `Retry-After`, with a
 *   cap), a 5xx or a network failure. A 4xx doesn't: the request is wrong (unverified
 *   sender, invalid address, revoked key) and repeating it doesn't fix it.
 * - Each email carries its **`Idempotency-Key`**, the same in all its attempts: if an
 *   attempt reached Resend but its response got lost, the next one doesn't send another
 *   email. Resend keeps the keys for 24 hours.
 * - What it returns carries nobody's data: Resend's message id, or the status and the
 *   error's `name` (its `message` may repeat the address).
 */

export interface OutgoingEmail {
  readonly to: string;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
  /** The same in every attempt of this email. */
  readonly idempotencyKey: string;
}

export type SendResult =
  | { readonly ok: true; readonly id: string; readonly attempts: number }
  | {
      readonly ok: false;
      /** The last HTTP status, or null if Resend wasn't even reached. */
      readonly status: number | null;
      /** The `name` of Resend's error (`validation_error`…), never its message. */
      readonly error: string;
      readonly attempts: number;
    };

export interface ResendOptions {
  readonly apiKey: string;
  readonly from: string;
  /** Only for tests: a fake Resend. */
  readonly url?: string;
  /** How many attempts in total. */
  readonly attempts?: number;
  /** The waits between attempts, in ms; if there are fewer than attempts, the last one repeats. */
  readonly waits?: readonly number[];
  /** The cap on what's waited for a `Retry-After`. */
  readonly maxWaitMs?: number;
  /** How long each attempt may take before it's given up. */
  readonly timePerAttemptMs?: number;
  /** Only for tests: don't really wait. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const RESEND_URL = 'https://api.resend.com/emails';

/**
 * Four attempts in ~40 s at most: long enough to get past a 429 spike or a Resend
 * restart, and short enough for a one-hour link to still be valid.
 */
const WAITS_MS = [2_000, 8_000, 30_000] as const;
const ATTEMPTS = 4;
const MAX_WAIT_MS = 60_000;
const TIME_PER_ATTEMPT_MS = 10_000;

const realSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/** `Retry-After` in seconds or as an HTTP date; null if it's missing or can't be understood. */
function retryAfterMs(header: string | null): number | null {
  if (header === null) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

async function errorName(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { name?: unknown };
    return typeof body.name === 'string' ? body.name.slice(0, 64) : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Who sends an email: Resend (here) or SMTP (smtp.ts), the same for the mailer. */
export interface EmailSender {
  send(email: OutgoingEmail): Promise<SendResult>;
}

export type Resend = EmailSender;

export function createResend(options: ResendOptions): Resend {
  const url = options.url ?? RESEND_URL;
  const attempts = options.attempts ?? ATTEMPTS;
  const waits = options.waits ?? WAITS_MS;
  const maxWait = options.maxWaitMs ?? MAX_WAIT_MS;
  const timePerAttempt = options.timePerAttemptMs ?? TIME_PER_ATTEMPT_MS;
  const sleep = options.sleep ?? realSleep;

  return {
    async send(email) {
      let last: SendResult = {
        ok: false,
        status: null,
        error: 'no_attempts',
        attempts: 0,
      };
      for (let attempt = 1; attempt <= attempts; attempt++) {
        let requestedWait: number | null = null;
        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${options.apiKey}`,
              'content-type': 'application/json',
              'idempotency-key': email.idempotencyKey,
            },
            body: JSON.stringify({
              from: options.from,
              to: [email.to],
              subject: email.subject,
              html: email.html,
              text: email.text,
            }),
            signal: AbortSignal.timeout(timePerAttempt),
          });
          if (response.ok) {
            const body = (await response.json().catch(() => ({}))) as { id?: unknown };
            return {
              ok: true,
              id: typeof body.id === 'string' ? body.id : 'unknown',
              attempts: attempt,
            };
          }
          last = {
            ok: false,
            status: response.status,
            error: await errorName(response),
            attempts: attempt,
          };
          const retryable = response.status === 429 || response.status >= 500;
          if (!retryable) return last;
          requestedWait = retryAfterMs(response.headers.get('retry-after'));
        } catch (error) {
          // Network down, DNS or the per-attempt time ran out: it may work on the next one.
          last = {
            ok: false,
            status: null,
            error: error instanceof Error ? error.name : 'red',
            attempts: attempt,
          };
        }
        if (attempt < attempts) {
          const byDefault = waits[Math.min(attempt - 1, waits.length - 1)] ?? 0;
          await sleep(Math.min(requestedWait ?? byDefault, maxWait));
        }
      }
      return last;
    },
  };
}
