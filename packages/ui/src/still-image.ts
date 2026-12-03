/**
 * Animated things, still until hovered (docs/08, animated media).
 *
 * A list with twenty GIF avatars is twenty animations the browser decodes and repaints
 * non-stop, even if nobody is looking. What a list shows is the **first frame**,
 * extracted here on the client; the real GIF is only painted on hover (or focus) of the
 * row that carries it, and that is decided by the CSS (theme.css, `[data-animated-image]`),
 * without React noticing.
 *
 * How the frame is extracted, in any browser:
 *
 *  1. `fetch` with CORS (the CDN allows it for the app, docs/01): an `<img>` from another
 *     origin can be painted onto a canvas, but the canvas becomes "tainted" and can no
 *     longer be exported. With CORS, it can.
 *  2. `createImageBitmap(blob)` decodes only the first frame, off the main thread
 *     (Chromium, Electron, Firefox and Safari). If it's missing or fails, plan B is an
 *     `<img>` with the blob as `blob:` (same origin) freshly loaded, which is on its first
 *     frame.
 *  3. It's drawn onto a canvas, scaled down to `frameSize` px at most (in a list it's shown
 *     at 32, and keeping a 512 px frame per avatar is wasted memory), and saved as a PNG
 *     in a `blob:`.
 *
 * If any of that fails (no CORS, no network), the image shows animated, as before:
 * nothing broken, just less saving. The GIF painted on hover is requested with the same
 * mode (`crossOrigin="anonymous"`), so it comes out of the browser cache instantly.
 */
import { useCallback, useEffect, useSyncExternalStore } from 'react';

/**
 * Whether an image moves, by its URL. The API stores animated ones with `a_` in front of
 * the name (`a_<snowflake>.webp`, `withAnimatedMark`): a WebP or a PNG can also move,
 * and the extension isn't enough. A `.gif` without the mark (uploaded before it existed)
 * counts too. An animated WebP or APNG from before the mark isn't recognised and shows as
 * it did until now, animated; it's fixed by uploading it again.
 */
export function isAnimatedImage(url: string | null | undefined): boolean {
  if (!url) return false;
  if (url.startsWith('data:')) return url.startsWith('data:image/gif');
  if (url.startsWith('blob:')) return false;
  const path = (url.split(/[?#]/, 1)[0] ?? '').toLowerCase();
  const name = path.slice(path.lastIndexOf('/') + 1);
  return name.startsWith('a_') || name.endsWith('.gif');
}

/**
 * A map that doesn't grow without limit: past the limit, whatever has gone longest without
 * use goes (reading also counts as use). What `canEvict` says no to (what's on screen)
 * doesn't go: for a while it may exceed the limit rather than leave an image without a
 * frame.
 */
export class BoundedCache<K, V> {
  private readonly map = new Map<K, V>();

  constructor(
    readonly limit: number,
    private readonly onEvict: (key: K, value: V) => void = () => undefined,
    private readonly canEvict: (key: K) => boolean = () => true,
  ) {}

  get size(): number {
    return this.map.size;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  /** Reads it and puts it last in the queue: it's the most recent. */
  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key) as V;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  /** Reads it without touching the order. */
  peek(key: K): V | undefined {
    return this.map.get(key);
  }

  set(key: K, value: V): void {
    const previous = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    if (previous !== undefined && previous !== value) this.onEvict(key, previous);
    this.trim(key);
  }

  /** What has just come in isn't evicted: it was requested to be used right away. */
  private trim(newest: K): void {
    if (this.map.size <= this.limit) return;
    for (const [key, value] of this.map) {
      if (this.map.size <= this.limit) return;
      if (key === newest || !this.canEvict(key)) continue;
      this.map.delete(key);
      this.onEvict(key, value);
    }
  }
}

export type StillFrame =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly url: string }
  | { readonly status: 'failed' };

const LOADING: StillFrame = { status: 'loading' };
const FAILED: StillFrame = { status: 'failed' };

/** How many frames are kept. A 256 px PNG is a few tens of KB. */
const LIMIT = 300;

const listeners = new Map<string, Set<() => void>>();

const frames = new BoundedCache<string, StillFrame>(
  LIMIT,
  (_, frame) => {
    if (frame.status === 'ready') URL.revokeObjectURL(frame.url);
  },
  (key) => (listeners.get(key)?.size ?? 0) === 0,
);

function keyOf(url: string, frameSize: number): string {
  return `${String(frameSize)} ${url}`;
}

function notify(key: string): void {
  for (const listener of listeners.get(key) ?? []) listener();
}

type Source = ImageBitmap | HTMLImageElement;

async function decode(blob: Blob): Promise<{ source: Source; release: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob);
      return {
        source: bitmap,
        release: () => {
          bitmap.close();
        },
      };
    } catch {
      // Plan B, below.
    }
  }
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  return {
    source: img,
    release: () => {
      URL.revokeObjectURL(url);
    },
  };
}

async function extractFrame(url: string, frameSize: number): Promise<string> {
  // The same mode as the GIF's `<img crossOrigin="anonymous">`: that way they share the cache.
  const response = await fetch(url, { mode: 'cors', credentials: 'same-origin' });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  const { source, release } = await decode(await response.blob());
  try {
    const width = source instanceof HTMLImageElement ? source.naturalWidth : source.width;
    const height = source instanceof HTMLImageElement ? source.naturalHeight : source.height;
    if (width === 0 || height === 0) throw new Error('no size');
    const scale = Math.min(1, frameSize / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('no canvas');
    context.imageSmoothingQuality = 'high';
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    const png = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, 'image/png');
    });
    if (!png) throw new Error('no PNG');
    return URL.createObjectURL(png);
  } finally {
    release();
  }
}

/** Requests the frame if it isn't requested already. */
function request(url: string, frameSize: number): void {
  const key = keyOf(url, frameSize);
  if (frames.has(key)) return;
  frames.set(key, LOADING);
  extractFrame(url, frameSize).then(
    (frame) => {
      frames.set(key, { status: 'ready', url: frame });
      notify(key);
    },
    () => {
      frames.set(key, FAILED);
      notify(key);
    },
  );
}

/**
 * The first frame of `url`, if `active`. When it mounts again (a virtualised list does it
 * at every step) it comes from the cache on the first render, with no gap.
 */
export function useStillFrame(
  url: string,
  active: boolean,
  frameSize: number,
): StillFrame | undefined {
  const key = keyOf(url, frameSize);
  const subscribe = useCallback(
    (listener: () => void) => {
      let forThisKey = listeners.get(key);
      if (!forThisKey) {
        forThisKey = new Set();
        listeners.set(key, forThisKey);
      }
      forThisKey.add(listener);
      return () => {
        forThisKey.delete(listener);
        if (forThisKey.size === 0) listeners.delete(key);
      };
    },
    [key],
  );
  const frame = useSyncExternalStore(
    subscribe,
    () => frames.peek(key),
    () => undefined,
  );

  useEffect(() => {
    if (!active) return;
    request(url, frameSize);
    // The most recent is the last to go.
    frames.get(key);
  }, [active, url, frameSize, key]);

  return active ? frame : undefined;
}

/** "Reduce motion", read on mount (changing it with the app open is rare). */
export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}
