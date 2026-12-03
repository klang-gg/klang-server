import { Button, cn } from '@klang/ui';
import { ZoomIn, ZoomOut } from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { useTranslation } from 'react-i18next';

/** The side of the frame where it's cropped, in screen pixels. */
const FRAME = 224;
/** The stage around it: lets you see, dimmed, what stays outside. */
const STAGE = 288;
/** The side of the output image: plenty for an 80 px icon on dense screens. */
const OUTPUT = 512;
const MAX_ZOOM = 4;
const KEYBOARD_STEP = 8;

interface Size {
  readonly width: number;
  readonly height: number;
}

interface Framing {
  readonly zoom: number;
  /** Offset of the image's center from the frame's, in screen pixels. */
  readonly x: number;
  readonly y: number;
}

/** The image always covers the whole frame: no empty edges in the icon. */
function clamp(framing: Framing, size: Size): Framing {
  const zoom = Math.min(MAX_ZOOM, Math.max(1, framing.zoom));
  const scale = (FRAME / Math.min(size.width, size.height)) * zoom;
  const slackX = (size.width * scale - FRAME) / 2;
  const slackY = (size.height * scale - FRAME) / 2;
  return {
    zoom,
    x: Math.min(slackX, Math.max(-slackX, framing.x)),
    y: Math.min(slackY, Math.max(-slackY, framing.y)),
  };
}

/** Paints the crop on an `OUTPUT` × `OUTPUT` canvas and returns it as a file. */
async function crop(image: HTMLImageElement, framing: Framing): Promise<File> {
  const scale = (FRAME / Math.min(image.naturalWidth, image.naturalHeight)) * framing.zoom;
  const side = FRAME / scale;
  const sx = image.naturalWidth / 2 - (FRAME / 2 + framing.x) / scale;
  const sy = image.naturalHeight / 2 - (FRAME / 2 + framing.y) / scale;

  const canvas = document.createElement('canvas');
  canvas.width = OUTPUT;
  canvas.height = OUTPUT;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Could not crop the image.');
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, sx, sy, side, side, 0, 0, OUTPUT, OUTPUT);

  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, 'image/webp', 0.92);
  });
  if (!blob) throw new Error('Could not crop the image.');
  // If the browser can't do WebP, `toBlob` returns a PNG: the type rules.
  const extension = blob.type === 'image/webp' ? 'webp' : 'png';
  return new File([blob], `icon.${extension}`, { type: blob.type });
}

/**
 * Crop an image to a square before uploading it: drag to frame it and zoom with the wheel,
 * the slider or + and −. The arrow keys move the image.
 *
 * The frame has the shape it'll be seen with (rounded square for a server, circle for a
 * person), and what stays outside shows dimmed around it: that way you know what's lost.
 * The output is a 512 px WebP, so a 12 MB phone photo uploads in a few KB.
 */
