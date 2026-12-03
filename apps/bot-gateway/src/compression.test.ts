import { constants, createInflate, createZstdDecompress, inflateSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { createStreamEncoder } from './compression.js';

/**
 * Transport compression (docs/03, the bot gateway): one context per connection, a flush per
 * message. Decompressed here as the libraries do: one decompressor for the whole connection, fed
 * message by message.
 */
function decoder(kind: 'zlib-stream' | 'zstd-stream') {
  const stream = kind === 'zlib-stream' ? createInflate() : createZstdDecompress();
  let chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  return (data: Buffer): Promise<string> =>
    new Promise((resolve) => {
      stream.write(data);
      stream.flush(kind === 'zlib-stream' ? constants.Z_SYNC_FLUSH : constants.ZSTD_e_flush, () => {
        resolve(Buffer.concat(chunks).toString('utf8'));
        chunks = [];
      });
    });
}

const MESSAGES = [
  '{"op":10,"d":{"heartbeat_interval":41250},"s":null,"t":null}',
  '{"op":11,"d":null,"s":null,"t":null}',
  JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: { content: 'ñ ✓ '.repeat(3000) } }),
  '{"op":11,"d":null,"s":null,"t":null}',
];

describe('transport compression', () => {
  for (const kind of ['zlib-stream', 'zstd-stream'] as const) {
    it(`${kind}: each message decompresses on its own, in order, with one shared context`, async () => {
      const encoder = createStreamEncoder(kind);
      const decode = decoder(kind);
      // All at once: the encoder keeps the order.
      const compressed = await Promise.all(MESSAGES.map((message) => encoder.encode(message)));
      for (const [index, chunk] of compressed.entries()) {
        expect(await decode(chunk)).toBe(MESSAGES[index]);
      }
      // The context is shared: the second identical ACK is smaller than the first.
      expect(compressed[3]?.length ?? 0).toBeLessThan(compressed[1]?.length ?? 0);
      encoder.close();
      await expect(encoder.encode('after closing')).rejects.toThrow();
    });
  }

  it('zlib-stream: every message ends in 00 00 ff ff, and the whole stream inflates', async () => {
    const encoder = createStreamEncoder('zlib-stream');
    const chunks: Buffer[] = [];
    for (const message of MESSAGES) chunks.push(await encoder.encode(message));
    for (const chunk of chunks) expect(chunk.subarray(-4).toString('hex')).toBe('0000ffff');
    const whole = inflateSync(Buffer.concat(chunks), { finishFlush: constants.Z_SYNC_FLUSH });
    expect(whole.toString('utf8')).toBe(MESSAGES.join(''));
    encoder.close();
  });
});
