import { describe, expect, it } from 'vitest';

import { cspToString, headersFile, webCsp, adminCsp, type WebOrigins } from './csp.js';

const origins: WebOrigins = {
  api: 'https://api.klang.app',
  gateway: 'wss://gateway.klang.app/?v=1&encoding=json',
  attachments: 'https://cdn.klang.app/klang-attachments',
  livekit: 'wss://klang.livekit.cloud',
};

describe('webCsp', () => {
  const policy = webCsp(origins);

  it('lets nothing run that does not come from the web itself or Stripe.js', () => {
    // No `blob:`: the RNNoise AudioWorklet is a file of the web itself (docs/09). Stripe.js,
    // for the embedded Checkout (0.0.29), from Stripe's own origins only.
    expect(policy['script-src']).toEqual([
      "'self'",
      "'wasm-unsafe-eval'",
      'https://js.stripe.com',
      'https://*.js.stripe.com',
    ]);
    expect(policy['object-src']).toEqual(["'none'"]);
    expect(policy['base-uri']).toEqual(["'none'"]);
    expect(policy['frame-ancestors']).toEqual(["'none'"]);
  });

  it('uploads files to the R2 S3 API, which is not the domain they are read from', () => {
    const withR2 = webCsp({
      ...origins,
      uploads: 'https://c3585c805d2492b4dd1837475e0dfcc5.r2.cloudflarestorage.com',
    });
    expect(withR2['connect-src']).toContain(
      'https://c3585c805d2492b4dd1837475e0dfcc5.r2.cloudflarestorage.com',
    );
    // With the exact host, not a wildcard: `*.r2.cloudflarestorage.com` would allow
    // uploading to any account's buckets.
    expect(withR2['connect-src']?.some((o) => o.includes('*'))).toBe(false);
  });

  it('connects to the API, the gateway, LiveKit (ws and https), the attachments and Stripe, and nothing else', () => {
    expect(policy['connect-src']).toEqual([
      "'self'",
      'https://api.klang.app',
      'wss://gateway.klang.app',
      'wss://klang.livekit.cloud',
      'https://klang.livekit.cloud',
      'https://cdn.klang.app',
      'https://api.stripe.com',
    ]);
  });

  it('with the image proxy (0.0.25), images from other sites only through it', () => {
    const proxied = webCsp({ ...origins, imageProxy: 'https://img.klangcdn.com' });
    expect(proxied['img-src']).toEqual([
      "'self'",
      'data:',
      'blob:',
      'https://img.klangcdn.com',
      'https://cdn.klang.app',
      'https://klipy.com',
      'https://*.klipy.com',
      'https://images.igdb.com',
      'https://*.stripe.com',
    ]);
    expect(proxied['img-src']).not.toContain('https:');
  });

  it('without the proxy (a build for an API without it), images from any https, as before', () => {
    expect(policy['img-src']).toContain('https://cdn.klang.app');
    expect(policy['img-src']).toContain('https://*.klipy.com');
    expect(policy['img-src']).toContain('https:');
    expect(policy['img-src']).not.toContain('http:');
    // Game covers, named explicitly (docs/09).
    expect(policy['img-src']).toContain('https://images.igdb.com');
    expect(policy['media-src']).toEqual([
      "'self'",
      'blob:',
      'https://cdn.klang.app',
      'https://klipy.com',
      'https://*.klipy.com',
    ]);
  });

  it('frames attachment PDFs, Stripe payment and YouTube and Vimeo videos, and nothing else', () => {
    expect(policy['frame-src']).toEqual([
      'https://cdn.klang.app',
      'https://js.stripe.com',
      'https://*.js.stripe.com',
      'https://hooks.stripe.com',
      'https://www.youtube-nocookie.com',
      'https://player.vimeo.com',
    ]);
    // Polar's checkout is gone, and so is Stripe's embedded Checkout page (0.0.29).
    expect(cspToString(policy)).not.toContain('polar.sh');
    expect(cspToString(policy)).not.toContain('checkout.stripe.com');
  });

  it('with Sentry, lets it send errors to its origin', () => {
    const withSentry = webCsp({
      ...origins,
      sentryDsn: 'https://abc123@o42.ingest.de.sentry.io/7',
    });
    expect(withSentry['connect-src']).toContain('https://o42.ingest.de.sentry.io');
  });
});

describe('webCsp of a self-hosted install (0.0.30, docs/14)', () => {
  it('has nothing of Stripe: no billing, so no Stripe.js, frames, API or images', () => {
    const policy = cspToString(webCsp({ ...origins, stripe: false }));
    expect(policy).not.toContain('stripe');
    expect(webCsp({ ...origins, stripe: false })['script-src']).toEqual([
      "'self'",
      "'wasm-unsafe-eval'",
    ]);
    // Klang Cloud's, as before.
    expect(webCsp({ ...origins, stripe: true })).toEqual(webCsp(origins));
  });
});

describe('adminCsp', () => {
  it('only talks to the API and frames nothing', () => {
    const policy = adminCsp({ api: origins.api, attachments: origins.attachments });
    expect(policy['connect-src']).toEqual(["'self'", 'https://api.klang.app']);
    expect(policy['frame-src']).toEqual(["'none'"]);
    expect(policy['script-src']).toEqual(["'self'"]);
  });

  it('paints the IGDB covers of the game catalogue, and no other outside image', () => {
    const policy = adminCsp({ api: origins.api, attachments: origins.attachments });
    expect(policy['img-src']).toContain('https://images.igdb.com');
    expect(policy['img-src']).not.toContain('https:');
  });
});

describe('cspToString', () => {
  it('in a <meta> it removes what only works as a header', () => {
    const policy = webCsp(origins);
    expect(cspToString(policy)).toContain("frame-ancestors 'none'");
    expect(cspToString(policy, { meta: true })).not.toContain('frame-ancestors');
    expect(cspToString(policy, { meta: true })).toContain("default-src 'self'");
  });
});

describe('headersFile', () => {
  it('applies to the whole site, with HSTS and nosniff', () => {
    const text = headersFile(webCsp(origins), 'camera=(self)');
    expect(text.startsWith('/*\n')).toBe(true);
    expect(text).toContain('  X-Content-Type-Options: nosniff');
    expect(text).toContain('  Strict-Transport-Security: max-age=63072000; includeSubDomains');
    expect(text).toContain('  Permissions-Policy: camera=(self)');
  });

  it('caches forever what carries a hash, and only that', () => {
    const text = headersFile(webCsp(origins), 'camera=(self)');
    const [everything, assets] = text.split('/assets/*\n');
    expect(everything).not.toContain('Cache-Control');
    expect(assets).toBe('  Cache-Control: public, max-age=31536000, immutable\n');
  });
});
