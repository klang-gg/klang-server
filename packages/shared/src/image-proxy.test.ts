import { createHmac, randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  IMAGE_PROXY_SIGNATURE_BYTES,
  IMAGE_PROXY_SIGNATURE_LENGTH,
  base64UrlDecode,
  base64UrlEncode,
  imageProxyAddress,
  imageProxySigningInput,
  isBrowserImageUrl,
  isDiscordCdnHost,
  parseImageProxyPath,
} from './image-proxy.js';

/**
 * The format the API and the Worker agree on, pinned: if this changes, every address already
 * handed out (and cached) breaks. The Worker's tests check the same vector.
 */
const VECTOR = {
  key: 'klang-dev-image-proxy-key-0001-not-for-production',
  url: 'https://example.com/a.png',
  signature: 'c2eZnZsDz69AY4lH_6C-JA',
  address: 'https://img.klangcdn.com/c2eZnZsDz69AY4lH_6C-JA/aHR0cHM6Ly9leGFtcGxlLmNvbS9hLnBuZw',
};

function sign(key: string, url: string): string {
  return createHmac('sha256', key)
    .update(imageProxySigningInput(url))
    .digest()
    .subarray(0, IMAGE_PROXY_SIGNATURE_BYTES)
    .toString('base64url');
}

describe('the address', () => {
  it('HMAC-SHA256 of the URL, 16 bytes, then the URL in base64url (the pinned vector)', () => {
    const signature = sign(VECTOR.key, VECTOR.url);
    expect(signature).toBe(VECTOR.signature);
    expect(signature).toHaveLength(IMAGE_PROXY_SIGNATURE_LENGTH);
    expect(imageProxyAddress('https://img.klangcdn.com/', signature, VECTOR.url)).toBe(
      VECTOR.address,
    );
  });

  it('reads back what it wrote, for any URL', () => {
    for (const url of [
      VECTOR.url,
      'https://example.com/a b.png?x=1&y=ü#z',
      `https://example.com/${'a'.repeat(2000)}`,
      'https://xn--mnchen-3ya.de/bild.jpg',
    ]) {
      const address = new URL(imageProxyAddress('https://img.klangcdn.com', sign('k', url), url));
      expect(parseImageProxyPath(address.pathname)).toEqual({ signature: sign('k', url), url });
    }
  });

  it('anything else is not an address', () => {
    for (const path of [
      '/',
      '/favicon.ico',
      `/${VECTOR.signature}`,
      `/${VECTOR.signature}/`,
      `/${VECTOR.signature.slice(1)}/aHR0cHM6Ly9leGFtcGxlLmNvbS9hLnBuZw`,
      `/${VECTOR.signature}/aHR0cHM6Ly9leGFtcGxlLmNvbS9hLnBuZw/extra`,
      `/${VECTOR.signature}/aHR0cHM6Ly9leGFtcGxlLmNvbS9hLnBuZw==`,
      `/${VECTOR.signature}/a`,
      // Bytes that aren't UTF-8.
      `/${VECTOR.signature}/__8`,
    ]) {
      expect(parseImageProxyPath(path), path).toBeNull();
    }
  });

  it('base64url without padding, the same as Node’s, and only the canonical text', () => {
    for (let length = 0; length < 40; length++) {
      const bytes = randomBytes(length);
      const text = base64UrlEncode(bytes);
      expect(text).toBe(bytes.toString('base64url'));
      expect(Buffer.from(base64UrlDecode(text) ?? [])).toEqual(bytes);
    }
    // "QQ" is "A"; "QR" would decode to the same byte with stray bits.
    expect(base64UrlDecode('QQ')).toEqual(new Uint8Array([65]));
    expect(base64UrlDecode('QR')).toBeNull();
    expect(base64UrlDecode('Q')).toBeNull();
    expect(base64UrlDecode('QQ==')).toBeNull();
    expect(base64UrlDecode('Q+')).toBeNull();
  });
});

describe('isBrowserImageUrl', () => {
  it('https on the Internet, on its usual port', () => {
    expect(isBrowserImageUrl('https://example.com/a.png')).toBe(true);
    expect(isBrowserImageUrl('https://example.com:443/a.png')).toBe(true);
    expect(isBrowserImageUrl('https://i.ytimg.com/vi/x/hqdefault.jpg')).toBe(true);
  });

  it('never the reader’s network, other protocols, other ports or credentials', () => {
    for (const url of [
      'http://example.com/a.png',
      'data:image/png;base64,AAAA',
      'https://192.168.1.1/a.png',
      'https://[::1]/a.png',
      'https://localhost/a.png',
      'https://router/a.png',
      'https://printer.local/a.png',
      'https://example.com:8443/a.png',
      'https://user:pw@example.com/a.png',
      `https://example.com/${'a'.repeat(2048)}`,
      'not a url',
    ]) {
      expect(isBrowserImageUrl(url), url).toBe(false);
    }
  });

  it('never Discord’s CDNs (docs/12, 1.4)', () => {
    for (const url of [
      'https://cdn.discordapp.com/avatars/1/abc.png',
      'https://media.discordapp.net/attachments/1/2/a.png',
      'https://images-ext-1.discordapp.net/external/x/https/example.com/a.png',
      'https://CDN.DISCORDAPP.COM./icons/1/a.png',
      'https://cdn.discord.com/a.png',
    ]) {
      expect(isBrowserImageUrl(url), url).toBe(false);
    }
    expect(isDiscordCdnHost('discord.com')).toBe(false);
    expect(isDiscordCdnHost('notdiscordapp.com')).toBe(false);
    expect(isBrowserImageUrl('https://example.com/discordapp.com.png')).toBe(true);
  });
});
