/**
 * Requesting an outside URL without opening the internal network (docs/09, link previews).
 *
 * The rules, all mandatory:
 *
 * - Only `http` and `https`, and only to ports 80 and 443. No user or password in the URL.
 * - The name is resolved here and **all** its addresses have to be public
 *   (`addresses.ts`). A name without a dot (`intranet`) isn't even resolved: the
 *   machine's search domain would complete it.
 * - The connection goes to the **already checked** address, without resolving again:
 *   otherwise, the DNS could answer a public one when checking and `127.0.0.1` when
 *   connecting (rebinding). The certificate is still checked against the name: it goes in
 *   the SNI.
 * - Redirects are followed by hand, at most 3, and each destination goes through all of the
 *   above again.
 * - 5 s in total, redirects included. At most what's asked for is read (≈1 MB) and, in a
 *   page, only up to `</head>`: what's needed is there.
 * - Our own User-Agent, so it's known who's asking.
 *
 * `allowLocal` (tests only, `LINK_PREVIEWS_ALLOW_LOCAL`) opens the machine itself on
 * any port, for the e2e's test pages. Nothing else.
 *
 * The same defences serve the interactions sent to a bot's URL (0.0.26, `safePost`, used by
 * interaction-http.ts): the same URL and address checks, but a `POST`, no redirect followed
 * (a 3xx is an answer like any other) and whatever status comes back is returned.
 *
 * The `FetchFailure` texts are only logged; network.test.ts matches several of them
 * (`/closed address/`, `/port/`, `/took too long/`, `/too many redirects/`).
 */
import { lookup as systemLookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

import { isLoopback, ipRejectionReason } from './addresses.js';

export const USER_AGENT = 'Mozilla/5.0 (compatible; Klangbot/1.0; link previews)';

const PORTS = new Set(['', '80', '443']);
export const MAX_REDIRECTS = 3;
export const TIMEOUT_MS = 5000;

/** A failure when requesting: the URL isn't valid, it couldn't be done, or it didn't answer as it should. */
export class FetchFailure extends Error {
  constructor(
    message: string,
    /** Yes, if it's about the URL or its destination (it won't change); no, if it might work next time. */
    readonly permanent: boolean,
    /** The HTTP code, if it got to answer with one that wasn't 2xx. */
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'FetchFailure';
  }
}

export interface ResolvedAddress {
  readonly address: string;
  readonly family: number;
}

export type Resolver = (host: string) => Promise<readonly ResolvedAddress[]>;

const systemResolver: Resolver = (host) => systemLookup(host, { all: true, verbatim: true });

export interface FetchOptions {
  /** Tests only: lets the machine itself be requested, on any port. */
  readonly allowLocal?: boolean;
  /** How much is read at most, already decompressed. */
  readonly maxBytes: (type: string | null) => number;
  /** Stops reading a page on reaching `</head>`. */
  readonly untilHeadEnd?: boolean;
  readonly accept?: string;
  readonly timeoutMs?: number;
  /** For the tests: who resolves the names. */
  readonly resolver?: Resolver;
}

export interface FetchResponse {
  /** The final URL, after the redirects: the page's relative ones go against it. */
  readonly url: URL;
  readonly status: number;
  /** `content-type` without parameters and in lowercase (`text/html`), or null. */
  readonly type: string | null;
  /** The `charset` of the `content-type`, if it says. */
  readonly charset: string | null;
  readonly body: Buffer;
}

/**
 * Checks the URL's shape. Throws `FetchFailure` if it can't be requested; if it can,
 * returns the parsed URL.
 */
export function checkUrl(text: string | URL, allowLocal = false): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new FetchFailure('not a URL', true);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchFailure(`protocol ${url.protocol} not allowed`, true);
  }
  if (url.username !== '' || url.password !== '') {
    throw new FetchFailure('the URL carries credentials', true);
  }
  // With `allowLocal`, another port is checked when resolving: it's only valid if it's the machine itself.
  if (!PORTS.has(url.port) && !allowLocal) {
    throw new FetchFailure(`port ${url.port} not allowed`, true);
  }
  const host = withoutBrackets(url.hostname);
  if (isIP(host) === 0 && !host.includes('.') && !(allowLocal && host === 'localhost')) {
    throw new FetchFailure('a name without a domain is not resolved', true);
  }
  return url;
}

