/**
 * Who sends the emails (docs/10, step 7): Resend if there's a `RESEND_API_KEY`, SMTP if there's
 * an `SMTP_URL` (0.0.30, a self-hosted install, docs/14); otherwise the log, which is how
 * development and the tests work.
 *
 * **It doesn't block the request.** Sending, with its retries (resend.ts), runs in the
 * background: whoever asks to recover their password gets their response in the time the
 * database takes, not the time the provider takes, and the response time doesn't tell whether
 * the email exists. There's no persistent queue on purpose: an email lost in a restart is
 * asked for again with the same button, and the API, when closing, waits a few seconds
 * for the ones on their way (`esperarCorreos`).
 *
 * **Nobody's data in the log** when the email really goes out: the type, the language
 * and the provider's message id. The link and the address are only written without a provider and
 * outside production, which is exactly what that log is for.
 */
import { generate, type Language } from '@klang/shared';

import { composeEmail, type EmailBrand, type EmailKind } from './emails.js';
import type { EmailSender } from './resend.js';

export interface EmailLink {
  readonly type: EmailKind;
  readonly to: string;
  readonly locale: Language;
  readonly url: string;
}

interface Logger {
  info(data: object, message: string): void;
  warn(data: object, message: string): void;
  error(data: object, message: string): void;
}

export interface Mailer {
  /** Sends it in the background and returns right away. */
  deliver(link: EmailLink): void;
  /** Waits for the ones on their way, `ms` at most. */
  drain(ms: number): Promise<void>;
}

export function createMailer(options: {
  /** Resend or SMTP, and its name for the log; null without a provider. */
  readonly sender: EmailSender | null;
  readonly provider?: 'resend' | 'smtp';
  /** Klang Cloud's by default; a self-hosted install's own (emails.ts). */
  readonly brand?: EmailBrand;
  readonly production: boolean;
  readonly log: Logger;
}): Mailer {
  const { sender, production, log } = options;
  const provider = options.provider ?? 'resend';
  const inFlight = new Set<Promise<void>>();

  return {
    deliver({ type, to, locale, url }) {
      const email = composeEmail(type, locale, url, options.brand);
      if (!sender) {
        if (production) {
          log.warn({ kind: type, locale }, 'email not sent: neither RESEND_API_KEY nor SMTP_URL');
        } else {
          log.info(
            { kind: type, email: to, url, locale, subject: email.subject },
            'email without a provider: link to the log',
          );
        }
        return;
      }

      const sending = sender
        .send({
          to,
          subject: email.subject,
          html: email.html,
          text: email.text,
          idempotencyKey: `${type}/${generate().toString()}`,
        })
        .then((result) => {
          if (result.ok) {
            log.info(
              { kind: type, locale, provider, messageId: result.id, attempts: result.attempts },
              'email sent',
            );
          } else {
            log.error(
              {
                kind: type,
                locale,
                provider,
                status: result.status,
                error: result.error,
                attempts: result.attempts,
              },
              'could not send the email',
            );
          }
        })
        .catch((error: unknown) => {
          log.error(
            { kind: type, error: error instanceof Error ? error.name : 'unknown' },
            'could not send the email',
          );
        })
        .finally(() => {
          inFlight.delete(sending);
        });
      inFlight.add(sending);
    },

    async drain(ms) {
      if (inFlight.size === 0) return;
      await Promise.race([
        Promise.allSettled([...inFlight]),
        new Promise<void>((resolve) => {
          setTimeout(resolve, ms).unref();
        }),
      ]);
    },
  };
}
