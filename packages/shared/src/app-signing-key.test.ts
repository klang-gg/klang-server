import { createPrivateKey } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  appSigningKeyring,
  APP_SIGNING_KEY_KEY_VERSION,
  decryptAppSigningKey,
  encryptAppSigningKey,
  generateAppSigningKey,
  parseAppSigningKeyKey,
  signInteraction,
  verifyInteractionSignature,
  verifyKeyOf,
  VERIFY_KEY_PATTERN,
} from './app-signing-key.js';

const KEY = parseAppSigningKeyKey('a2xhbmctZGV2LWFwcC1zaWduaW5nLWtleS1rZXktMDE=');
const keyring = appSigningKeyring(KEY);

/** RFC 8032, section 7.1, test 1: a known Ed25519 key, its public key and the empty message's signature. */
const RFC_SEED = '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60';
const RFC_PUBLIC = 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a';
const RFC_SIGNATURE =
  'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b';

function rfcKey() {
  // PKCS#8 for Ed25519: a fixed 16-byte prefix and the 32-byte seed.
  const der = Buffer.concat([
    Buffer.from('302e020100300506032b657004220420', 'hex'),
    Buffer.from(RFC_SEED, 'hex'),
  ]);
  return createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
}

describe('the key from the environment', () => {
  it('is 32 bytes in base64, and nothing else', () => {
    expect(KEY).toHaveLength(32);
    for (const wrong of [
      '',
      'abc',
      Buffer.alloc(31).toString('base64'),
      Buffer.alloc(33).toString('base64'),
    ]) {
      expect(() => parseAppSigningKeyKey(wrong)).toThrow(/32 bytes/);
    }
  });
});

describe('the pair', () => {
  it('the public key is Discord’s format: 32 bytes in hex', () => {
    const { verifyKey, privateKey } = generateAppSigningKey();
    expect(verifyKey).toMatch(VERIFY_KEY_PATTERN);
    expect(verifyKeyOf(privateKey)).toBe(verifyKey);
    expect(verifyKeyOf(rfcKey())).toBe(RFC_PUBLIC);
  });

  it('every pair is new', () => {
    expect(generateAppSigningKey().verifyKey).not.toBe(generateAppSigningKey().verifyKey);
  });
});

describe('sealing the private key', () => {
  it('round trip for its application, and the same signatures after', () => {
    const { verifyKey, privateKey } = generateAppSigningKey();
    const blob = encryptAppSigningKey(privateKey, 42n, keyring);
    expect(blob[0]).toBe(APP_SIGNING_KEY_KEY_VERSION);
    // The seed never goes in clear.
    const der = privateKey.export({ format: 'der', type: 'pkcs8' });
    expect(blob.includes(der.subarray(-32))).toBe(false);
    const back = decryptAppSigningKey(blob, 42n, keyring);
    expect(back).not.toBeNull();
    if (back === null) return;
    expect(verifyKeyOf(back)).toBe(verifyKey);
  });

  it('opens for nobody else: another application, another key, a tampered blob', () => {
    const { privateKey } = generateAppSigningKey();
    const blob = encryptAppSigningKey(privateKey, 42n, keyring);
    expect(decryptAppSigningKey(blob, 43n, keyring)).toBeNull();
    const other = appSigningKeyring(Buffer.alloc(32, 7));
    expect(decryptAppSigningKey(blob, 42n, other)).toBeNull();
    const tampered = Buffer.from(blob);
    tampered[20] = (tampered[20] ?? 0) ^ 1;
    expect(decryptAppSigningKey(tampered, 42n, keyring)).toBeNull();
    expect(decryptAppSigningKey(Buffer.alloc(5), 42n, keyring)).toBeNull();
  });

  it('a rotated key still opens the old blobs', () => {
    const { privateKey } = generateAppSigningKey();
    const blob = encryptAppSigningKey(privateKey, 42n, keyring);
    const rotated = {
      current: { version: 2, key: Buffer.alloc(32, 9) },
      previous: new Map([[APP_SIGNING_KEY_KEY_VERSION, KEY]]),
    };
    expect(decryptAppSigningKey(blob, 42n, rotated)).not.toBeNull();
  });
});

