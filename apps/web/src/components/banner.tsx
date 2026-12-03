import { AnimatedImage, cn, type AnimateMode } from '@klang/ui';
import { useState } from 'react';

/**
 * The image of a banner (a profile's or a server's), inside a box that already has its size:
 * the aspect ratio is set by the container, so nothing jumps on load. While it arrives you
 * see whatever is behind (the colour strip, the surface) and the image fades in.
 *
 * It crops to the centre (`object-cover`): a banner is shown in places of different widths
 * and the middle is what its owner wants seen.
 *
 * It's decorative —the name goes next to it, as text—, hence the empty `alt`.
 *
 * An animated banner moves **always** where it's what you're looking at (the profile, the
 * server you're in, an invite's page) and only **on hover** where it sits in a card in a list
 * (Discovery, an invite in a message): docs/08, animated media.
 */
export function BannerImage({
  src,
  className,
  animate = 'always',
}: {
  readonly src: string;
  readonly className?: string | undefined;
  readonly animate?: AnimateMode;
}) {
  // With `key`, changing the image fades it in again instead of jumping from one to the other.
  return <FadingImage key={src} src={src} className={className} animate={animate} />;
}

/**
 * A server's banner with its veil: at the top, where the name and the dropdown go, the image
 * is darkened just enough for white text to be readable over any photo. It's not a decorative
 * gradient (docs/08): without it, a light banner swallows the name.
 */
export function ServerBanner({ src }: { readonly src: string }) {
  return (
    <>
      <BannerImage src={src} />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-20 bg-linear-to-b from-black/60 via-black/25 to-transparent"
      />
    </>
  );
}

function FadingImage({
  src,
  className,
  animate,
}: {
  readonly src: string;
  readonly className?: string | undefined;
  readonly animate: AnimateMode;
}) {
  const [loaded, setLoaded] = useState(false);
  return (
    <AnimatedImage
      src={src}
      animate={animate}
      // Width: still, in a card of 272 px or more, at 2x.
      frameSize={1024}
      draggable={false}
      onLoaded={() => {
        setLoaded(true);
      }}
      className={cn(
        // One extra pixel on each side (the box crops it): with widths like 384 px, 5:2 gives
        // heights with decimals and, without this, a line of what's behind peeked through.
        'absolute -left-px -top-px h-[calc(100%+2px)] w-[calc(100%+2px)] max-w-none select-none object-cover transition-opacity duration-200 ease-out',
        loaded ? 'opacity-100' : 'opacity-0',
        className,
      )}
    />
  );
}
