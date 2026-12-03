/**
 * Sending email over SMTP (Klang 0.0.30, docs/14): what a self-hosted install uses when it has
 * no Resend account. `SMTP_URL` is a connection URL (`smtp://user:pass@host:587` with
 * STARTTLS, `smtps://user:pass@host:465` with TLS from the start), handled by nodemailer.
 *
 * It behaves like the Resend client (resend.ts), so the mailer doesn't tell them apart:
 *
 * - It **retries** what may work the second time: a temporary rejection (a 4xx reply) or a
 *   connection that failed or timed out. A permanent one (5xx: unknown recipient, sender not
 *   allowed, bad credentials) doesn't: repeating it changes nothing.
 * - What it returns carries nobody's data: the server's message id, or nodemailer's error
 *   code (`EAUTH`, `ECONNECTION`…) and the SMTP reply code. Never the error's message, which
 *   may repeat the address, and never the URL, which carries the password.
 * - SMTP has no idempotency key: each email gets a `Message-ID` built from its key, so a
 *   retry after a lost reply is at least the same message for the recipient's mail server.
 */
import { createTransport } from 'nodemailer';

import type { EmailSender, OutgoingEmail, SendResult } from './resend.js';

/** The part of nodemailer's transport this module uses: tests pass a fake one. */
export interface SmtpTransport {
  sendMail(message: {
    from: string;
    to: string;
    subject: string;
    html: string;
    text: string;
    messageId: string;
  }): Promise<{ messageId?: string | undefined }>;
  close(): void;
}

export interface SmtpOptions {
  /** `smtp://…` or `smtps://…`. Never logged. */
  readonly url: string;
  readonly from: string;
  /** Only for tests: a fake transport. */
  readonly transport?: SmtpTransport;
  /** How many attempts in total. */
  readonly attempts?: number;
  /** The waits between attempts, in ms; if there are fewer than attempts, the last one repeats. */
  readonly waits?: readonly number[];
  /** Only for tests: don't really wait. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** The same budget as Resend's: four attempts in ~40 s, so a one-hour link is still valid. */
const WAITS_MS = [2_000, 8_000, 30_000] as const;
const ATTEMPTS = 4;

const realSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/** The domain of the sender's address, for the `Message-ID` (`Klang <hi@example.org>`). */
function senderDomain(from: string): string {
  const match = /@([A-Za-z0-9.-]+)>?\s*$/.exec(from);
  return match?.[1] ?? 'localhost';
}

interface SmtpError {
  readonly code?: unknown;
  readonly responseCode?: unknown;
}

function failure(error: unknown, attempt: number): SendResult & { readonly ok: false } {
  const { code, responseCode } = (error ?? {}) as SmtpError;
  return {
    ok: false,
    status: typeof responseCode === 'number' ? responseCode : null,
    error: typeof code === 'string' ? code.slice(0, 32) : 'unknown',
    attempts: attempt,
  };
}

/**
 * RFC 5321: a 5yz reply is a permanent rejection and a 4yz one a transient one. 503 (bad
 * sequence of commands) is about the session, not the message: a new connection may pass.
 */
function isPermanent(responseCode: number): boolean {
  return responseCode >= 500 && responseCode < 600 && responseCode !== 503;
}

function nodemailerTransport(url: string): SmtpTransport {
  return createTransport({
    url,
    // Never on: their output includes the credentials and the addresses.
    logger: false,
    debug: false,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
}

export function createSmtp(options: SmtpOptions): EmailSender & { close(): void } {
  const transport = options.transport ?? nodemailerTransport(options.url);
  const attempts = options.attempts ?? ATTEMPTS;
  const waits = options.waits ?? WAITS_MS;
  const sleep = options.sleep ?? realSleep;
  const domain = senderDomain(options.from);

  return {
    async send(email: OutgoingEmail): Promise<SendResult> {
      // `reset-password/123…` → `<reset-password.123…@example.org>`.
      const messageId = `<${email.idempotencyKey.replace(/[^A-Za-z0-9.-]/g, '.')}@${domain}>`;
      let last: SendResult = { ok: false, status: null, error: 'no_attempts', attempts: 0 };
      for (let attempt = 1; attempt <= attempts; attempt++) {
        try {
          const info = await transport.sendMail({
            from: options.from,
            to: email.to,
            subject: email.subject,
            html: email.html,
            text: email.text,
            messageId,
          });
          return {
            ok: true,
            id: typeof info.messageId === 'string' ? info.messageId.slice(0, 200) : messageId,
            attempts: attempt,
          };
        } catch (error) {
          const failed = failure(error, attempt);
          last = failed;
          if (failed.status !== null && isPermanent(failed.status)) return failed;
          // Bad credentials or a refused envelope don't fix themselves either.
          if (failed.error === 'EAUTH' || failed.error === 'EENVELOPE') return failed;
        }
        if (attempt < attempts) {
          await sleep(waits[Math.min(attempt - 1, waits.length - 1)] ?? 0);
        }
      }
      return last;
    },
    close() {
      transport.close();
    },
  };
}
