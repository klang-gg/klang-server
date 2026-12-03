/**
 * A drawn theme, to pick it by looking (docs/08, themes): the thumbnail of the cards in
 * Settings › Appearance and the big preview of the editor, of the gallery and of a shared
 * theme.
 *
 * The colours go in `style` and not through the tokens: **several themes have to be seen at
 * once**, whatever happens with the one that's applied. It's the exception docs/08 makes for
 * the theme thumbnails. Everything comes from validated data (`ThemeData`).
 */
import {
  KLANG_COLORS,
  deriveAccent,
  mixColors,
  themeVariables,
  type ThemeBase,
  type ThemeColors,
  type ThemeData,
} from '@klang/shared';
import { cn } from '@klang/ui';
import type { CSSProperties } from 'react';

/** The colours a theme is painted with, with your accent on top if there is one. */
export function themeColors(
  data: ThemeData | null,
  base: ThemeBase,
  accent: string | null = null,
): ThemeColors {
  const colors = { ...(data?.colors ?? KLANG_COLORS[base]) };
  if (accent === null) return colors;
  return { ...colors, ...deriveAccent(accent, data?.base ?? base, colors) };
}

/** The frame's background: the colour, the gradient or the image under its veil. */
function frameBackground(data: ThemeData | null, colors: ThemeColors): CSSProperties {
  const image = data
    ? themeVariables({ data, accent: null, textScale: 100, radiusScale: 100 }, data.base)[
        '--frame-image'
      ]
    : undefined;
  return {
    backgroundColor: colors.surfaceGround,
    ...(image === undefined
      ? {}
      : { backgroundImage: image, backgroundSize: 'cover', backgroundPosition: 'center' }),
  };
}

/** A drawn line of text: a bar with the text's colour, dissolved into its background. */
function Line({
  color,
  background,
  width,
  strength = 0.32,
  className,
}: {
  readonly color: string;
  readonly background: string;
  readonly width: string;
  readonly strength?: number;
  readonly className?: string;
}) {
  return (
    <span
      className={cn('block h-1.5 shrink-0 rounded-full', className)}
      style={{ width, backgroundColor: mixColors(background, color, strength) }}
    />
  );
}

/**
 * The thumbnail of a card: the frame with its list and the panel with two messages and the
 * composer, like the usual one, plus the accent (a button) and the online dot, which is what
 * changes from one theme to another.
 */
export function ThemeThumbnail({
  data,
  base = 'dark',
  accent = null,
}: {
  readonly data: ThemeData | null;
  /** Without a theme (Klang's own), which of the two. */
  readonly base?: ThemeBase;
  readonly accent?: string | null;
}) {
  const c = themeColors(data, base, accent);
  return (
    <div className="flex h-full gap-1.5 p-2" style={frameBackground(data, c)}>
      <div className="flex w-1/4 flex-col gap-1 pt-1">
        <Line color={c.textPrimary} background={c.surfaceGround} width="75%" />
        <span
          className="flex h-2.5 items-center gap-0.5 rounded-[3px] px-0.5"
          style={{ backgroundColor: c.surfaceSelected }}
        >
          <span className="size-1 shrink-0 rounded-full" style={{ backgroundColor: c.online }} />
          <Line color={c.textPrimary} background={c.surfaceSelected} width="60%" strength={0.5} />
        </span>
        <Line color={c.textPrimary} background={c.surfaceGround} width="66%" />
      </div>
      <div
        className="flex flex-1 flex-col justify-end gap-1 rounded-[5px] p-1.5"
        style={{ backgroundColor: c.surfaceBase, boxShadow: `0 0 0 1px ${c.borderStrong}40` }}
      >
        <Line color={c.textPrimary} background={c.surfaceBase} width="66%" />
        <Line color={c.accentText} background={c.surfaceBase} width="40%" strength={0.9} />
        <span className="mt-0.5 flex items-center gap-1">
          <span
            className="h-2.5 flex-1 rounded-[3px]"
            style={{ backgroundColor: c.surfaceRaised, boxShadow: `0 0 0 1px ${c.borderStrong}33` }}
          />
          <span className="h-2.5 w-3 rounded-[3px]" style={{ backgroundColor: c.accent }} />
        </span>
      </div>
    </div>
  );
}

/** A drawn message: avatar, name and one or two lines. */
function Message({
  c,
  avatar,
  name,
  lines,
  mention = false,
}: {
  readonly c: ThemeColors;
  readonly avatar: string;
  readonly name: string;
  readonly lines: readonly string[];
  readonly mention?: boolean;
}) {
  const background = mention ? c.accentSoft : c.surfaceBase;
  return (
    <div
      className="flex gap-2 rounded-[4px] px-2 py-1"
      style={
        mention
          ? { backgroundColor: c.accentSoft, boxShadow: `inset 2px 0 0 ${c.accent}` }
          : undefined
      }
    >
      <span className="size-5 shrink-0 rounded-full" style={{ backgroundColor: avatar }} />
      <span className="flex min-w-0 flex-1 flex-col gap-1 pt-0.5">
        <span className="flex items-center gap-1.5">
          <span
            className="block h-1.5 w-10 rounded-full"
            style={{ backgroundColor: mixColors(background, name, 0.85) }}
          />
          <Line color={c.textMuted} background={background} width="1.25rem" strength={0.6} />
        </span>
        {lines.map((width, i) => (
          <Line
            key={i}
            color={c.textPrimary}
            background={background}
            width={width}
            strength={0.55}
          />
        ))}
      </span>
    </div>
  );
}

