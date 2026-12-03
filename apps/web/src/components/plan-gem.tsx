/**
 * The plan's gem: our own drawing, six facets going from pink through violet to blue, lit
 * from above. It marks the way to the subscription (the "Upgrade to Plus" / "Your Pro" row of
 * the conversation list and Settings › Subscription) and nothing else.
 *
 * It always moves (docs/08, the plan gem, an exception decided on
 * 28 November 2026): every ~4 s a light sweeps across it and a small sparkle blinks at its
 * corner. Both are HTML layers animated in CSS with `transform` and `opacity` only, so the
 * compositor runs them: no React render, no JS timer and no repaint of the row or the list.
 * With reduced motion it's the still drawing (index.css).
 *
 * It takes the props of an icon, so it goes in the same places as one: the class sizes the
 * drawing (`size-[18px]`, or the `[&_svg]:size-4` of a tab) and the wrapper follows it.
 */
import { cn } from '@klang/ui';

export function PlanGem({
  className,
}: {
  readonly className?: string | undefined;
  /** Always hidden from screen readers: the row or the tab already says what it is. */
  readonly 'aria-hidden'?: boolean | 'true' | 'false';
  /** Ignored: it's filled, not stroked. It's here to fit where a Lucide icon fits. */
  readonly strokeWidth?: number | string;
}) {
  return (
    <span aria-hidden="true" data-plan-gem="" className="plan-gem">
      <svg viewBox="0 0 24 24" className={cn('own-icon block shrink-0', className)}>
        {/* The whole stone first, with a rim: the facets go on top, so no seam lets the
            background through, and the rim rounds the corners like the strokes of the icons
            around it. */}
        <path
          d="M6 3.5h12l4 6-10 11.5L2 9.5z"
          fill="var(--gem-rim)"
          stroke="var(--gem-rim)"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
        {/* The crown: two sides and the table, the lightest part. */}
        <path d="M6 3.5h4.5L8 9.5H2z" fill="var(--gem-crown-left)" />
        <path d="M10.5 3.5h3L16 9.5H8z" fill="var(--gem-table)" />
        <path d="M13.5 3.5H18l4 6h-6z" fill="var(--gem-crown-right)" />
        {/* The pavilion, deeper: pink, violet and blue. */}
        <path d="M2 9.5h6L12 21z" fill="var(--gem-pavilion-left)" />
        <path d="M8 9.5h8L12 21z" fill="var(--gem-pavilion-center)" />
        <path d="M16 9.5h6L12 21z" fill="var(--gem-pavilion-right)" />
      </svg>
      {/* The light: a band that crosses the stone, clipped to its outline. */}
      <span className="plan-gem-lens">
        <span className="plan-gem-sheen" />
      </span>
      <span className="plan-gem-sparkle" />
    </span>
  );
}

/**
 * The light of the whole button that holds the gem (docs/08, the plan gem): the row of the
 * conversation list and the Subscription tab of Settings. Its host carries `plan-shine`
 * (`relative isolate`, so these layers go under its content and above its background, the
 * hover or the selection) and this goes as its first child.
 *
 * Three layers, behind the label: a tint of the gem's colors (still), a light band that
 * crosses the button every 4 s, and a 1 px border with the gem's colors where a brighter arc
 * slowly goes round. The band and the arc only animate `transform`: the compositor runs them
 * (index.css). With reduced motion, the tint and the border stay, still.
 */
export function PlanShine() {
  return (
    <span aria-hidden="true" data-plan-shine="" className="plan-shine-fx">
      <span className="plan-shine-sheen" />
      <span className="plan-shine-ring">
        <span className="plan-shine-arc" />
      </span>
    </span>
  );
}
