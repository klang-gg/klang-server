/**
 * The image proxy (Klang 0.0.25, docs/09, its image proxy section): the images other sites serve
 * (link previews, the embeds of webhooks and bots, a webhook's avatar for one message) reach the
 * reader's browser through `img.klangcdn.com`, a Cloudflare Worker (`apps/image-proxy`), and
 * never straight from the source. The source sees Cloudflare, not the reader's IP.
 *
 * The API signs each URL (HMAC-SHA256 with `IMAGE_PROXY_KEY`, shared with the Worker) so the
 * proxy only fetches what Klang put in a message: it isn't an open proxy. The address is
 *
 *     <base>/<signature>/<base64url(url)>
 *
 * with the signature truncated to 16 bytes (22 base64url characters). Signing is done by each
 * side with its own crypto (Node's in the API, Web Crypto in the Worker); what's shared is the
 * rule of which URLs may be shown and the address' shape, here and without dependencies (the
 * Worker imports this file alone, `@klang/shared/image-proxy`).
 */

/** Bytes of the HMAC kept in the address: 128 bits, plenty against forging one. */
export const IMAGE_PROXY_SIGNATURE_BYTES = 16;
/** The signature's length in base64url (16 bytes, without padding). */
export const IMAGE_PROXY_SIGNATURE_LENGTH = 22;
/** The longest image URL signed: the embeds' cap (`RICH_EMBED_LIMITS.url`) and the previews'. */
export const IMAGE_PROXY_MAX_URL = 2048;

/**
 * Discord's CDNs (docs/12, 1.4: Klang never serves Discord's resources). Bot libraries compute
 * avatar and icon URLs there from Klang's hashes, and they'd only give every reader's IP to
 * Discord with a 404: an image from one of them is dropped, in any field.
 */
export function isDiscordCdnHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return (
    h === 'discordapp.com' ||
    h.endsWith('.discordapp.com') ||
    h === 'discordapp.net' ||
    h.endsWith('.discordapp.net') ||
    h === 'cdn.discord.com' ||
    h === 'media.discord.com'
  );
}

/** A host name that's never on the Internet: the machine, the local network or an internal suffix. */
function isInternalHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (!h.includes('.') || h === 'localhost') return true;
  if (/\.(localhost|local|internal|intranet|lan|home|corp|home\.arpa)$/.test(h)) return true;
  // An IP written as is (IPv4, or IPv6 in brackets): never fetched for a reader.
  return /^\[|^\d{1,3}(\.\d{1,3}){3}$/.test(h);
}

/**
 * Whether Klang shows an image from this URL (the link previews' rule, docs/09): `https`, on its
 * usual port, without credentials, to an Internet host, not one of Discord's CDNs and not longer
 * than 2048. Never an IP written as is, `localhost` or a `.local`, `.lan`, `.internal`…: before
 * the proxy, each reader's browser loaded the image itself, and an image everyone reading a
 * channel loads from their own network (their router, a printer's admin page) is a request in
 * their name there. With the proxy, the same rule keeps the Worker on the public Internet.
 */
export function isBrowserImageUrl(raw: string): boolean {
  if (raw.length > IMAGE_PROXY_MAX_URL) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || (url.port !== '' && url.port !== '443')) return false;
  if (url.username !== '' || url.password !== '') return false;
  return !isInternalHost(url.hostname) && !isDiscordCdnHost(url.hostname);
}

// --- base64url, without Buffer (the Worker has none) ---

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const VALUES = new Map(Array.from({ length: 64 }, (_, index) => [ALPHABET.charAt(index), index]));

export function base64UrlEncode(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i] ?? 0;
    const b = bytes[i + 1] ?? 0;
    const c = bytes[i + 2] ?? 0;
    const triple = (a << 16) | (b << 8) | c;
    out += ALPHABET.charAt((triple >> 18) & 63);
    out += ALPHABET.charAt((triple >> 12) & 63);
    if (i + 1 < bytes.length) out += ALPHABET.charAt((triple >> 6) & 63);
    if (i + 2 < bytes.length) out += ALPHABET.charAt(triple & 63);
  }
  return out;
}

/** The bytes, or `null` if it isn't canonical base64url without padding. */
export function base64UrlDecode(text: string): Uint8Array | null {
  if (text.length % 4 === 1) return null;
  const out = new Uint8Array(Math.floor((text.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let index = 0;
  for (const char of text) {
    const digit = VALUES.get(char);
    if (digit === undefined) return null;
    value = (value << 6) | digit;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[index++] = (value >> bits) & 0xff;
    }
  }
  // Leftover bits must be zero: otherwise two texts would decode to the same bytes.
  if ((value & ((1 << bits) - 1)) !== 0) return null;
  return out;
}

// --- The address ---

/** The bytes the API signs and the Worker checks: the URL itself, in UTF-8. */
export function imageProxySigningInput(url: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(url);
}

/** `<base>/<signature>/<base64url(url)>`, with the signature already computed. */
export function imageProxyAddress(base: string, signature: string, url: string): string {
  return `${base.replace(/\/+$/, '')}/${signature}/${base64UrlEncode(imageProxySigningInput(url))}`;
}

/** What a proxy address carries, or `null` if its path isn't one. */
export function parseImageProxyPath(
  pathname: string,
): { readonly signature: string; readonly url: string } | null {
  const match = /^\/([A-Za-z0-9_-]{22})\/([A-Za-z0-9_-]{1,2800})$/.exec(pathname);
  if (match === null) return null;
  const [, signature = '', encoded = ''] = match;
  const bytes = base64UrlDecode(encoded);
  if (bytes === null) return null;
  let url: string;
  try {
    url = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  return { signature, url };
}
