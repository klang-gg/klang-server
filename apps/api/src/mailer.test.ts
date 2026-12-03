import { describe, expect, it, vi } from 'vitest';

import { selfBrand } from './emails.js';
import { createMailer } from './mailer.js';
import type { OutgoingEmail, Resend, SendResult } from './resend.js';

/** Without a key, the log; with a key, Resend behind it and nobody's data in the log. */
function logger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

const LINK = {
  type: 'reset-password',
  to: 'ana@ejemplo.com',
  locale: 'es',
  url: 'https://api.klang.gg/api/auth/reset-password/tok?callbackURL=x',
} as const;

describe('createMailer', () => {
  it('without a key and outside production, the link goes to the log', () => {
    const log = logger();
    createMailer({ sender: null, production: false, log }).deliver(LINK);
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'reset-password',
        email: 'ana@ejemplo.com',
        url: LINK.url,
        locale: 'es',
      }),
      expect.any(String),
    );
  });

  it('without a key in production, warns without the link or the address', () => {
    const log = logger();
    createMailer({ sender: null, production: true, log }).deliver(LINK);
    expect(log.info).not.toHaveBeenCalled();
    const written = JSON.stringify(log.warn.mock.calls);
    expect(written).not.toContain('ana@');
    expect(written).not.toContain('tok');
  });

  it('with a key, returns without waiting for Resend and then logs only the id', async () => {
    const log = logger();
    let release: (result: SendResult) => void = () => undefined;
    const sent: OutgoingEmail[] = [];
    const resend: Resend = {
      send: (email) => {
        sent.push(email);
        return new Promise((resolve) => (release = resolve));
      },
    };
    const mailer = createMailer({ sender: resend, production: true, log });

    mailer.deliver(LINK);
    // It has already returned and Resend hasn't answered yet.
    expect(log.info).not.toHaveBeenCalled();
    expect(sent[0]?.to).toBe('ana@ejemplo.com');
    expect(sent[0]?.html).toContain(
      'href="https://api.klang.gg/api/auth/reset-password/tok?callbackURL=x"',
    );
    expect(sent[0]?.text).toContain(LINK.url);
    expect(sent[0]?.idempotencyKey).toMatch(/^reset-password\/\d+$/);

    release({ ok: true, id: 'resend-1', attempts: 1 });
    await mailer.drain(1000);
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'resend', messageId: 'resend-1' }),
      'email sent',
    );
    const written = JSON.stringify(log.info.mock.calls);
    expect(written).not.toContain('ana@');
    expect(written).not.toContain('tok');
  });

  it('each email carries its own idempotency key', () => {
    const keys: string[] = [];
    const resend: Resend = {
      send: (email) => {
        keys.push(email.idempotencyKey);
        return Promise.resolve({ ok: true, id: 'x', attempts: 1 });
      },
    };
    const mailer = createMailer({ sender: resend, production: false, log: logger() });
    mailer.deliver(LINK);
    mailer.deliver(LINK);
    expect(new Set(keys).size).toBe(2);
  });

  it("if Resend doesn't accept it, the error is logged without anybody's data", async () => {
    const log = logger();
    const resend: Resend = {
      send: () =>
        Promise.resolve({ ok: false, status: 403, error: 'validation_error', attempts: 1 }),
    };
    const mailer = createMailer({ sender: resend, production: true, log });
    mailer.deliver(LINK);
    await mailer.drain(1000);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ status: 403, error: 'validation_error' }),
      'could not send the email',
    );
    expect(JSON.stringify(log.error.mock.calls)).not.toContain('ana@');
  });

  it('a self-hosted install brands its emails with its own address, not klang.gg', () => {
    const sent: OutgoingEmail[] = [];
    const sender: Resend = {
      send: (email) => {
        sent.push(email);
        return Promise.resolve({ ok: true, id: 'x', attempts: 1 });
      },
    };
    const mailer = createMailer({
      sender,
      provider: 'smtp',
      brand: selfBrand('https://chat.example.org'),
      production: true,
      log: logger(),
    });
    mailer.deliver(LINK);
    expect(sent[0]?.html).toContain('src="https://chat.example.org/email/logo-k.png"');
    expect(sent[0]?.html).toContain('href="https://chat.example.org"');
    expect(sent[0]?.html).not.toContain('https://klang.gg');
    expect(sent[0]?.text).toContain('Klang · https://chat.example.org');
  });
});
