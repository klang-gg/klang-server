/**
 * Transport compression (docs/03, the bot gateway, transport): `zlib-stream` and `zstd-stream`,
 * with `node:zlib` and no dependencies.
 *
 * **One context per connection**, shared by every message, and a flush after each one: a
 * message compresses better the more the connection has already sent (the same keys and ids
 * again and again), and each one can be decompressed as soon as it arrives.
 *
 * - `zlib-stream`: a `Deflate` and `Z_SYNC_FLUSH`. Every message ends in `00 00 ff ff`, which is
 *   what libraries look for to know a message is whole (Discord's suffix).
 * - `zstd-stream`: a `ZstdCompress` (Node 22.15+, experimental) and `ZSTD_e_flush`: each message
 *   is a complete block of the same frame. discord.py asks for it when Python has zstd.
 *
 * Output is collected from the `data` events and handed over in the flush's callback, as `ws`
 * does for `permessage-deflate`. Messages are compressed one after another, in order.
 */
import * as zlib from 'node:zlib';
import type { Deflate, ZstdCompress } from 'node:zlib';

export type TransportCompression = 'zlib-stream' | 'zstd-stream';

/**
 * Whether this Node has zstd (22.15 and later; the Dockerfile's `node:22` does). Without it, a
 * bot asking for `zstd-stream` is refused with `4002` instead of the process failing to start.
 */
export const ZSTD_AVAILABLE: boolean =
  typeof (zlib as { createZstdCompress?: unknown }).createZstdCompress === 'function';

export interface StreamEncoder {
  /** Compresses one message in the connection's context and flushes it. In call order. */
  encode(text: string): Promise<Buffer>;
  /** Frees the context. Whatever is pending rejects. */
  close(): void;
}

export function createStreamEncoder(kind: TransportCompression): StreamEncoder {
  const stream: Deflate | ZstdCompress =
    kind === 'zlib-stream' ? zlib.createDeflate() : zlib.createZstdCompress();
  const flushKind =
    kind === 'zlib-stream' ? zlib.constants.Z_SYNC_FLUSH : zlib.constants.ZSTD_e_flush;

  let chunks: Buffer[] = [];
  let closed = false;
  stream.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
  });
  // A failed context can't be used again: whatever comes next rejects and the caller closes.
  let failure: Error | null = null;
  stream.on('error', (error: Error) => {
    failure = error;
  });

  let queue: Promise<unknown> = Promise.resolve();

  function compressOne(text: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      if (closed || failure !== null) {
        reject(failure ?? new Error('the compressor is closed'));
        return;
      }
      stream.write(Buffer.from(text, 'utf8'));
      stream.flush(flushKind, () => {
        if (failure !== null) {
          reject(failure);
          return;
        }
        const out = Buffer.concat(chunks);
        chunks = [];
        resolve(out);
      });
    });
  }

  return {
    encode(text) {
      const next = queue.then(() => compressOne(text));
      // The queue goes on whatever happens to this one.
      queue = next.catch(() => undefined);
      return next;
    },
    close() {
      if (closed) return;
      closed = true;
      stream.destroy();
    },
  };
}
