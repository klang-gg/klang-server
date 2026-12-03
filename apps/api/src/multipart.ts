/**
 * `multipart/form-data` read as it arrives (Klang 0.0.27, U7; docs/12, C.6): the bot libraries
 * send their files that way (`payload_json` and `files[n]`), and the API passes each file on to
 * storage without holding it whole. The text fields are kept (capped); each file goes, chunk by
 * chunk, to the sink its handler gives, and the next chunk isn't read until the sink has taken
 * the last one: that's what keeps memory flat whatever the file weighs.
 *
 * By hand and not with a dependency: it's one state machine over `Buffer.indexOf` (RFC 7578),
 * and it only serves the routes that take files (`/api/v10` and the webhook routes).
 */

/** A file part, as its headers describe it. */
export interface MultipartFileInfo {
  /** The field's name (`files[0]`). */
  readonly name: string;
  /** The name the client gave the file, decoded, as is (it's sanitized when stored). */
  readonly filename: string;
  /** The part's `Content-Type`, if it had one: what the client says, never trusted. */
  readonly contentType: string | null;
}

/** Where a file's bytes go. Awaiting `write` is what holds the request back. */
export interface MultipartFileSink {
  write(chunk: Buffer): Promise<void>;
  end(): Promise<void>;
}

export interface MultipartHandlers {
  /** A text field, whole. */
  field(name: string, value: string): void;
  /** A file part starts: where its bytes go. Throwing stops the reading. */
  file(info: MultipartFileInfo): Promise<MultipartFileSink>;
}

export interface MultipartLimits {
  /** The most all the text fields may add up to, in bytes. */
  readonly fieldBytes: number;
  /** The most parts in a body. */
  readonly parts: number;
  /** The most a part's headers may take. */
  readonly headerBytes: number;
}

export const DEFAULT_MULTIPART_LIMITS: MultipartLimits = {
  fieldBytes: 1024 * 1024,
  parts: 64,
  headerBytes: 16 * 1024,
};

/** A body that can't be read as a form: the client's fault (`400`). */
export class MultipartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MultipartError';
  }
}

/** The boundary of a `multipart/form-data` content type, or null. */
export function boundaryOf(contentType: string): string | null {
  if (!/^\s*multipart\/form-data\s*(;|$)/i.test(contentType)) return null;
  const match = /;\s*boundary=(?:"([^"]{1,70})"|([^\s;]{1,70}))/i.exec(contentType);
  return match?.[1] ?? match?.[2] ?? null;
}

/** A header's parameter: `name="payload_json"` → `payload_json`. */
export function headerParameter(header: string, name: string): string | null {
  const quoted = new RegExp(`(?:^|;)\\s*${name}="((?:[^"\\\\]|\\\\.)*)"`, 'i').exec(header);
  if (quoted?.[1] !== undefined) return quoted[1].replace(/\\(.)/g, '$1');
  const bare = new RegExp(`(?:^|;)\\s*${name}=([^;\\s]+)`, 'i').exec(header);
  return bare?.[1] ?? null;
}

/**
 * The file name of a part: RFC 5987's `filename*=UTF-8''…` if there is one (aiohttp writes it for
 * names that aren't ASCII), else `filename` (undici writes the UTF-8 bytes as they are and
 * escapes `"` and line breaks as `%22`, `%0D` and `%0A`). Null without either: a text field.
 */
function filenameOf(disposition: string): string | null {
  const extended = headerParameter(disposition, 'filename\\*');
  if (extended !== null) {
    const match = /^([\w-]*)'[^']*'(.*)$/.exec(extended);
    if (match?.[2] !== undefined) {
      try {
        return decodeURIComponent(match[2]);
      } catch {
        // Not valid percent-encoding: the plain `filename`, if any.
      }
    }
  }
  const plain = headerParameter(disposition, 'filename');
  if (plain === null) return null;
  return plain.replace(/%22/gi, '"').replace(/%0D/gi, '\r').replace(/%0A/gi, '\n');
}

const CRLF = Buffer.from('\r\n');
const HEADERS_END = Buffer.from('\r\n\r\n');
const DASH = 0x2d;

type Part =
  | { readonly kind: 'field'; readonly name: string; chunks: Buffer[] }
  | { readonly kind: 'file'; readonly sink: MultipartFileSink }
  | { readonly kind: 'skip' };

/**
 * Reads a `multipart/form-data` body from `source` (a request, as it arrives), handing out its
 * fields and files. Resolves once the closing delimiter is read; throws `MultipartError` if the
 * body isn't a form, is cut short or goes over `limits`, and whatever a handler or a sink throws.
 * What a sink got before an error is the caller's to undo.
 */
