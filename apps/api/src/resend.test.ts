import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createResend, type OutgoingEmail } from './resend.js';

/**
 * The Resend client against a fake Resend (a local HTTP server): what it sends, what it
 * retries and what it doesn't. Waits aren't really waited: they're recorded.
 */
interface Received {
  readonly headers: IncomingHttpHeaders;
  readonly body: Record<string, unknown>;
}

interface ScriptedResponse {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

let server: Server;
let url: string;
let received: Received[] = [];
let script: ScriptedResponse[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    let data = '';
    request.on('data', (chunk: Buffer) => (data += chunk.toString()));
    request.on('end', () => {
      received.push({
        headers: request.headers,
        body: JSON.parse(data) as Record<string, unknown>,
      });
      const next = script.shift() ?? { status: 200, body: { id: 'por-defecto' } };
      response.writeHead(next.status, {
        'content-type': 'application/json',
        ...next.headers,
      });
      response.end(JSON.stringify(next.body ?? {}));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/emails`;
});

afterAll(async () => {
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
});

beforeEach(() => {
  received = [];
  script = [];
});

const EMAIL: OutgoingEmail = {
  to: 'ana@ejemplo.com',
  subject: 'Confirma tu correo en Klang',
  html: '<p>hola</p>',
  text: 'hola',
  idempotencyKey: 'verify-email/123',
};

function client(waits: number[] = []) {
  return createResend({
    apiKey: 're_prueba',
    from: 'Klang <hi@mail.klang.gg>',
    url,
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
  });
}

describe('Resend client', () => {
  it('sends the email with the key, the idempotency, the html and the text', async () => {
    script = [{ status: 200, body: { id: 'abc-123' } }];
    const result = await client().send(EMAIL);

    expect(result).toEqual({ ok: true, id: 'abc-123', attempts: 1 });
    expect(received).toHaveLength(1);
    const [first] = received;
    expect(first?.headers.authorization).toBe('Bearer re_prueba');
    expect(first?.headers['idempotency-key']).toBe('verify-email/123');
    expect(first?.body).toEqual({
      from: 'Klang <hi@mail.klang.gg>',
      to: ['ana@ejemplo.com'],
      subject: 'Confirma tu correo en Klang',
      html: '<p>hola</p>',
      text: 'hola',
    });
  });

  it('a 429 is retried, with the Retry-After wait and the same idempotency', async () => {
    script = [
      { status: 429, body: { name: 'rate_limit_exceeded' }, headers: { 'retry-after': '3' } },
      { status: 200, body: { id: 'segundo' } },
    ];
    const waits: number[] = [];
    const result = await client(waits).send(EMAIL);

    expect(result).toEqual({ ok: true, id: 'segundo', attempts: 2 });
    expect(waits).toEqual([3000]);
    expect(received.map((r) => r.headers['idempotency-key'])).toEqual([
      'verify-email/123',
      'verify-email/123',
    ]);
  });

  it('a 5xx is retried up to four times, with growing waits, and then gives up', async () => {
    script = Array.from({ length: 4 }, () => ({
      status: 503,
      body: { name: 'internal_server_error' },
    }));
    const waits: number[] = [];
    const result = await client(waits).send(EMAIL);

    expect(result).toEqual({
      ok: false,
      status: 503,
      error: 'internal_server_error',
      attempts: 4,
    });
    expect(received).toHaveLength(4);
    expect(waits).toEqual([2000, 8000, 30000]);
  });

  it('an excessive Retry-After is capped', async () => {
    script = [
      { status: 429, headers: { 'retry-after': '3600' } },
      { status: 200, body: { id: 'x' } },
    ];
    const waits: number[] = [];
    await client(waits).send(EMAIL);
    expect(waits).toEqual([60_000]);
  });

  it('a 4xx is not retried, and only the name is kept from the error', async () => {
    script = [
      {
        status: 422,
        body: { name: 'validation_error', message: 'Invalid `to` field: ana@ejemplo.com' },
      },
    ];
    const waits: number[] = [];
    const result = await client(waits).send(EMAIL);

    expect(result).toEqual({ ok: false, status: 422, error: 'validation_error', attempts: 1 });
    expect(JSON.stringify(result)).not.toContain('ana@');
    expect(received).toHaveLength(1);
    expect(waits).toEqual([]);
  });

  it('without network, it retries and ends up saying it did not arrive', async () => {
    const waits: number[] = [];
    const resend = createResend({
      apiKey: 're_prueba',
      from: 'Klang <hi@mail.klang.gg>',
      // A port where nobody listens.
      url: 'http://127.0.0.1:1/emails',
      attempts: 2,
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    const result = await resend.send(EMAIL);
    expect(result).toMatchObject({ ok: false, status: null, attempts: 2 });
    expect(waits).toEqual([2000]);
  });
});
