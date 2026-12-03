/**
 * Purging files from the attachments CDN (docs/09, deleted files).
 *
 * R2 is served through Cloudflare (`cdn.klangcdn.com`, docs/10), which may keep a copy of
 * an object for a while after it's deleted from the bucket. With `CLOUDFLARE_PURGE_TOKEN`
 * and `CLOUDFLARE_ZONE_ID` set, each deleted URL is purged by its address; without them
 * (development, or until the token exists in production) nothing is called and the copy
 * expires by itself.
 *
 * It never fails the caller: the object is already gone from R2, and a purge that doesn't
 * go out is logged.
 */
import { env } from './env.js';
import { logger } from './logger.js';

/** Cloudflare takes up to 30 files per call on every plan below Enterprise. */
const FILES_PER_CALL = 30;
const TIMEOUT_MS = 10_000;

export async function purgeFromCdn(urls: readonly string[]): Promise<void> {
  const token = env.CLOUDFLARE_PURGE_TOKEN;
  const zone = env.CLOUDFLARE_ZONE_ID;
  if (token === undefined || zone === undefined || urls.length === 0) return;
  for (let i = 0; i < urls.length; i += FILES_PER_CALL) {
    const files = urls.slice(i, i + FILES_PER_CALL);
    try {
      const response = await fetch(
        `https://api.cloudflare.com/client/v4/zones/${zone}/purge_cache`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ files }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        logger.warn({ status: response.status, files: files.length }, 'cdn purge refused');
      }
    } catch (error) {
      logger.warn({ err: error, files: files.length }, 'cdn purge failed');
    }
  }
}
