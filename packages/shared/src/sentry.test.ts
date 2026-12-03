import { describe, expect, it } from 'vitest';

import { redactUrlTokens, scrubEvent, scrubBreadcrumb } from './sentry.js';

describe('scrubEvent', () => {
  it('lets out no bodies, cookies, queries or headers with credentials', () => {
    const event = scrubEvent({
      request: {
        url: 'https://api.klang.app/api/v1/gifs?q=algo%20privado',
        data: { content: 'un mensaje privado', password: 'secreta' },
        cookies: { 'better-auth.session_token': 'abc' },
        query_string: 'q=algo',
        headers: { cookie: 'x', authorization: 'Bearer y', 'user-agent': 'Chrome' },
      },
    });
    expect(event.request.data).toBeUndefined();
    expect(event.request.cookies).toBeUndefined();
    expect(event.request.query_string).toBeUndefined();
    expect(event.request.url).toBe('https://api.klang.app/api/v1/gifs');
    expect(event.request.headers).toEqual({ 'user-agent': 'Chrome' });
  });

  it('of the person it only keeps the id, and removes emails from the texts', () => {
    const event = scrubEvent({
      user: { id: '123', email: 'ana@ejemplo.com', ip_address: '1.2.3.4', username: 'ana' },
      message: 'No se pudo avisar a ana@ejemplo.com',
      exception: { values: [{ value: 'Correo repetido: luis@ejemplo.es' }] },
      extra: { contenido: 'hola' },
    });
    expect(event.user).toEqual({ id: '123' });
    expect(event.message).toBe('No se pudo avisar a [correo]');
    expect(event.exception.values[0]?.value).toBe('Correo repetido: [correo]');
    expect(event.extra).toBeUndefined();
  });

  it('drops console and typing breadcrumbs, and cleans the network ones', () => {
    const event = scrubEvent({
      breadcrumbs: [
        { category: 'console', message: 'mensaje: hola' },
        { category: 'ui.input', message: 'input[name=content]' },
        { category: 'fetch', data: { url: 'https://api.klang.app/api/v1/gifs?q=secreto' } },
      ],
    });
    expect(event.breadcrumbs).toEqual([
      { category: 'fetch', data: { url: 'https://api.klang.app/api/v1/gifs' } },
    ]);
    expect(scrubBreadcrumb({ category: 'console' })).toBeNull();
  });
});

describe('redactUrlTokens', () => {
  it('takes the one-time tokens out of the path and the query', () => {
    expect(redactUrlTokens('/api/auth/reset-password/abc123XYZ?callbackURL=%2Fx')).toBe(
      '/api/auth/reset-password/[redacted]?callbackURL=%2Fx',
    );
    expect(redactUrlTokens('/api/auth/verify-email?token=eyJhbGci.e30.sig&callbackURL=%2F')).toBe(
      '/api/auth/verify-email?token=[redacted]&callbackURL=%2F',
    );
    expect(redactUrlTokens('/api/v1/users/@me?foo=1&code=123456')).toBe(
      '/api/v1/users/@me?foo=1&code=[redacted]',
    );
  });

  it('takes an incoming webhook’s token out of its URL, whatever follows it', () => {
    const token = 'aB3_-'.repeat(12) + 'xyzw';
    expect(redactUrlTokens(`/api/webhooks/123/${token}`)).toBe('/api/webhooks/123/***');
    expect(redactUrlTokens(`/api/webhooks/123/${token}?wait=true`)).toBe(
      '/api/webhooks/123/***?wait=true',
    );
    expect(redactUrlTokens(`/api/webhooks/123/${token}/messages/9`)).toBe(
      '/api/webhooks/123/***/messages/9',
    );
    expect(redactUrlTokens(`/api/webhooks/123/${token}/github`)).toBe(
      '/api/webhooks/123/***/github',
    );
    // The ways a router could still reach it.
    expect(redactUrlTokens(`/API/Webhooks/123/${token}`)).toBe('/API/Webhooks/123/***');
    expect(redactUrlTokens(`/api//webhooks//123//${token}`)).toBe('/api//webhooks//123//***');
    const event = scrubEvent({ request: { url: `https://api.klang.gg/api/webhooks/1/${token}` } });
    expect(event.request.url).toBe('https://api.klang.gg/api/webhooks/1/***');
    expect(
      scrubBreadcrumb({ category: 'http', data: { url: `/api/webhooks/1/${token}?wait=1` } })?.data,
    ).toEqual({ url: '/api/webhooks/1/***' });
    // The aliases bots use (0.0.25).
    expect(redactUrlTokens(`/api/v10/webhooks/123/${token}?wait=true`)).toBe(
      '/api/v10/webhooks/123/***?wait=true',
    );
    expect(redactUrlTokens(`/api/v9/webhooks/123/${token}/messages/9`)).toBe(
      '/api/v9/webhooks/123/***/messages/9',
    );
  });

  it('leaves the rest alone', () => {
    expect(redactUrlTokens('/api/v1/channels/1/messages?before=2&limit=50')).toBe(
      '/api/v1/channels/1/messages?before=2&limit=50',
    );
  });

  it('a Sentry URL loses the token in the path too', () => {
    const event = scrubEvent({
      request: { url: 'https://api.klang.gg/api/auth/reset-password/tok' },
    });
    expect(event.request.url).toBe('https://api.klang.gg/api/auth/reset-password/[redacted]');
  });
});
