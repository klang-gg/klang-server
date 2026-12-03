/**
 * The pass's two faces, drawn here (the image isn't copied: it's in perspective).
 * A canvas ~2048 px tall per face, with the plate's proportions; measurements are given as
 * fractions of the plate's width (`W`) and height (`H`), taken from the reference image
 * (assets/overture-pass.png).
 *
 * Before drawing, the fonts are awaited (Geist and Geist Mono, the landing's): otherwise
 * the text comes out in the default one and doesn't change afterwards.
 */
import { formatOvertureNumber } from '@klang/shared/overture-rules';

import type { PassNumber } from './number.js';

const SANS = '"Geist Variable", ui-sans-serif, system-ui, sans-serif';
const MONO = '"Geist Mono Variable", ui-monospace, monospace';

/** The "K" from assets/logo-k.svg: the stem, the arm and its mirror (`matrix(1 0 0 -1 0 1253)`). */
const ARM =
  'M713.3 408.3 A66 66 0 0 1 806.7 501.7 L713 595.4 Q693.4 615 668 615 L625 615 Q580 615 580 575 L580 560 Q580 541.6 598 523.6 Z';
const K = { x: 427, y: 389, width: 399, height: 475 } as const;

const COLORS = {
  /** The text and the K: light lavender, as in the image. */
  text: '#ffffff',
  k: '#ebe9ff',
  /** The decorative parts: translucent white over the blue. */
  bar: 'rgb(255 255 255 / 0.4)',
  line: 'rgb(255 255 255 / 0.3)',
  arcs: 'rgb(255 255 255 / 0.26)',
  mono: 'rgb(255 255 255 / 0.88)',
} as const;

let fonts: Promise<unknown> | null = null;

/** Both fonts, with the glyphs needed. Once per page. */
export function waitForFonts(): Promise<unknown> {
  fonts ??= Promise.all([
    document.fonts.load(`700 64px ${SANS}`, 'Overture Pass'),
    document.fonts.load(`400 64px ${MONO}`, 'Klang Community Access klang.gg #0123456789'),
    document.fonts.load(`500 64px ${MONO}`, '#0123456789'),
  ])
    .then(() => document.fonts.ready)
    .catch(() => undefined);
  return fonts;
}

function drawK(ctx: CanvasRenderingContext2D, x: number, y: number, height: number): void {
  const scale = height / K.height;
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  ctx.translate(-K.x, -K.y);
  ctx.beginPath();
  ctx.roundRect(427, 400, 130, 435, 65);
  ctx.fill();
  const arm = new Path2D(ARM);
  ctx.fill(arm);
  ctx.transform(1, 0, 0, -1, 0, 1253);
  ctx.fill(arm);
  ctx.restore();
}

function createCanvas(
  height: number,
  aspectRatio: number,
): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement('canvas');
  canvas.height = height;
  canvas.width = Math.round(height * aspectRatio);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('no 2d');
  return [canvas, ctx];
}

/**
 * Each face and its "glow": the same on black, at half size, which the scene uses as its
 * own light (`emissiveMap`) so the text and the K read white without lightening the blue.
 */
export interface Faces {
  front: HTMLCanvasElement;
  back: HTMLCanvasElement;
  frontGlow: HTMLCanvasElement;
  backGlow: HTMLCanvasElement;
}

/** The glow's background: whatever isn't text doesn't emit. */
export const NO_GLOW = '#000000';

export function createFaces(height: number, aspectRatio: number): Faces {
  const glow = Math.round(height / 2);
  return {
    front: createCanvas(height, aspectRatio)[0],
    back: createCanvas(height, aspectRatio)[0],
    frontGlow: createCanvas(glow, aspectRatio)[0],
    backGlow: createCanvas(glow, aspectRatio)[0],
  };
}

/** The front: the K, the bar, "Overture Pass", the line, "Klang / Community Access", the number and the arcs. */
export function drawFront(canvas: HTMLCanvasElement, color: string, number: PassNumber): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, W, H);
  const left = 0.1 * W;

  ctx.fillStyle = COLORS.k;
  drawK(ctx, left, 0.16 * H, 0.185 * H);

  // The bar at the top right, level with the top of the K.
  ctx.fillStyle = COLORS.bar;
  const bar = { width: 0.2 * W, height: 0.026 * H };
  ctx.beginPath();
  ctx.roundRect(0.9 * W - bar.width, 0.175 * H, bar.width, bar.height, bar.height / 2);
  ctx.fill();

  // "Overture Pass", on two lines.
  const title = 0.104 * H;
  ctx.fillStyle = COLORS.text;
  ctx.font = `700 ${String(title)}px ${SANS}`;
  ctx.letterSpacing = `${String(-0.02 * title)}px`;
  ctx.textBaseline = 'alphabetic';
  ctx.textAlign = 'left';
  ctx.fillText('Overture', left - 0.005 * W, 0.505 * H);
  ctx.fillText('Pass', left - 0.005 * W, 0.505 * H + title * 1.02);

  // The line.
  ctx.strokeStyle = COLORS.line;
  ctx.lineCap = 'round';
  ctx.lineWidth = 0.0065 * H;
  ctx.beginPath();
  ctx.moveTo(left, 0.712 * H);
  ctx.lineTo(0.64 * W, 0.712 * H);
  ctx.stroke();

  // "Klang" / "Community Access".
  const mono = 0.03 * H;
  ctx.fillStyle = COLORS.mono;
  ctx.font = `400 ${String(mono)}px ${MONO}`;
  ctx.letterSpacing = '0px';
  ctx.fillText('Klang', left, 0.775 * H);
  ctx.fillText('Community Access', left, 0.775 * H + mono * 1.42);

  // The number, at the end of the line: yours, or the next free one dimmed.
  if (number) {
    ctx.font = `500 ${String(0.04 * H)}px ${MONO}`;
    ctx.textAlign = 'right';
    ctx.fillStyle = number.kind === 'own' ? COLORS.text : 'rgb(242 241 255 / 0.42)';
    ctx.fillText(formatOvertureNumber(number.number), 0.64 * W, 0.778 * H);
    ctx.textAlign = 'left';
  }

  // The three "signal" arcs, at the bottom right.
  ctx.strokeStyle = COLORS.arcs;
  ctx.lineWidth = 0.046 * W;
  const centre = { x: 0.9 * W, y: 0.955 * H };
  for (const radius of [0.12, 0.215, 0.31]) {
    ctx.beginPath();
    ctx.arc(centre.x, centre.y, radius * W, Math.PI, Math.PI * 1.5);
    ctx.stroke();
  }
}

/** The back: the same blue, the K in the centre and "klang.gg" below. */
export function drawBack(canvas: HTMLCanvasElement, color: string): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, W, H);

  const height = 0.2 * H;
  const width = (height * K.width) / K.height;
  ctx.fillStyle = COLORS.k;
  drawK(ctx, (W - width) / 2, 0.36 * H, height);

  ctx.fillStyle = 'rgb(242 241 255 / 0.7)';
  ctx.font = `400 ${String(0.032 * H)}px ${MONO}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillText('klang.gg', W / 2, 0.36 * H + height + 0.085 * H);
  ctx.textAlign = 'left';
}
