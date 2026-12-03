/**
 * The API's mailer, set up from the env: Resend with `RESEND_API_KEY`, else SMTP with `SMTP_URL`
 * (0.0.30, a self-hosted install, docs/14), both with `EMAIL_FROM`; without either, the log
 * (mailer.ts). Klang Cloud sends with Resend.
 */
import { CLOUD_BRAND, selfBrand } from './emails.js';
import { env } from './env.js';
import { logger } from './logger.js';
import { createMailer } from './mailer.js';
import { createResend } from './resend.js';
import { createSmtp } from './smtp.js';

function sender() {
  if (env.EMAIL_FROM === undefined) return null;
  if (env.RESEND_API_KEY !== undefined) {
    return {
      provider: 'resend' as const,
      sender: createResend({ apiKey: env.RESEND_API_KEY, from: env.EMAIL_FROM }),
    };
  }
  if (env.SMTP_URL !== undefined) {
    return {
      provider: 'smtp' as const,
      sender: createSmtp({ url: env.SMTP_URL, from: env.EMAIL_FROM }),
    };
  }
  return null;
}

const configured = sender();

export const mailer = createMailer({
  sender: configured?.sender ?? null,
  ...(configured ? { provider: configured.provider } : {}),
  brand: env.KLANG_EDITION === 'self' ? selfBrand(env.WEB_ORIGIN) : CLOUD_BRAND,
  production: env.NODE_ENV === 'production',
  log: logger,
});

/** On startup: in production, without a provider, no email goes out and it should be visible. */
export function warnIfNoEmail(): void {
  if (env.NODE_ENV === 'production' && configured === null) {
    logger.warn(
      'neither RESEND_API_KEY nor SMTP_URL: no email will go out (verifying, recovering the password, changing the email)',
    );
  }
  if (env.RESEND_API_KEY !== undefined && env.SMTP_URL !== undefined) {
    logger.warn('both RESEND_API_KEY and SMTP_URL are set: email goes out through Resend');
  }
}
