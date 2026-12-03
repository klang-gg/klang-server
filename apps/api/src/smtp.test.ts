import { describe, expect, it, vi } from 'vitest';

import { composeEmail, selfBrand } from './emails.js';
import type { OutgoingEmail } from './resend.js';
import { createSmtp, type SmtpTransport } from './smtp.js';

const URL_WITH_PASSWORD = 'smtp://klang:s3cret-pass@mail.example.org:587';
const FROM = 'Klang <hi@chat.example.org>';

const EMAIL: OutgoingEmail = {
  to: 'ana@example.org',
  subject: 'Reset your password',
  html: '<p>hi</p>',
  text: 'hi',
  idempotencyKey: 'reset-password/123456',
};

/** An SMTP error as nodemailer builds it: a code, maybe a reply code, and a message with data. */
function smtpError(code: string, responseCode?: number): Error {
  return Object.assign(new Error(`550 <ana@example.org>: rejected (${URL_WITH_PASSWORD})`), {
    code,
    ...(responseCode === undefined ? {} : { responseCode }),
  });
}

function fakeTransport(results: readonly (Error | string)[]) {
  const sendMail = vi.fn<SmtpTransport['sendMail']>();
  for (const result of results) {
    if (typeof result === 'string') sendMail.mockResolvedValueOnce({ messageId: result });
    else sendMail.mockRejectedValueOnce(result);
  }
  const transport: SmtpTransport = { sendMail, close: vi.fn() };
  return { transport, sendMail };
}

const noSleep = () => Promise.resolve();

describe('createSmtp', () => {
  it('sends from EMAIL_FROM with a Message-ID built from the idempotency key', async () => {
    const { transport, sendMail } = fakeTransport(['<abc@mail.example.org>']);
    const smtp = createSmtp({ url: URL_WITH_PASSWORD, from: FROM, transport, sleep: noSleep });

    const result = await smtp.send(EMAIL);

    expect(result).toEqual({ ok: true, id: '<abc@mail.example.org>', attempts: 1 });
    expect(sendMail).toHaveBeenCalledWith({
      from: FROM,
      to: 'ana@example.org',
      subject: 'Reset your password',
      html: '<p>hi</p>',
      text: 'hi',
      messageId: '<reset-password.123456@chat.example.org>',
    });
  });

  it('retries a temporary rejection and a dropped connection, with the same Message-ID', async () => {
    const { transport, sendMail } = fakeTransport([
      smtpError('EMESSAGE', 421),
      smtpError('ECONNECTION'),
      '<ok@mail>',
    ]);
    const sleep = vi.fn((_ms: number) => Promise.resolve());
    const smtp = createSmtp({ url: URL_WITH_PASSWORD, from: FROM, transport, sleep });

    const result = await smtp.send(EMAIL);

    expect(result).toEqual({ ok: true, id: '<ok@mail>', attempts: 3 });
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([2_000, 8_000]);
    const ids = new Set(sendMail.mock.calls.map(([message]) => message.messageId));
    expect(ids.size).toBe(1);
  });

  it("doesn't retry a permanent rejection, bad credentials or a refused envelope", async () => {
    for (const error of [
      smtpError('EENVELOPE', 550),
      smtpError('EAUTH', 535),
      smtpError('EENVELOPE'),
    ]) {
      const { transport, sendMail } = fakeTransport([error, '<never@mail>']);
      const smtp = createSmtp({ url: URL_WITH_PASSWORD, from: FROM, transport, sleep: noSleep });
      const result = await smtp.send(EMAIL);
      expect(result.ok).toBe(false);
      expect(sendMail).toHaveBeenCalledTimes(1);
    }
  });

  it('gives up after four attempts, returning only the code and the reply code', async () => {
    const { transport, sendMail } = fakeTransport([
      smtpError('ETIMEDOUT'),
      smtpError('ETIMEDOUT'),
      smtpError('ETIMEDOUT'),
      smtpError('EMESSAGE', 451),
    ]);
    const smtp = createSmtp({ url: URL_WITH_PASSWORD, from: FROM, transport, sleep: noSleep });

    const result = await smtp.send(EMAIL);

    expect(result).toEqual({ ok: false, status: 451, error: 'EMESSAGE', attempts: 4 });
    expect(sendMail).toHaveBeenCalledTimes(4);
    // Nothing of the address, the password or the server's message.
    const written = JSON.stringify(result);
    expect(written).not.toContain('ana@');
    expect(written).not.toContain('s3cret');
    expect(written).not.toContain('rejected');
  });

  it('a 503 (bad sequence) is retried: the next connection may pass', async () => {
    const { transport } = fakeTransport([smtpError('EPROTOCOL', 503), '<ok@mail>']);
    const smtp = createSmtp({ url: URL_WITH_PASSWORD, from: FROM, transport, sleep: noSleep });
    expect((await smtp.send(EMAIL)).ok).toBe(true);
  });
});

/**
 * A real send to an SMTP catcher (Mailpit, docs/14): only with `MAILPIT_SMTP_URL` and
 * `MAILPIT_API_URL`, e.g. a throwaway `docker run -p 1025:1025 -p 8025:8025
 * axllent/mailpit:v1.34.0`. The self-hosting kit's run sends the API's own verification and
 * password-reset emails through it end to end.
 */
const smtpUrl = process.env['MAILPIT_SMTP_URL'];
const apiUrl = process.env['MAILPIT_API_URL'];

describe.runIf(smtpUrl !== undefined && apiUrl !== undefined)('createSmtp against Mailpit', () => {
  it('delivers the verification and the password-reset emails, as composed', async () => {
    const smtp = createSmtp({ url: smtpUrl ?? '', from: FROM });
    const brand = selfBrand('https://chat.example.org');
    const to = `smtp-test-${String(Date.now())}@example.org`;
    try {
      for (const kind of ['verify-email', 'reset-password'] as const) {
        const email = composeEmail(kind, 'en', `https://chat.example.org/${kind}/tok`, brand);
        const result = await smtp.send({ to, ...email, idempotencyKey: `${kind}/1` });
        expect(result.ok).toBe(true);
      }
    } finally {
      smtp.close();
    }

    const search = await fetch(`${apiUrl ?? ''}/api/v1/search?query=${encodeURIComponent(to)}`);
    const found = (await search.json()) as {
      messages: { Subject: string; From: { Address: string } }[];
    };
    expect(found.messages).toHaveLength(2);
    expect(found.messages.every((message) => message.From.Address === 'hi@chat.example.org')).toBe(
      true,
    );
  });
});
