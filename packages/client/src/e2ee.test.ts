import { E2EE_MAX_BYTES, E2EE_TOPIC, type E2eeMessage } from '@klang/shared';
import { describe, expect, it } from 'vitest';

import {
  toBase64url,
  pairwiseKey,
  newSenderKey,
  createIdentity,
  fromBase64url,
  unwrapSenderKey,
  wrapSenderKey,
  writeE2eeMessage,
  readE2eeMessage,
  senderKeyMaterial,
  nextKeyIndex,
  type WrapContext,
} from './e2ee.js';

const ROOM = 'voice:1:2';

describe('sharing a sender key', () => {
  it('two peers pass a key to each other and open it the same', async () => {
    const [ana, luis] = await Promise.all([createIdentity(), createIdentity()]);
    // The channel comes out the same on both sides: each with their private key and the other's public one.
    const [fromAna, fromLuis] = await Promise.all([
      pairwiseKey(ana, luis.publicKey, ROOM),
      pairwiseKey(luis, ana.publicKey, ROOM),
    ]);
    const key = newSenderKey();
    const context: WrapContext = { from: '10', to: '20', index: 3 };

    const wrapped = await wrapSenderKey(fromAna, key, context);
    const opened = await unwrapSenderKey(fromLuis, wrapped, context);
    expect(opened).toEqual(key);
    // And it goes through the message as is, with the schema's lengths.
    const message: E2eeMessage = { t: 'key', v: 1, pk: ana.publicKey, index: 3, ...wrapped };
    expect(readE2eeMessage(writeE2eeMessage(message), E2EE_TOPIC)).toEqual(message);
    // What's given to livekit-client is HKDF material.
    const material = await senderKeyMaterial(opened ?? new Uint8Array(32));
    expect(material.algorithm.name).toBe('HKDF');
  });

  it('a third party does not open what is not theirs', async () => {
    const [ana, luis, marta] = await Promise.all([
      createIdentity(),
      createIdentity(),
      createIdentity(),
    ]);
    const anaWithLuis = await pairwiseKey(ana, luis.publicKey, ROOM);
    const wrapped = await wrapSenderKey(anaWithLuis, newSenderKey(), {
      from: '10',
      to: '20',
      index: 0,
    });
    // Marta, with what she sees go by (both public keys and the message), doesn't have the secret.
    for (const channel of [
      await pairwiseKey(marta, ana.publicKey, ROOM),
      await pairwiseKey(marta, luis.publicKey, ROOM),
    ]) {
      expect(
        await unwrapSenderKey(channel, wrapped, { from: '10', to: '20', index: 0 }),
      ).toBeNull();
    }
  });

  it('is not valid for another person, another index or another room', async () => {
    const [ana, luis] = await Promise.all([createIdentity(), createIdentity()]);
    const fromAna = await pairwiseKey(ana, luis.publicKey, ROOM);
    const fromLuis = await pairwiseKey(luis, ana.publicKey, ROOM);
    const wrapped = await wrapSenderKey(fromAna, newSenderKey(), {
      from: '10',
      to: '20',
      index: 1,
    });

    expect(await unwrapSenderKey(fromLuis, wrapped, { from: '10', to: '30', index: 1 })).toBeNull();
    expect(await unwrapSenderKey(fromLuis, wrapped, { from: '40', to: '20', index: 1 })).toBeNull();
    expect(await unwrapSenderKey(fromLuis, wrapped, { from: '10', to: '20', index: 2 })).toBeNull();
    const inOtherRoom = await pairwiseKey(luis, ana.publicKey, 'voice:1:3');
    expect(
      await unwrapSenderKey(inOtherRoom, wrapped, { from: '10', to: '20', index: 1 }),
    ).toBeNull();
    // Touching a single byte of the ciphertext doesn't pass either.
    const bytes = fromBase64url(wrapped.wrapped);
    bytes[0] = (bytes[0] ?? 0) ^ 1;
    expect(
      await unwrapSenderKey(
        fromLuis,
        { iv: wrapped.iv, wrapped: toBase64url(bytes) },
        { from: '10', to: '20', index: 1 },
      ),
    ).toBeNull();
  });

  it('the private key cannot be exported', async () => {
    const ana = await createIdentity();
    expect(ana.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey('pkcs8', ana.privateKey)).rejects.toThrow();
  });
});

describe('the messages', () => {
  const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

  it('a well-formed hello is read', async () => {
    const { publicKey } = await createIdentity();
    expect(readE2eeMessage(encode({ t: 'hello', v: 1, pk: publicKey }), E2EE_TOPIC)).toEqual({
      t: 'hello',
      v: 1,
      pk: publicKey,
    });
  });

  it('one from another topic, broken or too large is ignored', async () => {
    const { publicKey } = await createIdentity();
    const good = encode({ t: 'hello', v: 1, pk: publicKey });
    expect(readE2eeMessage(good, 'chat')).toBeNull();
    expect(readE2eeMessage(good, undefined)).toBeNull();
    expect(readE2eeMessage(new TextEncoder().encode('{"t":"hello"'), E2EE_TOPIC)).toBeNull();
    expect(readE2eeMessage(new Uint8Array([0xff, 0xfe, 0x00]), E2EE_TOPIC)).toBeNull();
    // With an extra field, an index outside the ring or a public key that isn't one.
    expect(
      readE2eeMessage(encode({ t: 'hello', v: 1, pk: publicKey, extra: 1 }), E2EE_TOPIC),
    ).toBeNull();
    expect(
      readE2eeMessage(
        encode({
          t: 'key',
          v: 1,
          pk: publicKey,
          index: 16,
          iv: 'a'.repeat(16),
          wrapped: 'b'.repeat(64),
        }),
        E2EE_TOPIC,
      ),
    ).toBeNull();
    expect(readE2eeMessage(encode({ t: 'hello', v: 1, pk: 'corta' }), E2EE_TOPIC)).toBeNull();
    expect(readE2eeMessage(encode({ t: 'hello', v: 2, pk: publicKey }), E2EE_TOPIC)).toBeNull();
    // Over 1 KB, even if it were valid inside: it isn't even looked at.
    const large = encode({
      t: 'hello',
      v: 1,
      pk: publicKey,
      padding: 'x'.repeat(E2EE_MAX_BYTES),
    });
    expect(large.byteLength).toBeGreaterThan(E2EE_MAX_BYTES);
    expect(readE2eeMessage(large, E2EE_TOPIC)).toBeNull();
  });

  it('a real one weighs much less than 1 KB', async () => {
    const [ana, luis] = await Promise.all([createIdentity(), createIdentity()]);
    const wrapped = await wrapSenderKey(
      await pairwiseKey(ana, luis.publicKey, ROOM),
      newSenderKey(),
      {
        from: '1',
        to: '2',
        index: 15,
      },
    );
    const bytes = writeE2eeMessage({ t: 'key', v: 1, pk: ana.publicKey, index: 15, ...wrapped });
    expect(bytes.byteLength).toBeLessThan(300);
  });
});

describe('the key ring', () => {
  it('the next index wraps around after 15', () => {
    expect(nextKeyIndex(0)).toBe(1);
    expect(nextKeyIndex(14)).toBe(15);
    expect(nextKeyIndex(15)).toBe(0);
  });
});