export async function readMultipart(
  source: AsyncIterable<Buffer | Uint8Array | string> | Iterable<Buffer | Uint8Array | string>,
  boundary: string,
  handlers: MultipartHandlers,
  limits: MultipartLimits = DEFAULT_MULTIPART_LIMITS,
): Promise<void> {
  // Every delimiter is `CRLF--boundary`: a virtual CRLF in front makes the first one look the same.
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  let buffer: Buffer = CRLF;
  // Changed inside `advance`: typed whole, so the checks after it aren't narrowed away.
  let state = 'preamble' as 'preamble' | 'delimited' | 'headers' | 'body' | 'done';
  let part: Part | null = null;
  let parts = 0;
  let fieldBytes = 0;

  const emit = async (data: Buffer): Promise<void> => {
    if (data.length === 0 || part === null) return;
    if (part.kind === 'file') await part.sink.write(data);
    else if (part.kind === 'field') {
      fieldBytes += data.length;
      if (fieldBytes > limits.fieldBytes) throw new MultipartError('The form’s text is too long.');
      part.chunks.push(data);
    }
  };

  const finish = async (): Promise<void> => {
    const ended = part;
    part = null;
    if (ended === null) return;
    if (ended.kind === 'file') await ended.sink.end();
    else if (ended.kind === 'field') {
      handlers.field(ended.name, Buffer.concat(ended.chunks).toString('utf8'));
    }
  };

  const startPart = async (headerBlock: string): Promise<void> => {
    const headers = headerBlock.split('\r\n');
    const header = (name: string): string | null => {
      const line = headers.find((value) => value.toLowerCase().startsWith(`${name}:`));
      return line === undefined ? null : line.slice(name.length + 1).trim();
    };
    const disposition = header('content-disposition') ?? '';
    const name = /^form-data\b/i.test(disposition) ? headerParameter(disposition, 'name') : null;
    if (name === null) {
      part = { kind: 'skip' };
      return;
    }
    const filename = filenameOf(disposition);
    if (filename === null) {
      part = { kind: 'field', name, chunks: [] };
      return;
    }
    part = {
      kind: 'file',
      sink: await handlers.file({ name, filename, contentType: header('content-type') }),
    };
  };

  /** Whatever the buffer allows, in order. */
  const advance = async (): Promise<void> => {
    for (;;) {
      if (state === 'done') return;
      if (state === 'preamble' || state === 'body') {
        const at = buffer.indexOf(delimiter);
        if (at === -1) {
          // Everything but what could be the start of a delimiter.
          const safe = buffer.length - (delimiter.length - 1);
          if (safe > 0) {
            if (state === 'body') await emit(buffer.subarray(0, safe));
            buffer = buffer.subarray(safe);
          }
          return;
        }
        if (state === 'body') {
          await emit(buffer.subarray(0, at));
          await finish();
        }
        buffer = buffer.subarray(at + delimiter.length);
        state = 'delimited';
        continue;
      }
      if (state === 'delimited') {
        if (buffer.length < 2) return;
        if (buffer[0] === DASH && buffer[1] === DASH) {
          state = 'done';
          return;
        }
        const eol = buffer.indexOf(CRLF);
        if (eol === -1) {
          if (buffer.length > 256) throw new MultipartError('A delimiter is malformed.');
          return;
        }
        // Only whitespace may follow a delimiter (RFC 2046's transport padding).
        if (!/^[ \t]*$/.test(buffer.subarray(0, eol).toString('latin1'))) {
          throw new MultipartError('A delimiter is malformed.');
        }
        buffer = buffer.subarray(eol + CRLF.length);
        parts++;
        if (parts > limits.parts) throw new MultipartError('The form has too many parts.');
        state = 'headers';
        continue;
      }
      // Headers: a part without any starts right away with the blank line.
      if (buffer.length >= 2 && buffer[0] === 0x0d && buffer[1] === 0x0a) {
        buffer = buffer.subarray(CRLF.length);
        await startPart('');
        state = 'body';
        continue;
      }
      const end = buffer.indexOf(HEADERS_END);
      if (end === -1) {
        if (buffer.length > limits.headerBytes)
          throw new MultipartError('A part’s headers are too long.');
        return;
      }
      if (end > limits.headerBytes) throw new MultipartError('A part’s headers are too long.');
      const block = buffer.subarray(0, end).toString('utf8');
      buffer = buffer.subarray(end + HEADERS_END.length);
      await startPart(block);
      state = 'body';
    }
  };

  for await (const chunk of source) {
    const bytes =
      typeof chunk === 'string'
        ? Buffer.from(chunk)
        : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (state === 'done') continue;
    buffer = buffer.length === 0 ? bytes : Buffer.concat([buffer, bytes]);
    await advance();
  }
  if (state !== 'done') throw new MultipartError('The form ends before its closing delimiter.');
}
