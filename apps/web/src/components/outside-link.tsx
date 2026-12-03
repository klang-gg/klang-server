/**
 * An outside link (the docs, the terms), in a new tab, underlined like the webhooks' ones.
 *
 * In its own module so Settings can use it without pulling the whole developer portal into the
 * first bundle: the portal and the install page are loaded on entering (router.tsx).
 */
import type { ReactNode } from 'react';

export function OutsideLink({
  href,
  children,
}: {
  readonly href: string;
  readonly children: ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="font-medium text-primary underline decoration-line-strong underline-offset-2 outline-none transition-[text-decoration-color] duration-150 ease-out hover:decoration-current focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-hover"
    >
      {children}
    </a>
  );
}