export function ImageCropper({
  file,
  shape = 'square',
  onDone,
  onCancel,
}: {
  readonly file: File;
  readonly shape?: 'square' | 'circle';
  readonly onDone: (cropped: File) => void;
  readonly onCancel: () => void;
}) {
  const { t } = useTranslation(['people', 'common']);
  const [url, setUrl] = useState<string | null>(null);
  const [size, setSize] = useState<Size | null>(null);
  const [framing, setFraming] = useState<Framing>({ zoom: 1, x: 0, y: 0 });
  const [cropping, setCropping] = useState(false);
  // A `people` key: it's translated when painting.
  const [error, setError] = useState<'crop.failed' | 'crop.cannotOpen' | null>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const drag = useRef<{ x: number; y: number; from: Framing } | null>(null);

  // An object URL is a resource that has to be released: it's a real effect. Whoever uses
  // this gives it a `key` per file, so the framing starts from scratch with each one.
  useEffect(() => {
    const created = URL.createObjectURL(file);
    setUrl(created);
    return () => {
      URL.revokeObjectURL(created);
    };
  }, [file]);

  const move = (change: Partial<Framing>): void => {
    if (!size) return;
    setFraming((before) => clamp({ ...before, ...change }, size));
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (!size) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { x: event.clientX, y: event.clientY, from: framing };
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const start = drag.current;
    if (!start || !size) return;
    setFraming(
      clamp(
        {
          zoom: start.from.zoom,
          x: start.from.x + event.clientX - start.x,
          y: start.from.y + event.clientY - start.y,
        },
        size,
      ),
    );
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const steps: Record<string, Partial<Framing>> = {
      ArrowLeft: { x: framing.x - KEYBOARD_STEP },
      ArrowRight: { x: framing.x + KEYBOARD_STEP },
      ArrowUp: { y: framing.y - KEYBOARD_STEP },
      ArrowDown: { y: framing.y + KEYBOARD_STEP },
      '+': { zoom: framing.zoom + 0.1 },
      '=': { zoom: framing.zoom + 0.1 },
      '-': { zoom: framing.zoom - 0.1 },
    };
    const step = steps[event.key];
    if (!step) return;
    event.preventDefault();
    move(step);
  };

  const apply = (): void => {
    const image = imageRef.current;
    if (!image || !size) return;
    setCropping(true);
    setError(null);
    crop(image, framing)
      .then(onDone)
      .catch(() => {
        setError('crop.failed');
        setCropping(false);
      });
  };

  const scale = size ? (FRAME / Math.min(size.width, size.height)) * framing.zoom : 1;
  const radius = shape === 'circle' ? '50%' : '28%';

  return (
    <div className="flex flex-col items-center gap-5">
      <div
        role="application"
        tabIndex={0}
        aria-label={t('crop.framing')}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={() => {
          drag.current = null;
        }}
        onPointerCancel={() => {
          drag.current = null;
        }}
        onWheel={(event) => {
          move({ zoom: framing.zoom - event.deltaY * 0.0015 });
        }}
        onKeyDown={onKeyDown}
        className={cn(
          'relative shrink-0 touch-none select-none overflow-hidden rounded-card bg-surface-ground outline-none',
          'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover',
          size ? 'cursor-grab active:cursor-grabbing' : 'cursor-default',
        )}
        style={{ width: STAGE, height: STAGE, maxWidth: '100%' }}
      >
        {url ? (
          <img
            ref={imageRef}
            src={url}
            alt=""
            draggable={false}
            onLoad={(event) => {
              setSize({
                width: event.currentTarget.naturalWidth,
                height: event.currentTarget.naturalHeight,
              });
            }}
            onError={() => {
              setError('crop.cannotOpen');
            }}
            className={cn(
              'pointer-events-none absolute left-1/2 top-1/2 max-w-none origin-center',
              size ? 'animate-[fade-in_200ms_var(--ease-out)]' : 'opacity-0',
            )}
            style={
              size
                ? {
                    width: size.width * scale,
                    height: size.height * scale,
                    transform: `translate(calc(-50% + ${String(framing.x)}px), calc(-50% + ${String(framing.y)}px))`,
                  }
                : undefined
            }
          />
        ) : null}
        {/* The frame: what's outside is dimmed with a huge shadow, and a ring marks the edge. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 shadow-[0_0_0_200px_rgb(0_0_0/0.6)] ring-2 ring-white/60"
          style={{ width: FRAME, height: FRAME, borderRadius: radius }}
        />
      </div>

      <div className="flex w-full max-w-[288px] items-center gap-3 text-muted">
        <button
          type="button"
          aria-label={t('crop.zoomOut')}
          disabled={!size || framing.zoom <= 1}
          onClick={() => {
            move({ zoom: framing.zoom - 0.25 });
          }}
          className="rounded-full p-1 outline-none transition-[color,transform] duration-150 ease-out hover:text-primary active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-accent-hover disabled:opacity-50"
        >
          <ZoomOut aria-hidden="true" className="size-4" />
        </button>
        <input
          type="range"
          aria-label={t('crop.zoomIn')}
          min={1}
          max={MAX_ZOOM}
          step={0.01}
          value={framing.zoom}
          disabled={!size}
          onChange={(event) => {
            move({ zoom: Number(event.target.value) });
          }}
          className="h-1 min-w-0 flex-1 cursor-pointer accent-accent"
        />
        <button
          type="button"
          aria-label={t('crop.zoomInMore')}
          disabled={!size || framing.zoom >= MAX_ZOOM}
          onClick={() => {
            move({ zoom: framing.zoom + 0.25 });
          }}
          className="rounded-full p-1 outline-none transition-[color,transform] duration-150 ease-out hover:text-primary active:scale-[0.94] focus-visible:outline-2 focus-visible:outline-accent-hover disabled:opacity-50"
        >
          <ZoomIn aria-hidden="true" className="size-4" />
        </button>
      </div>

      {error ? (
        <p role="alert" className="self-start text-sm text-danger-text">
          {t(error)}
        </p>
      ) : null}

      <div className="flex w-full justify-end gap-2">
        <Button variant="ghost" onClick={onCancel}>
          {t('common:actions.cancel')}
        </Button>
        <Button disabled={!size || cropping} onClick={apply}>
          {cropping ? t('crop.cropping') : t('crop.apply')}
        </Button>
      </div>
    </div>
  );
}
