/**
 * End-to-end encryption of calls, the pure part (docs/05, end-to-end encryption):
 * the keys and the messages the clients share them with, with WebCrypto and without LiveKit.
 * The exchange between the clients is in `key-exchange.ts`; what hooks it to each room, in
 * each app (the web's `room-e2ee.ts`, the phone's call module).
 *
 * - Each one, on joining, has an **ECDH P-256** pair (the private key can't be exported) and a
 *   random 32-byte **sender key**, with which livekit-client encrypts what it publishes (it
 *   derives from it, with HKDF, the frames' AES-GCM key).
 * - To give it to someone else, it encrypts it with **AES-GCM-256** under a key derived with
 *   **HKDF** from the ECDH secret between the two (`pairwiseKey`). That secret is the same in both
 *   directions, so the wrapping key is too: each message carries, as associated data, who sends
 *   it, to whom and the index (`wrapContext`), and the HKDF, the room and both public keys. One
 *   copied to another person, another index or another room doesn't open.
 * - The messages go in JSON, validated with the common schema (`e2eeMessageSchema`,
 *   @klang/shared). One from another topic, broken or over 1 KB is ignored.
 */
import {
  E2EE_MAX_BYTES,
  E2EE_KEY_RING_SIZE,
  E2EE_TOPIC,
  e2eeMessageSchema,
  type E2eeMessage,
} from '@klang/shared';

/** What comes out of `crypto.getRandomValues`, without `Uint8Array`'s generic type. */
type Bytes = Uint8Array<ArrayBuffer>;

/**
 * A WebCrypto key, as the global `crypto` of where it runs makes them: this package has no DOM
 * types (the web's `CryptoKey`), and the phone's `crypto` comes from its polyfill.
 */
type CryptoKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

/** Bytes in base64url without padding, as they go in the messages. */
export function toBase64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** The other way round. Throws if it isn't base64url. */
export function fromBase64url(text: string): Bytes {
  const normal = text.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(normal + '='.repeat((4 - (normal.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** The index of the next key in livekit-client's ring: after 15, 0. */
export function nextKeyIndex(index: number): number {
  return (index + 1) % E2EE_KEY_RING_SIZE;
}

/**
 * A data message that has arrived, if it's the encryption's and well formed: of our topic, of
 * 1 KB at most and with the schema's shape. If not, null (and it's ignored).
 */
export function readE2eeMessage(data: Uint8Array, topic: string | undefined): E2eeMessage | null {
  if (topic !== E2EE_TOPIC || data.byteLength > E2EE_MAX_BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  } catch {
    return null;
  }
  const parsed = e2eeMessageSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** A message, ready for `publishData`. */
export function writeE2eeMessage(message: E2eeMessage): Bytes {
  const bytes = new TextEncoder().encode(JSON.stringify(message));
  // It never happens with the real ones (~250 bytes); if it did, whoever receives it would ignore it.
  if (bytes.byteLength > E2EE_MAX_BYTES) throw new Error('E2EE message too large.');
  return bytes;
}

/** This client's ECDH pair in this call, and its public key as it goes in the messages. */
export interface Identity {
  readonly privateKey: CryptoKey;
  readonly publicKey: string;
}

const ECDH = { name: 'ECDH', namedCurve: 'P-256' } as const;

/** A new ECDH pair. The private key can't be exported: it never leaves the device. */
export async function createIdentity(): Promise<Identity> {
  const pair = await crypto.subtle.generateKey(ECDH, false, ['deriveBits']);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { privateKey: pair.privateKey, publicKey: toBase64url(publicKey) };
}

/** A new sender key: 32 random bytes. */
export function newSenderKey(): Bytes {
  return crypto.getRandomValues(new Uint8Array(32));
}

/**
 * The sender key as livekit-client wants it: HKDF material, from which its worker derives the
 * frames' AES-GCM key (the same as its `createKeyMaterialFromBuffer`).
 */
export function senderKeyMaterial(key: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', key, 'HKDF', false, ['deriveBits', 'deriveKey']);
}

// Part of the protocol between clients: never change it (old and new clients must derive the same key).
const SALT = new TextEncoder().encode('klang.e2ee.v1');

/**
 * The key with which sender keys are wrapped between this client and another: HKDF (SHA-256)
 * of the ECDH secret, with the room and both public keys (sorted: the same comes out on both
 * sides) as `info`. 256-bit AES-GCM, not exportable.
 */
export async function pairwiseKey(
  identity: Identity,
  otherPublicKey: string,
  room: string,
): Promise<CryptoKey> {
  const other = await crypto.subtle.importKey(
    'raw',
    fromBase64url(otherPublicKey),
    ECDH,
    false,
    [],
  );
  const secret = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: other },
    identity.privateKey,
    256,
  );
  const material = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const [first, second] = [identity.publicKey, otherPublicKey].sort();
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: SALT,
      info: new TextEncoder().encode(`${room}|${first ?? ''}|${second ?? ''}`),
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

/** Who sends a key, to whom and of which index: what binds it to that delivery. */
export interface WrapContext {
  readonly from: string;
  readonly to: string;
  readonly index: number;
}

// The associated data's format is part of the protocol between clients: never change it.
function wrapContext({ from, to, index }: WrapContext): Bytes {
  return new TextEncoder().encode(`klang.e2ee.v1|${from}|${to}|${String(index)}`);
}

/** Wraps a sender key for whoever is on the other side of `channel`. */
export async function wrapSenderKey(
  channel: CryptoKey,
  key: Uint8Array<ArrayBuffer>,
  context: WrapContext,
): Promise<{ readonly iv: string; readonly wrapped: string }> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: wrapContext(context) },
    channel,
    key,
  );
  return { iv: toBase64url(iv), wrapped: toBase64url(new Uint8Array(encrypted)) };
}

/**
 * Opens a wrapped sender key. Null if it isn't for this channel, it's been tampered with, or
 * it isn't from that sender, recipient or index (AES-GCM checks it all at once).
 */
export async function unwrapSenderKey(
  channel: CryptoKey,
  wrapped: { readonly iv: string; readonly wrapped: string },
  context: WrapContext,
): Promise<Bytes | null> {
  try {
    const opened = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: fromBase64url(wrapped.iv),
        additionalData: wrapContext(context),
      },
      channel,
      fromBase64url(wrapped.wrapped),
    );
    return opened.byteLength === 32 ? new Uint8Array(opened) : null;
  } catch {
    return null;
  }
}
