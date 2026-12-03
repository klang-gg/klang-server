/**
 * The two-colour profile theme (Klang 0.0.28, P4; docs/08, "The profile theme"): the person's two
 * colours, top to bottom, behind their card and their profile. They're theirs, like their accent
 * colour, so anything can come: what goes on top has to be read whatever they are.
 *
 * Under the strip (or the banner), the body goes on a veil, black with light text or white with
 * dark text: the one that needs the thinnest veil (more of their colours shows), and the veil just
 * thick enough for the dimmest text to reach 4.5:1 over **every** point of the gradient (sampled,
 * since a mix of two colours can be darker or lighter than both). The boxes inside (about me,
 * dates) add a bit more of the same veil.
 *
 * The text colours are here and not in tokens.css because they're computed against colours the
 * person chooses, like `personColor`: they don't change with the app's theme.
 */
import type { ProfileColors } from '@klang/shared';
import { contrastRatio } from '@klang/ui';
import type { CSSProperties } from 'react';

/** `light`: light text over a dark veil; `dark`: dark text over a light one. */
export type ProfileTone = 'light' | 'dark';

interface Tone {
  readonly primary: string;
  readonly secondary: string;
  /** The dimmest: the one the veil is measured against. */
  readonly muted: string;
  /** The veil's colour, as RGB. */
  readonly veil: readonly [number, number, number];
}

const TONES: Record<ProfileTone, Tone> = {
  light: { primary: '#ffffff', secondary: '#e4e4ea', muted: '#cdcdd6', veil: [0, 0, 0] },
  dark: { primary: '#0b0b0e', secondary: '#2a2a31', muted: '#3e3e47', veil: [255, 255, 255] },
};

/** The floor of docs/08 for normal text. */
const TARGET_CONTRAST = 4.5;
/** Always some veil, so the body reads as a layer; never so much the colours disappear. */
const MIN_VEIL = 0.2;
const MAX_VEIL = 0.9;
const VEIL_STEP = 0.05;
/** How much more veil the boxes inside take. */
const BOX_VEIL = 0.16;
/** Where the veil starts: the strip's height (`h-24`); a banner, taller, covers the rest. */
const STRIP_HEIGHT = '6rem';

export function hexOf(color: number): string {
  return `#${(color & 0xffffff).toString(16).padStart(6, '0')}`;
}

function channels(color: number): [number, number, number] {
  return [(color >> 16) & 0xff, (color >> 8) & 0xff, color & 0xff];
}

function fromChannels([r, g, b]: readonly [number, number, number]): number {
  return (Math.round(r) << 16) | (Math.round(g) << 8) | Math.round(b);
}

/** `a` with `b` on top at `alpha`, the way the browser composites them (in sRGB). */
function over(a: number, b: readonly [number, number, number], alpha: number): number {
  const [r, g, bl] = channels(a);
  return fromChannels([r + (b[0] - r) * alpha, g + (b[1] - g) * alpha, bl + (b[2] - bl) * alpha]);
}

/** Points along the gradient, both ends included. */
function samplesOf([top, bottom]: ProfileColors): number[] {
  return [0, 0.25, 0.5, 0.75, 1].map((t) => over(top, channels(bottom), t));
}

/** The thinnest veil of `tone` that makes its dimmest text readable everywhere, or null. */
export function veilFor(tone: ProfileTone, colors: ProfileColors): number | null {
  const { muted, veil } = TONES[tone];
  const samples = samplesOf(colors);
  for (let alpha = MIN_VEIL; alpha <= MAX_VEIL + 1e-9; alpha += VEIL_STEP) {
    const rounded = Math.round(alpha * 100) / 100;
    if (
      samples.every(
        (sample) => contrastRatio(muted, hexOf(over(sample, veil, rounded))) >= TARGET_CONTRAST,
      )
    ) {
      return rounded;
    }
  }
  return null;
}

export interface ProfileTheme {
  readonly tone: ProfileTone;
  /** How thick the veil is, 0-1. */
  readonly veil: number;
  readonly colors: readonly [string, string];
  /**
   * What goes in the hole of the avatar's ring (docs/08): the veil over the strip's height. Below
   * it the gradient already wears the veil, so the ring is the body's colour all the way round.
   */
  readonly ringVeil: CSSProperties;
  /** For the element that wears it: the background and the colours of what goes inside. */
  readonly style: CSSProperties;
  /** Only the colours of what goes inside, for a part that paints its own background. */
  readonly colorsStyle: CSSProperties;
  /**
   * Only the background, scrolling with what's inside (`local`): on a scrolling column the veil
   * has to move with the text, or the text would scroll up over the unveiled strip.
   */
  readonly backgroundStyle: CSSProperties;
  /** The bottom colour under the veil, opaque: under what follows the gradient (a footer). */
  readonly base: string;
}

function rgba([r, g, b]: readonly [number, number, number], alpha: number): string {
  return `rgb(${String(r)} ${String(g)} ${String(b)} / ${String(alpha)})`;
}

/** The theme for someone's two colours, or null without them. */
export function profileThemeOf(colors: ProfileColors | null | undefined): ProfileTheme | null {
  if (!colors) return null;
  const light = veilFor('light', colors);
  const dark = veilFor('dark', colors);
  // The one that lets more of their colours show; a tie, light text (the app is dark first).
  const tone: ProfileTone =
    light === null ? 'dark' : dark === null ? 'light' : dark < light ? 'dark' : 'light';
  // Black at 90% always works for white-ish text; it's only the fallback.
  const veil = (tone === 'light' ? light : dark) ?? MAX_VEIL;
  const { primary, secondary, muted, veil: veilColor } = TONES[tone];
  const [top, bottom] = colors;
  const veilCss = rgba(veilColor, veil);
  const backgroundStyle: CSSProperties = {
    backgroundImage: `linear-gradient(to bottom, transparent ${STRIP_HEIGHT}, ${veilCss} ${STRIP_HEIGHT}), linear-gradient(to bottom, ${hexOf(top)}, ${hexOf(bottom)})`,
    backgroundAttachment: 'local',
  };
  const colorsStyle: CSSProperties = {
    // Tailwind's colours are read through these (packages/ui theme.css), so overriding them
    // here repaints everything inside without touching a component.
    ['--color-primary' as string]: primary,
    ['--color-secondary' as string]: secondary,
    ['--color-muted' as string]: muted,
    ['--color-surface-raised' as string]: rgba(veilColor, BOX_VEIL),
    ['--color-surface-hover' as string]: rgba(veilColor, BOX_VEIL + 0.08),
    ['--color-line' as string]: rgba(tone === 'light' ? [255, 255, 255] : [0, 0, 0], 0.14),
    // What doesn't name a colour (a heading) inherits it.
    color: primary,
    colorScheme: tone === 'light' ? 'dark' : 'light',
  };
  return {
    tone,
    veil,
    colors: [hexOf(top), hexOf(bottom)],
    ringVeil: {
      backgroundImage: `linear-gradient(to bottom, ${veilCss} ${STRIP_HEIGHT}, transparent ${STRIP_HEIGHT})`,
    },
    style: { ...colorsStyle, ...backgroundStyle },
    colorsStyle,
    backgroundStyle,
    base: hexOf(over(bottom, veilColor, veil)),
  };
}