function withoutBrackets(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/**
 * The public address to connect to for this URL. If any of the ones the DNS gives isn't
 * public, it isn't requested: with a mix, the honest thing is not to trust that name.
 *
 * With `allowLocal` (tests) the machine itself is also valid, and only it on a port other
 * than 80 or 443.
 */
export async function safeAddress(
  url: URL,
  allowLocal: boolean,
  resolver: Resolver = systemResolver,
): Promise<ResolvedAddress> {
  const host = withoutBrackets(url.hostname);
  let addresses: readonly ResolvedAddress[];
  if (isIP(host) !== 0) {
    addresses = [{ address: host, family: isIP(host) }];
  } else {
    try {
      addresses = await resolver(host);
    } catch {
      throw new FetchFailure(`could not resolve ${host}`, false);
    }
  }
  if (addresses.length === 0) throw new FetchFailure(`could not resolve ${host}`, false);

  const usualPort = PORTS.has(url.port);
  for (const address of addresses) {
    if (allowLocal && isLoopback(address.address)) continue;
    if (!usualPort) throw new FetchFailure(`port ${url.port} not allowed`, true);
    const reason = ipRejectionReason(address.address);
    if (reason !== null) {
      throw new FetchFailure(`${host} points to a closed address (${reason})`, true);
    }
  }
  const [first] = addresses;
  if (!first) throw new FetchFailure(`could not resolve ${host}`, false);
  return first;
}

/** What a single request sends: a `GET` of a preview, or a `POST` to an interactions URL. */
interface RequestInit {
  readonly method: 'GET' | 'POST';
  readonly headers: Record<string, string>;
  readonly body?: string;
}

/** A single request, without following redirects, connecting to `address`. */
function requestOnce(
  url: URL,
  address: ResolvedAddress,
  init: RequestInit,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const host = withoutBrackets(url.hostname);

  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: init.method,
        signal,
        // No reused connections: each request connects to the address it just checked, and
        // closes as soon as what was needed has been read.
        agent: false,
        headers: init.headers,
        // It connects to the checked address, without asking the DNS again. The name still
        // goes in `Host` and in the SNI (Node sets it from the URL), so the certificate is
        // validated against it.
        lookup: (_name, lookupOptions, callback) => {
          const all = (lookupOptions as { all?: boolean }).all === true;
          if (all) {
            (callback as (error: null, addresses: ResolvedAddress[]) => void)(null, [address]);
          } else {
            callback(null, address.address, address.family);
          }
        },
        ...(url.protocol === 'https:' && isIP(host) === 0 ? { servername: host } : {}),
      },
      resolve,
    );
    req.on('error', reject);
    req.end(init.body);
  });
}

/** The body, decompressed and read up to `max` bytes at most (or up to `</head>`). */
async function readBody(
  response: IncomingMessage,
  max: number,
  untilHeadEnd: boolean,
): Promise<Buffer> {
  const encoding = (response.headers['content-encoding'] ?? '').toLowerCase();
  const stream =
    encoding === 'gzip' || encoding === 'x-gzip'
      ? response.pipe(createGunzip())
      : encoding === 'deflate'
        ? response.pipe(createInflate())
        : encoding === 'br'
          ? response.pipe(createBrotliDecompress())
          : response;

  const chunks: Buffer[] = [];
  let read = 0;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      const fits = chunk.subarray(0, max - read);
      chunks.push(fits);
      read += fits.length;
      if (read >= max) break;
      // `</head` may be split across two chunks: it's checked with a bit of the previous one.
      if (
        untilHeadEnd &&
        /<\/head|<body/i.test(Buffer.concat(chunks.slice(-2)).toString('latin1'))
      ) {
        break;
      }
    }
  } catch {
    // A truncated or badly compressed body: whatever arrived is used.
  } finally {
    // Nothing more than needed is read: the connection is cut.
    response.destroy();
    if (stream !== response) stream.destroy();
  }
  return Buffer.concat(chunks);
}

/**
 * Requests a URL following the rules above. Throws `FetchFailure` if it can't or doesn't
 * answer with a 2xx.
 */
export async function safeFetch(text: string, options: FetchOptions): Promise<FetchResponse> {
  const allowLocal = options.allowLocal ?? false;
  const signal = AbortSignal.timeout(options.timeoutMs ?? TIMEOUT_MS);
  let url = checkUrl(text, allowLocal);

  for (let hop = 0; ; hop++) {
    const address = await safeAddress(url, allowLocal, options.resolver);
    let response: IncomingMessage;
    try {
      response = await requestOnce(
        url,
        address,
        {
          method: 'GET',
          headers: {
            'user-agent': USER_AGENT,
            accept: options.accept ?? '*/*',
            // The preview is stored once and everyone reading the message sees it, whatever
            // language they speak: in English, the default language, if the page has several.
            'accept-language': 'en',
            'accept-encoding': 'gzip, deflate, br',
          },
        },
        signal,
      );
    } catch {
      throw new FetchFailure(
        signal.aborted ? 'took too long' : `could not connect to ${url.host}`,
        false,
      );
    }

    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    if (status >= 300 && status < 400 && location !== undefined) {
      response.destroy();
      if (hop >= MAX_REDIRECTS) throw new FetchFailure('too many redirects', true);
      // The next one goes through the same checks: the destination can be anything.
      url = checkUrl(new URL(location, url), allowLocal);
      continue;
    }
    if (status < 200 || status >= 300) {
      response.destroy();
      // A 4xx won't change; a 5xx or a 429, maybe next time.
      throw new FetchFailure(
        `answered ${String(status)}`,
        status >= 400 && status < 500 && status !== 429,
        status,
      );
    }

    const fullType = (response.headers['content-type'] ?? '').toLowerCase();
    const withoutParams = (fullType.split(';')[0] ?? '').trim();
    const type = withoutParams === '' ? null : withoutParams;
    const charset = /charset="?([\w-]+)/.exec(fullType)?.[1] ?? null;
    // Only a page is cut at `</head>`: in an image, those bytes may appear by themselves.
    const isPage = type === 'text/html' || type === 'application/xhtml+xml';
    const body = await readBody(
      response,
      options.maxBytes(type),
      isPage && (options.untilHeadEnd ?? false),
    );
    if (signal.aborted && body.length === 0) throw new FetchFailure('took too long', false);
    return { url, status, type, charset, body };
  }
}