describe('signing an interaction (docs/12, 6.2)', () => {
  it('is RFC 8032’s Ed25519: the known signature of the empty message', () => {
    expect(signInteraction(rfcKey(), '', '')).toBe(RFC_SIGNATURE);
    expect(verifyInteractionSignature(RFC_PUBLIC, RFC_SIGNATURE, '', '')).toBe(true);
  });

  it('a bot verifies timestamp + body with the public key, and nothing else passes', () => {
    const { verifyKey, privateKey } = generateAppSigningKey();
    const body = JSON.stringify({ type: 1 });
    const signature = signInteraction(privateKey, '1795598674', body);
    expect(signature).toMatch(/^[0-9a-f]{128}$/);
    expect(verifyInteractionSignature(verifyKey, signature, '1795598674', body)).toBe(true);
    expect(verifyInteractionSignature(verifyKey, signature, '1795598675', body)).toBe(false);
    expect(verifyInteractionSignature(verifyKey, signature, '1795598674', `${body} `)).toBe(false);
    const other = generateAppSigningKey().verifyKey;
    expect(verifyInteractionSignature(other, signature, '1795598674', body)).toBe(false);
    expect(verifyInteractionSignature(verifyKey, 'zz', '1795598674', body)).toBe(false);
    expect(verifyInteractionSignature('nope', signature, '1795598674', body)).toBe(false);
  });

  /**
   * What `discord-interactions` (`verifyKey`) does, written by hand: WebCrypto's Ed25519, the
   * public key imported raw from its hex, the signature from `X-Signature-Ed25519` in hex, over
   * the bytes of `X-Signature-Timestamp` followed by the body's. Not `node:crypto`'s `verify`:
   * another implementation, as a bot on a Worker has.
   */
  async function verifyLikeTheLibrary(
    publicKeyHex: string,
    signatureHex: string,
    timestamp: string,
    body: string,
  ): Promise<boolean> {
    const key = await crypto.subtle.importKey(
      'raw',
      Buffer.from(publicKeyHex, 'hex'),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    const message = new Uint8Array([
      ...new TextEncoder().encode(timestamp),
      ...new TextEncoder().encode(body),
    ]);
    return crypto.subtle.verify('Ed25519', key, Buffer.from(signatureHex, 'hex'), message);
  }

  it('a known request: the RFC key over a timestamp and a PING, checked the library’s way', async () => {
    // Ed25519 is deterministic: this is the signature of `1795598674{"type":1}` with RFC 8032's
    // test key, and it can't change.
    const known =
      '3e18a0582d7d7c4a6237534bb9d6ba0650e0052a9b9552a8ce1890761bfae9e3' +
      '79603bd0dd0e487ad6505574715df9eecc7be478faf8948032ea07d96b19a900';
    expect(signInteraction(rfcKey(), '1795598674', '{"type":1}')).toBe(known);
    expect(await verifyLikeTheLibrary(RFC_PUBLIC, known, '1795598674', '{"type":1}')).toBe(true);
    expect(await verifyLikeTheLibrary(RFC_PUBLIC, known, '1795598675', '{"type":1}')).toBe(false);
  });

  it('a fresh pair and a real interaction body (accents and emoji): the library accepts it', async () => {
    const { verifyKey, privateKey } = generateAppSigningKey();
    const body = JSON.stringify({ type: 2, data: { name: 'dado', options: [{ value: 'ñ 🎲' }] } });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signInteraction(privateKey, timestamp, body);
    expect(await verifyLikeTheLibrary(verifyKey, signature, timestamp, body)).toBe(true);
    expect(await verifyLikeTheLibrary(verifyKey, signature, timestamp, `${body} `)).toBe(false);
  });
});
