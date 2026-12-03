/**
 * End-to-end encryption of calls (docs/05, end-to-end encryption): the messages
 * the clients use to share the keys.
 *
 * They travel over LiveKit's reliable data messages, with the `E2EE_TOPIC` topic.
 * Neither the API nor LiveKit ever see a key: what goes here is an ECDH public key (which
 * isn't secret) or a sender key encrypted with AES-GCM for a single person. Whoever receives
 * one validates it with this schema and ignores anything else: another topic, more than
 * `E2EE_MAX_BYTES`, or something that doesn't fit.
 *
 * Everything goes in base64url without padding, with the exact length:
 *
 * - `pk`: the uncompressed P-256 public key (65 bytes, 87 characters).
 * - `iv`: the AES-GCM vector (12 bytes, 16 characters).
 * - `wrapped`: the sender key (32 bytes) encrypted, with its tag (16 bytes): 48 bytes,
 *   64 characters.
 */
import { z } from 'zod';

/** The topic of the encryption data messages. Any other is ignored. */
export const E2EE_TOPIC = 'klang.e2ee';

/** The most one can weigh (the real ones weigh ~250 bytes). Anything above is ignored. */
export const E2EE_MAX_BYTES = 1024;

/**
 * How many sender keys each participant keeps (livekit-client's ring, 16 by default). The
 * index of each key goes in every encrypted frame; on rotation the next one is used and,
 * after 15, 0.
 */
export const E2EE_KEY_RING_SIZE = 16;

const base64url = (length: number) =>
  z
    .string()
    .length(length)
    .regex(/^[A-Za-z0-9_-]+$/);

/** An uncompressed ECDH P-256 public key (65 bytes). */
export const e2eePublicKeySchema = base64url(87);

/**
 * "Here's my public key: send me your sender key". It's sent to the whole room on joining
 * and, to a single person, when their key doesn't arrive or decryption fails.
 */
export const e2eeHelloSchema = z.strictObject({
  t: z.literal('hello'),
  v: z.literal(1),
  pk: e2eePublicKeySchema,
});

/** My sender key for that index, encrypted only for whoever receives it. */
export const e2eeKeySchema = z.strictObject({
  t: z.literal('key'),
  v: z.literal(1),
  pk: e2eePublicKeySchema,
  index: z
    .number()
    .int()
    .min(0)
    .max(E2EE_KEY_RING_SIZE - 1),
  iv: base64url(16),
  wrapped: base64url(64),
});

export const e2eeMessageSchema = z.discriminatedUnion('t', [e2eeHelloSchema, e2eeKeySchema]);

export type E2eeHello = z.infer<typeof e2eeHelloSchema>;
export type E2eeKey = z.infer<typeof e2eeKeySchema>;
export type E2eeMessage = z.infer<typeof e2eeMessageSchema>;