// --- One GET, as the fetch API gives it (0.0.30) -------------------------------------------

/**
 * A single `GET` with the rules above, as the fetch API takes and gives it: what a self-hosted
 * install's image proxy fetches the images of other sites with (docs/14; self-media.ts), where
 * Cloudflare's network isn't there to keep it off private addresses. The name resolved here,
 * every address public (or the machine itself with `allowLocal`), the connection to the checked
 * address, **no redirect followed** (the proxy follows them, checking each one) and the body as
 * it arrives, for the proxy to cut. Throws `FetchFailure` if it couldn't ask.
 */
export async function safeFetchOnce(
  request: Request,
  options: { readonly allowLocal?: boolean; readonly resolver?: Resolver } = {},
): Promise<Response> {
  const allowLocal = options.allowLocal ?? false;
  const url = checkUrl(request.url, allowLocal);
  const address = await safeAddress(url, allowLocal, options.resolver);
  let response: IncomingMessage;
  try {
    response = await requestOnce(
      url,
      address,
      { method: 'GET', headers: Object.fromEntries(request.headers) },
      request.signal,
    );
  } catch {
    throw new FetchFailure(
      request.signal.aborted ? 'took too long' : `could not connect to ${url.host}`,
      false,
    );
  }
  const status = response.statusCode ?? 0;
  const headers = new Headers();
  for (const [name, value] of Object.entries(response.headers)) {
    for (const one of [value ?? []].flat()) headers.append(name, one);
  }
  // A status the fetch API can't carry, or one without a body: nothing to read.
  const bodiless = status === 204 || status === 304 || status < 200 || status > 599;
  if (bodiless) response.destroy();
  return new Response(bodiless ? null : (Readable.toWeb(response) as ReadableStream<Uint8Array>), {
    status: status < 200 || status > 599 ? 502 : status,
    headers,
  });
}

// --- A POST to an interactions URL (0.0.26) ---------------------------------------------------

export interface PostOptions {
  /** The JSON sent, as text: the exact bytes that were signed. */
  readonly body: string;
  /** Its headers (the signature's, the type, the User-Agent). */
  readonly headers: Record<string, string>;
  /** Cuts it: the deadline. */
  readonly signal: AbortSignal;
  /** At most this much of the answer is read; more is `tooLarge`. */
  readonly maxBytes: number;
  /** Tests only: the machine itself, on any port. */
  readonly allowLocal?: boolean;
  readonly resolver?: Resolver;
}

export interface PostResponse {
  readonly status: number;
  /** `content-type` without parameters, in lowercase, or null. */
  readonly type: string | null;
  readonly body: Buffer;
  /** The answer went over `maxBytes` (only that much was read). */
  readonly tooLarge: boolean;
}

/**
 * A `POST` with the rules above, to an already checked URL (`checkUrl`, and whatever the caller
 * adds, like https only): the name resolved here, every address public (or the machine itself
 * with `allowLocal`), the connection to the checked address, our User-Agent, **no redirect
 * followed** and the answer read up to `maxBytes`. Any status comes back. Throws `FetchFailure`
 * if it couldn't ask (`/closed address/`, `/could not resolve/`, `/could not connect/`,
 * `/took too long/`).
 */
export async function safePost(url: URL, options: PostOptions): Promise<PostResponse> {
  const allowLocal = options.allowLocal ?? false;
  const address = await safeAddress(url, allowLocal, options.resolver);
  let response: IncomingMessage;
  try {
    response = await requestOnce(
      url,
      address,
      {
        method: 'POST',
        headers: { ...options.headers, 'content-length': String(Buffer.byteLength(options.body)) },
        body: options.body,
      },
      options.signal,
    );
  } catch {
    throw new FetchFailure(
      options.signal.aborted ? 'took too long' : `could not connect to ${url.host}`,
      false,
    );
  }
  const status = response.statusCode ?? 0;
  const fullType = (response.headers['content-type'] ?? '').toLowerCase();
  const withoutParams = (fullType.split(';')[0] ?? '').trim();
  // One byte more than allowed says whether it went over.
  const body = await readBody(response, options.maxBytes + 1, false);
  if (options.signal.aborted) throw new FetchFailure('took too long', false);
  return {
    status,
    type: withoutParams === '' ? null : withoutParams,
    body: body.subarray(0, options.maxBytes),
    tooLarge: body.length > options.maxBytes,
  };
}
