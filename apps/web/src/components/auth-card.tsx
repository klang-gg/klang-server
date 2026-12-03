import { Logo, cn } from '@klang/ui';
import { Link } from '@tanstack/react-router';
import type { ReactElement, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { SafeTrans } from '../i18n/safe-trans.js';
import { useLegalLinks, useSelfHosted } from '../lib/instance.js';

/**
 * The brand: Klang's "K" on its dark tile, like the app icon, with a glow of its violet. It's
 * the first thing you see and the only thing that carries the brand big.
 */
export function BrandMark({ className }: { readonly className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex size-11 items-center justify-center rounded-[14px] bg-[#0D0F1A] shadow-[0_8px_24px_-8px_#5F5FFC] ring-1 ring-inset ring-white/10',
        className,
      )}
    >
      <Logo className="size-6" />
    </span>
  );
}

/**
 * The legal line under whatever creates an account (entering without signing up, or signing
 * up): minimum age and links to the texts (phase 9). They open separately so you don't lose
 * what you've typed.
 */
export function TermsNotice({ atEntry = false }: { readonly atEntry?: boolean }) {
  const { t } = useTranslation('auth');
  const selfHosted = useSelfHosted();
  const link = 'text-secondary underline underline-offset-4 hover:text-primary';
  // A self-hosted install: its operator's terms, if it gave them (docs/14), never Cloud's.
  if (selfHosted) return <InstanceLegalNotice className="text-sm text-muted text-pretty" />;
  return (
    <p className="text-sm text-muted text-pretty">
      <SafeTrans
        t={t}
        i18nKey={atEntry ? 'terms.onLogIn' : 'terms.onSignUp'}
        components={{
          terms: <Link to="/legal/terms" target="_blank" className={link} />,
          privacy: <Link to="/legal/privacy" target="_blank" className={link} />,
        }}
      />
    </p>
  );
}

/**
 * The legal line of a self-hosted install (docs/14): its operator's terms and privacy policy
 * (`TERMS_URL`, `PRIVACY_URL`), with the one it gave, or nothing if it gave none. Klang Cloud's
 * texts (and its minimum age) don't apply there.
 */
export function InstanceLegalNotice({ className }: { readonly className?: string }) {
  const { t } = useTranslation('auth');
  const { terms, privacy } = useLegalLinks();
  const link = 'text-secondary underline underline-offset-4 hover:text-primary';
  // Only the links it has: a sentence names exactly those.
  const components: Record<string, ReactElement> = {};
  for (const [name, target] of [
    ['terms', terms],
    ['privacy', privacy],
  ] as const) {
    if (target?.kind === 'external') {
      components[name] = <a href={target.href} target="_blank" rel="noreferrer" className={link} />;
    }
  }
  const key =
    terms && privacy
      ? 'terms.instanceBoth'
      : terms
        ? 'terms.instanceTerms'
        : privacy
          ? 'terms.instancePrivacy'
          : null;
  if (key === null) return null;
  return (
    <p className={className}>
      <SafeTrans t={t} i18nKey={key} components={components} />
    </p>
  );
}

/**
 * The template of the account screens: brand, title, a sentence, the form and the links at the
 * bottom. All the same so that going from one to another doesn't move anything.
 */
export function AuthCard({
  title,
  description,
  children,
  footer,
}: {
  readonly title: string;
  readonly description?: ReactNode;
  readonly children: ReactNode;
  readonly footer?: ReactNode;
}) {
  return (
    <section className="m-auto flex w-full max-w-sm animate-[rise-in_420ms_var(--ease-out)_both] flex-col gap-8 p-4">
      <header className="flex flex-col gap-5">
        <BrandMark />
        <div className="flex flex-col gap-2">
          <h1 className="text-3xl font-semibold">{title}</h1>
          {description ? <p className="text-lg text-secondary">{description}</p> : null}
        </div>
      </header>

      {children}

      {footer ? <footer className="flex flex-col gap-2 text-base">{footer}</footer> : null}
    </section>
  );
}
