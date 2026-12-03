import { parseImageProxyPath } from '@klang/shared/image-proxy';
import type { Page } from '@playwright/test';

/**
 * The image proxy in the e2e (Klang 0.0.25, docs/09). The API of the test stack signs with the
 * `.env`'s `IMAGE_PROXY_URL` and `IMAGE_PROXY_KEY` (`.env.example`); the Worker would have to
 * fetch hosts that don't exist (`images.klang.test`), so its answers are given here: any request
 * whose path is a proxy address gets the image. What the browser asks the proxy for, and anything
 * it asks the source directly for, is recorded, to check it never goes to the source.
 */
export async function simulateImageProxy(
  page: Page,
  image: Buffer,
  sourcePrefixes: readonly string[],
): Promise<{ readonly proxied: string[]; readonly direct: string[] }> {
  const proxied: string[] = [];
  const direct: string[] = [];
  page.on('request', (request) => {
    if (sourcePrefixes.some((prefix) => request.url().startsWith(prefix))) {
      direct.push(request.url());
    }
  });
  await page.route(
    (url) => parseImageProxyPath(url.pathname) !== null,
    (route) => {
      const original = parseImageProxyPath(new URL(route.request().url()).pathname);
      if (original !== null) proxied.push(original.url);
      return route.fulfill({ body: image, contentType: 'image/png' });
    },
  );
  return { proxied, direct };
}

/** The original URL a proxy address carries, or `null` if `src` isn't one. */
export function proxiedSource(src: string | null): string | null {
  if (src === null) return null;
  try {
    return parseImageProxyPath(new URL(src).pathname)?.url ?? null;
  } catch {
    return null;
  }
}
