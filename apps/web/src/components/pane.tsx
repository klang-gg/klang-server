import type { Icon } from '@klang/ui/icons';
import type { ReactNode } from 'react';

/**
 * Content column.
 *
 * Every screen that isn't the conversation shares this shape: a fixed 56 px header and
 * a body with its own scroll. Having it in one place keeps each screen from inventing
 * its own height and padding, which is where the feeling of an app stitched together
 * from scraps comes from.
 *
 * `toolbar` sits next to the title, separated by a vertical hairline: those are that
 * screen's tabs or filters. `actions` goes to the other end.
 */
export function Pane({
  title,
  icon: Icon,
  toolbar,
  actions,
  children,
}: {
  readonly title: string;
  readonly icon?: Icon;
  readonly toolbar?: ReactNode;
  readonly actions?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-1 flex-col">
      {/* The same height and the same hairline as the conversation header: if it
          moves when navigating, the app looks stitched together from scraps. */}
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-line px-5">
        {Icon ? <Icon aria-hidden="true" className="size-5 text-muted" /> : null}
        {/* The title never gives way: it's one short word ("Friends"), and cut to "Frie…" it
            read as broken. What gives way is the toolbar, which knows how (messages.tsx). */}
        <h1 className="shrink-0 whitespace-nowrap text-lg font-semibold tracking-tight">{title}</h1>
        {toolbar ? (
          <>
            <span aria-hidden="true" className="mx-1 h-5 w-px shrink-0 bg-line" />
            <div className="flex min-w-0 flex-1 items-center">{toolbar}</div>
          </>
        ) : null}
        {actions ? <div className="ml-auto flex items-center gap-1">{actions}</div> : null}
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {/* Max width but stuck to the left: if the window grows, the margin grows, not
            the line (docs/08). Centering the block would mean centering content. */}
        <div className="w-full max-w-3xl px-5 py-6 sm:px-8">{children}</div>
      </div>
    </section>
  );
}

/**
 * Empty state. The only centered thing in the whole app (docs/08), and it always invites
 * you to act instead of explaining that there's nothing.
 */
export function EmptyState({
  title,
  icon: Icon,
  children,
}: {
  readonly title: string;
  readonly icon?: Icon;
  readonly children?: ReactNode;
}) {
  return (
    <div className="flex animate-[rise-in_360ms_var(--ease-out)_both] flex-col items-center justify-center gap-3 px-6 py-16 text-center">
      {Icon ? (
        <span className="mb-1 flex size-12 items-center justify-center rounded-card bg-surface-raised text-secondary shadow-raised">
          <Icon aria-hidden="true" className="size-[22px]" />
        </span>
      ) : null}
      {/* A real heading and not a big paragraph: it's the screen's main message, and
          whoever navigates by headings has to find it. */}
      <h2 className="text-lg font-semibold">{title}</h2>
      {children}
    </div>
  );
}
