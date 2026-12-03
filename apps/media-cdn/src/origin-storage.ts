/**
 * The bucket read by HTTP at its public base URL: in development, MinIO's (`R2_PUBLIC_BASE_URL`,
 * `scripts/dev.mjs`), which stands in for R2. Production reads through the R2 binding (index.ts).
 */
import type { MediaStorage, StoredObject } from '@klang/bot-api/media-cdn';

/** The bucket by HTTP, at its public base URL (development, against MinIO). */
export function originStorage(
  base: string,
  fetcher: (request: Request) => Promise<Response> = (request) => fetch(request),
): MediaStorage {
  return {
    async get(key): Promise<StoredObject | null> {
      const response = await fetcher(new Request(`${base.replace(/\/+$/, '')}/${key}`));
      if (response.status === 404 || response.status === 403) {
        await response.body?.cancel();
        return null;
      }
      if (response.status !== 200 || response.body === null) {
        await response.body?.cancel();
        throw new Error(`the bucket answered ${String(response.status)}`);
      }
      return {
        body: response.body,
        size: Number(response.headers.get('content-length') ?? Number.NaN),
        etag: response.headers.get('etag'),
      };
    },
  };
}
