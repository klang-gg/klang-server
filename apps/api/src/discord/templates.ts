/**
 * Asking Discord for a server template (docs/00, Discord import; docs/09).
 *
 * `GET {DISCORD_API_URL}/guilds/templates/{code}`, without a key: Discord gives it to
 * anyone who has the code, just like when opening the link. Only the API talks to Discord,
 * never the browser, and carefully:
 *
 * - **No SSRF.** A code is received (`DISCORD_TEMPLATE_CODE`, letters and digits)
 *   and the API builds the address with the environment's base. Redirects aren't followed.
 * - **Timeout and size.** 5 s for everything, and at most 1 MB of body (the biggest real
 *   one we've seen weighs 70 KB; with 1500 channels, about 600 KB).
 * - **It doesn't trust the shape.** `discordTemplateSchema`: whatever doesn't fit is
 *   `2013`.
 * - **Cache.** What's read spends 10 minutes in Valkey: the preview and the "Create" that
 *   follows it read the same thing, and Discord is asked once. A code that doesn't exist,
 *   1 minute. Also, 30 requests per minute across all APIs (`discordGlobal`).
 */
import {
  DISCORD_TEMPLATE_CODE,
  ErrorCode,
  discordTemplateSchema,
  type DiscordTemplate,
} from '@klang/shared';

import { env } from '../env.js';
import { ApiError } from '../errors.js';
import { logger } from '../logger.js';
import { BUCKETS, isAllowed } from '../rate-limit.js';
import { valkey } from '../valkey.js';

export const TIMEOUT_MS = 5000;
export const MAX_BYTES = 1024 * 1024;
const CACHE_SECONDS = 10 * 60;
const CACHE_MISSING_SECONDS = 60;
/** Cached value for a code that doesn't exist (in Valkey: see the notes). */
const MISSING = 'missing';

/** As Discord asks of whoever calls its API: who they are and where to find them. */
const USER_AGENT = 'Klang (https://klang.gg, 1.0)';

const key = (code: string): string => `discord:template:v1:${code}`;

/** The body, at most `max` bytes: if it goes over, it stops reading. */
async function readCapped(response: Response, max: number): Promise<string | null> {
  const declared = Number(response.headers.get('content-length') ?? '0');
  if (declared > max) {
    await response.body?.cancel();
    return null;
  }
  if (!response.body) return '';
  const chunks: Uint8Array[] = [];
  let read = 0;
  // Leaving the loop halfway cancels the body: nothing else is read from Discord.
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    read += chunk.byteLength;
    if (read > max) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Asks Discord, without cache. */
async function askDiscord(code: string): Promise<DiscordTemplate | null> {
  if (!(await isAllowed(BUCKETS.discordGlobal, 'all'))) {
    throw new ApiError(ErrorCode.DISCORD_UNAVAILABLE, 503, { retryAfterSeconds: 60 });
  }

  let response: Response;
  try {
    response = await fetch(`${env.DISCORD_API_URL}/guilds/templates/${code}`, {
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    logger.warn({ err: error, code }, 'Discord does not answer when asked for a template');
    throw new ApiError(ErrorCode.DISCORD_UNAVAILABLE, 502);
  }

  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel();
    logger.warn({ status: response.status, code }, 'Discord does not give the template');
    // 429 (it limits us) and 5xx: try again in a while. Another 4xx: we don't know how to ask for it.
    if (response.status === 429 || response.status >= 500) {
      throw new ApiError(ErrorCode.DISCORD_UNAVAILABLE, 502);
    }
    throw new ApiError(ErrorCode.INVALID_DISCORD_TEMPLATE, 422);
  }

  let body: string | null;
  try {
    body = await readCapped(response, MAX_BYTES);
  } catch (error) {
    logger.warn({ err: error, code }, 'The Discord template arrived truncated');
    throw new ApiError(ErrorCode.DISCORD_UNAVAILABLE, 502);
  }
  if (body === null) throw new ApiError(ErrorCode.INVALID_DISCORD_TEMPLATE, 422);

  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    throw new ApiError(ErrorCode.INVALID_DISCORD_TEMPLATE, 422);
  }
  const template = discordTemplateSchema.safeParse(json);
  if (!template.success) throw new ApiError(ErrorCode.INVALID_DISCORD_TEMPLATE, 422);
  return template.data;
}

/**
 * The template for that code, validated. `5015` if it doesn't exist, `1004` if Discord
 * doesn't answer and `2013` if what it answers isn't a template. What's stored in the cache
 * is the JSON as it arrived (already validated): when reading it, it's validated again,
 * which is cheap and doesn't let an old value from another version slip in with another
 * shape.
 */
export async function fetchDiscordTemplate(code: string): Promise<DiscordTemplate> {
  // The route already validates it; here again, because it's what goes in the URL.
  if (!DISCORD_TEMPLATE_CODE.test(code)) {
    throw new ApiError(ErrorCode.INVALID_PARAMS, 400);
  }

  const cached = await valkey.get(key(code)).catch(() => null);
  if (cached === MISSING) throw new ApiError(ErrorCode.UNKNOWN_DISCORD_TEMPLATE, 404);
  if (cached !== null) {
    let json: unknown = null;
    try {
      json = JSON.parse(cached);
    } catch {
      // A broken entry: it's asked for again.
    }
    const parsed = discordTemplateSchema.safeParse(json);
    if (parsed.success) return parsed.data;
  }

  const template = await askDiscord(code);
  if (template === null) {
    await valkey.set(key(code), MISSING, 'EX', CACHE_MISSING_SECONDS).catch(() => null);
    throw new ApiError(ErrorCode.UNKNOWN_DISCORD_TEMPLATE, 404);
  }
  await valkey
    .set(
      key(code),
      JSON.stringify(template, (_, value: unknown) =>
        typeof value === 'bigint' ? value.toString() : value,
      ),
      'EX',
      CACHE_SECONDS,
    )
    .catch(() => null);
  return template;
}
