import { describe, expect, it } from 'vitest';

import {
  MultipartError,
  boundaryOf,
  readMultipart,
  type MultipartFileInfo,
  type MultipartLimits,
} from './multipart.js';

/**
 * The streaming form reader (0.0.27, U7): what discord.js (undici's `FormData`) and discord.py
 * (aiohttp) send, read in chunks of any size, without ever holding a file whole.
 */

interface Read {
  readonly fields: Map<string, string>;
  readonly files: { info: MultipartFileInfo; bytes: Buffer }[];
}

async function encode(form: FormData): Promise<{ body: Buffer; boundary: string }> {
  const request = new Request('http://localhost/', { method: 'POST', body: form });
  const body = Buffer.from(await request.arrayBuffer());
  const boundary = boundaryOf(request.headers.get('content-type') ?? '');
  if (boundary === null) throw new Error('no boundary');
  return { body, boundary };
}

function chunks(body: Buffer, size: number): Buffer[] {
  const out: Buffer[] = [];
  for (let i = 0; i < body.length; i += size) out.push(body.subarray(i, i + size));
  return out;
}

async function read(
  source: Iterable<Buffer> | AsyncIterable<Buffer>,
  boundary: string,
  limits?: MultipartLimits,
): Promise<Read> {
  const fields = new Map<string, string>();
  const files: Read['files'] = [];
  await readMultipart(
    source,
    boundary,
    {
      field: (name, value) => {
        fields.set(name, value);
      },
      file: (info) => {
        const parts: Buffer[] = [];
        return Promise.resolve({
          write: (chunk) => {
            parts.push(Buffer.from(chunk));
            return Promise.resolve();
          },
          end: () => {
            files.push({ info, bytes: Buffer.concat(parts) });
            return Promise.resolve();
          },
        });
      },
    },
    limits,
  );
  return { fields, files };
}

function bytes(length: number, seed = 7): Buffer {
  const out = Buffer.alloc(length);
  let value = seed;
  for (let i = 0; i < length; i++) {
    value = (value * 1103515245 + 12345) & 0x7fffffff;
    out[i] = value & 0xff;
  }
  return out;
}

describe('readMultipart', () => {
  it('the boundary of a content type, and nothing for one that isn’t a form', () => {
    expect(boundaryOf('multipart/form-data; boundary=abc')).toBe('abc');
    expect(boundaryOf('multipart/form-data; boundary="a b"')).toBe('a b');
    expect(boundaryOf('Multipart/Form-Data;boundary=----x')).toBe('----x');
    expect(boundaryOf('multipart/form-data')).toBeNull();
    expect(boundaryOf('application/json; boundary=abc')).toBeNull();
  });

  it('payload_json and two files, whatever the chunk size (1 byte, 7, 64 KiB)', async () => {
    const first = bytes(100_000, 1);
    // A file that carries what looks like a delimiter, without being one.
    const tricky = Buffer.concat([Buffer.from('\r\n--'), bytes(5000, 2), Buffer.from('\r\n')]);
    const form = new FormData();
    form.append('files[0]', new Blob([first], { type: 'image/png' }), 'cat.png');
    form.append('files[1]', new Blob([tricky]), 'notes.txt');
    form.append('payload_json', JSON.stringify({ content: 'hi', attachments: [{ id: 0 }] }));
    const { body, boundary } = await encode(form);
    for (const size of [1, 7, 65_536]) {
      const got = await read(
        size === 1
          ? chunks(body.subarray(0, 4000), 1).concat([body.subarray(4000)])
          : chunks(body, size),
        boundary,
      );
      expect(got.fields.get('payload_json')).toBe('{"content":"hi","attachments":[{"id":0}]}');
      expect(got.files.map((file) => file.info)).toEqual([
        { name: 'files[0]', filename: 'cat.png', contentType: 'image/png' },
        { name: 'files[1]', filename: 'notes.txt', contentType: 'application/octet-stream' },
      ]);
      expect(got.files[0]?.bytes.equals(first)).toBe(true);
      expect(got.files[1]?.bytes.equals(tricky)).toBe(true);
    }
  });

  it('file names as undici and aiohttp write them: UTF-8, escaped quotes, filename*', async () => {
    const boundary = 'b0undary';
    const body = Buffer.from(
      [
        `--${boundary}`,
        'Content-Disposition: form-data; name="files[0]"; filename="café %22one%22.txt"',
        '',
        'a',
        `--${boundary}`,
        `Content-Disposition: form-data; name="files[1]"; filename="x.txt"; filename*=utf-8''%F0%9F%90%88.txt`,
        'Content-Type: text/plain',
        '',
        'b',
        `--${boundary}--`,
        '',
      ].join('\r\n'),
      'utf8',
    );
    const got = await read([body], boundary);
    expect(got.files.map((file) => file.info.filename)).toEqual(['café "one".txt', '🐈.txt']);
  });

  it('a body cut before its closing delimiter is refused', async () => {
    const form = new FormData();
    form.append('files[0]', new Blob([bytes(1000)]), 'a.bin');
    const { body, boundary } = await encode(form);
    await expect(read([body.subarray(0, body.length - 10)], boundary)).rejects.toBeInstanceOf(
      MultipartError,
    );
  });

  it('the limits: the text, the parts and the headers', async () => {
    const form = new FormData();
    form.append('payload_json', 'x'.repeat(2000));
    const { body, boundary } = await encode(form);
    await expect(
      read([body], boundary, { fieldBytes: 1000, parts: 10, headerBytes: 1024 }),
    ).rejects.toThrow('too long');

    const many = new FormData();
    for (let i = 0; i < 5; i++) many.append(`f${String(i)}`, 'v');
    const encoded = await encode(many);
    await expect(
      read([encoded.body], encoded.boundary, { fieldBytes: 1000, parts: 3, headerBytes: 1024 }),
    ).rejects.toThrow('too many parts');

    const header = Buffer.from(
      `--b\r\nContent-Disposition: form-data; name="a"\r\nX-Long: ${'y'.repeat(3000)}\r\n\r\n1\r\n--b--\r\n`,
    );
    await expect(
      read([header], 'b', { fieldBytes: 1000, parts: 3, headerBytes: 1024 }),
    ).rejects.toThrow('headers are too long');
  });

  it('holds the request back: a slow sink means nothing more is read (memory stays flat)', async () => {
    // 40 MiB in 64 KiB chunks, produced on demand; the sink takes 1 ms per chunk. Without the
    // backpressure, the producer would run ahead and the reader would pile it all up.
    const size = 40 * 1024 * 1024;
    const chunk = bytes(64 * 1024);
    const boundary = 'slow-boundary';
    let produced = 0;
    let consumed = 0;
    let maxAhead = 0;
    async function* source(): AsyncGenerator<Buffer> {
      yield Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="files[0]"; filename="big.bin"\r\n\r\n`,
      );
      while (produced < size) {
        // As a socket gives it: a chunk at a time, on later turns.
        await Promise.resolve();
        produced += chunk.length;
        maxAhead = Math.max(maxAhead, produced - consumed);
        yield chunk;
      }
      yield Buffer.from(`\r\n--${boundary}--\r\n`);
    }
    await readMultipart(source(), boundary, {
      field: () => undefined,
      file: () =>
        Promise.resolve({
          write: async (data) => {
            await new Promise((resolve) => setImmediate(resolve));
            consumed += data.length;
          },
          end: () => Promise.resolve(),
        }),
    });
    expect(consumed).toBe(size);
    // Never more than a couple of chunks between what came in and what went on.
    expect(maxAhead).toBeLessThanOrEqual(3 * chunk.length);
  });
});