/**
 * The big preview: the whole app in small, with the rail, the list with the selected item,
 * your card, the conversation (with a mention and a link) and the composer with its button.
 * In 16:10, with no real text: it reads the same in every language and doesn't compete with
 * the theme's name.
 */
export function ThemePreview({
  data,
  base = 'dark',
  accent = null,
  className,
}: {
  readonly data: ThemeData | null;
  readonly base?: ThemeBase;
  readonly accent?: string | null;
  readonly className?: string;
}) {
  const c = themeColors(data, base, accent);
  const blur = data?.background ? Math.round(data.background.blur * 0.4) : 0;
  const frame = frameBackground(data, c);

  return (
    <div
      aria-hidden="true"
      className={cn('relative isolate flex aspect-[16/10] overflow-hidden rounded-card', className)}
      style={{ backgroundColor: c.surfaceGround, boxShadow: `0 0 0 1px ${c.borderStrong}55` }}
    >
      {/* The background, in its own layer: that way it blurs without blurring what's on top. */}
      <span
        className="absolute -z-10"
        style={{ ...frame, inset: -blur * 2, filter: `blur(${String(blur)}px)` }}
      />

      {/* The rail. */}
      <div className="flex w-[11%] flex-col items-center gap-1.5 py-2">
        <span className="size-5 rounded-[6px]" style={{ backgroundColor: c.accent }} />
        <span className="h-px w-3" style={{ backgroundColor: c.borderStrong }} />
        {[c.surfaceRaised, c.surfaceHover, c.surfaceRaised].map((color, i) => (
          <span key={i} className="size-5 rounded-full" style={{ backgroundColor: color }} />
        ))}
      </div>

      {/* The list and your card. */}
      <div className="flex w-[27%] flex-col gap-1 py-2 pr-1.5">
        <Line color={c.textPrimary} background={c.surfaceGround} width="55%" className="mb-1" />
        {[0, 1, 2, 3].map((row) => {
          const selected = row === 1;
          const background = selected ? c.surfaceSelected : c.surfaceGround;
          return (
            <span
              key={row}
              className="flex h-4 items-center gap-1 rounded-[4px] px-1"
              style={selected ? { backgroundColor: c.surfaceSelected } : undefined}
            >
              <span
                className="size-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: row === 2 ? c.idle : row === 3 ? c.dnd : c.online }}
              />
              <Line
                color={c.textPrimary}
                background={background}
                width={['70%', '55%', '62%', '48%'][row] ?? '50%'}
                strength={selected ? 0.8 : 0.45}
              />
            </span>
          );
        })}
        <span
          className="mt-auto flex h-6 items-center gap-1 rounded-[6px] px-1"
          style={{ backgroundColor: c.surfaceRaised }}
        >
          <span className="size-3.5 rounded-full" style={{ backgroundColor: c.accentSoft }} />
          <Line color={c.textPrimary} background={c.surfaceRaised} width="45%" strength={0.6} />
        </span>
      </div>

      {/* The panel. */}
      <div
        className="my-1.5 mr-1.5 flex flex-1 flex-col overflow-hidden rounded-[7px]"
        style={{ backgroundColor: c.surfaceBase, boxShadow: `0 0 0 1px ${c.borderStrong}40` }}
      >
        <div
          className="flex h-6 items-center gap-1.5 px-2"
          style={{ boxShadow: `inset 0 -1px 0 ${c.borderStrong}33` }}
        >
          <span className="size-2.5 rounded-full" style={{ backgroundColor: c.surfaceHover }} />
          <Line color={c.textPrimary} background={c.surfaceBase} width="22%" strength={0.7} />
        </div>
        <div className="flex flex-1 flex-col justify-end gap-0.5 py-1">
          <Message c={c} avatar="#3b82f6" name="#3b82f6" lines={['72%']} />
          <Message c={c} avatar="#ec4899" name="#ec4899" lines={['58%', '40%']} mention />
          <div className="flex gap-2 px-2 py-1">
            <span className="size-5 shrink-0 rounded-full" style={{ backgroundColor: '#10b981' }} />
            <span className="flex min-w-0 flex-1 flex-col gap-1 pt-0.5">
              <span
                className="block h-1.5 w-10 rounded-full"
                style={{ backgroundColor: mixColors(c.surfaceBase, '#10b981', 0.85) }}
              />
              <span className="flex gap-1">
                <Line
                  color={c.textPrimary}
                  background={c.surfaceBase}
                  width="30%"
                  strength={0.55}
                />
                <Line color={c.accentText} background={c.surfaceBase} width="24%" strength={1} />
              </span>
            </span>
          </div>
        </div>
        <div className="px-2 pb-2">
          <span
            className="flex h-6 items-center gap-1.5 rounded-[6px] px-2"
            style={{ backgroundColor: c.surfaceRaised, boxShadow: `0 0 0 1px ${c.borderStrong}33` }}
          >
            <Line color={c.textMuted} background={c.surfaceRaised} width="40%" strength={0.5} />
            <span
              className="ml-auto flex h-3.5 w-7 items-center justify-center rounded-[4px]"
              style={{ backgroundColor: c.accent }}
            >
              <span className="h-1 w-3 rounded-full" style={{ backgroundColor: c.onAccent }} />
            </span>
          </span>
        </div>
      </div>
    </div>
  );
}
