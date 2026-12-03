import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  WEBHOOK_TOKEN_KEY_VERSION,
  decryptWebhookToken,
  encryptWebhookToken,
  generateWebhookToken,
  looksLikeWebhookToken,
  parseWebhookTokenKey,
  webhookTokenKeyring,
  webhookTokenMatches,
} from './webhook-token.js';

const KEY = randomBytes(32);
const KEYRING = webhookTokenKeyring(KEY);
const ID = 1234567890123456789n;

describe('the webhook token', () => {
  it('is 48 random bytes in base64url: 64 URL-safe characters, different every time', () => {
    const tokens = new Set(Array.from({ length: 200 }, () => generateWebhookToken()));
    expect(tokens.size).toBe(200);
    for (const token of tokens) {
      expect(token).toMatch(/^[A-Za-z0-9_-]{64}$/);
      expect(Buffer.from(token, 'base64url')).toHaveLength(48);
      expect(looksLikeWebhookToken(token)).toBe(true);
    }
  });

  it('only something shaped like a token looks like one', () => {
    expect(looksLikeWebhookToken('a'.repeat(63))).toBe(false);
    expect(looksLikeWebhookToken('a'.repeat(65))).toBe(false);
    expect(looksLikeWebhookToken(`${'a'.repeat(63)}=`)).toBe(false);
    expect(looksLikeWebhookToken(`${'a'.repeat(63)}/`)).toBe(false);
  });
});

describe('encrypting and decrypting', () => {
  it('goes there and back', () => {
    const token = generateWebhookToken();
    const blob = encryptWebhookToken(token, ID, KEYRING);
    expect(decryptWebhookToken(blob, ID, KEYRING)).toBe(token);
  });

  it('stores the version byte, a 12-byte nonce, the ciphertext and a 16-byte tag', () => {
    const token = generateWebhookToken();
    const blob = encryptWebhookToken(token, ID, KEYRING);
    expect(blob[0]).toBe(WEBHOOK_TOKEN_KEY_VERSION);
    expect(blob).toHaveLength(1 + 12 + 64 + 16);
    // Never the token in clear inside the blob.
    expect(blob.toString('latin1')).not.toContain(token);
  });

  it('uses a new nonce every time: the same token encrypts differently', () => {
    const token = generateWebhookToken();
    const a = encryptWebhookToken(token, ID, KEYRING);
    const b = encryptWebhookToken(token, ID, KEYRING);
    expect(a.equals(b)).toBe(false);
    expect(a.subarray(1, 13).equals(b.subarray(1, 13))).toBe(false);
  });

  it('does not decrypt with another key', () => {
    const blob = encryptWebhookToken(generateWebhookToken(), ID, KEYRING);
    expect(decryptWebhookToken(blob, ID, webhookTokenKeyring(randomBytes(32)))).toBeNull();
  });

  it('does not decrypt on another webhook: the id is authenticated', () => {
    const blob = encryptWebhookToken(generateWebhookToken(), ID, KEYRING);
    expect(decryptWebhookToken(blob, ID + 1n, KEYRING)).toBeNull();
  });

  it('does not decrypt a tampered blob, a short one or an unknown version', () => {
    const blob = encryptWebhookToken(generateWebhookToken(), ID, KEYRING);
    for (const index of [0, 5, 20, blob.length - 1]) {
      const tampered = Buffer.from(blob);
      tampered[index] = (tampered[index] ?? 0) ^ 0x01;
      expect(decryptWebhookToken(tampered, ID, KEYRING), `byte ${String(index)}`).toBeNull();
    }
    expect(decryptWebhookToken(blob.subarray(0, 20), ID, KEYRING)).toBeNull();
    expect(decryptWebhookToken(Buffer.alloc(0), ID, KEYRING)).toBeNull();
  });

  it('reads an old key version kept in the keyring, and writes with the current one', () => {
    const oldKey = randomBytes(32);
    const token = generateWebhookToken();
    const old = encryptWebhookToken(token, ID, webhookTokenKeyring(oldKey));
    const rotated = {
      current: { version: 2, key: randomBytes(32) },
      previous: new Map([[WEBHOOK_TOKEN_KEY_VERSION, oldKey]]),
    };
    expect(decryptWebhookToken(old, ID, rotated)).toBe(token);
    expect(encryptWebhookToken(token, ID, rotated)[0]).toBe(2);
    // Without the old key in the keyring, the old blobs no longer read.
    expect(decryptWebhookToken(old, ID, { current: rotated.current })).toBeNull();
  });
});

describe('the key from the environment', () => {
  it('takes exactly 32 bytes in base64', () => {
    const key = randomBytes(32);
    expect(parseWebhookTokenKey(key.toString('base64')).equals(key)).toBe(true);
  });

  it('refuses anything else', () => {
    expect(() => parseWebhookTokenKey(randomBytes(16).toString('base64'))).toThrow();
    expect(() => parseWebhookTokenKey(randomBytes(33).toString('base64'))).toThrow();
    expect(() => parseWebhookTokenKey('not base64 at all!')).toThrow();
    expect(() => parseWebhookTokenKey('')).toThrow();
  });
});

describe('comparing', () => {
  it('matches only the same token', () => {
    const token = generateWebhookToken();
    expect(webhookTokenMatches(token, token)).toBe(true);
    expect(webhookTokenMatches(token, generateWebhookToken())).toBe(false);
    expect(webhookTokenMatches(token, token.slice(0, -1))).toBe(false);
    expect(webhookTokenMatches(token, `${token}x`)).toBe(false);
    expect(webhookTokenMatches(token, '')).toBe(false);
  });
});
