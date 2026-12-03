import type { DecisionNoticeContent, NoticeSectionKey } from '@klang/shared';
import { CircleCheck, MessageSquareText, Scale, UserCheck } from 'lucide-react';
import type { ReactNode } from 'react';

import { cn } from '../cn.js';

/**
 * A staff decision's notice (docs/18, what the person sees), the same in the app and in the
 * panel's preview: what the person reads is what the staff saw before deciding.
 *
 * The API composes it in the person's language and it's painted as it is: escaped text (React
 * does it) and, as links, only the ones the template carries (`/legal/terms#…`). The nine
 * parts keep their order; the ones the treatment leaves out simply aren't there (a restricted
 * notice has neither facts nor a note).
 *
 * - The lead is what changes for you (`effects`), right under the title.
 * - Why, what and how it was decided go together in one card with a hairline between them:
 *   it's the reasoning, and it reads as one piece.
 * - The team's note, apart and quoted: it's the only part a person wrote.
 * - How to appeal, with whatever the screen puts under it (the form); then the other ways and
 *   the reference, small and dimmed: they're for whoever has to help.
 */
export function DecisionNoticeView({
  notice,
  statementLabel,
  appealSlot,
  titleId,
  showTitle = true,
  withAppeal = true,
  size = 'md',
  className,
}: {
  readonly notice: DecisionNoticeContent;
  /** "Note from the team", in the app's language. */
  readonly statementLabel: string;
  /** Under the appeal text: the form or "Already appealed". */
  readonly appealSlot?: ReactNode;
  /** For `aria-labelledby` of the dialog or screen that contains it. */
  readonly titleId?: string | undefined;
  /** Without the title, when the dialog already says it. */
  readonly showTitle?: boolean;
  /** Without how to appeal: a lifted decision has nothing left to appeal. */
  readonly withAppeal?: boolean;
  /** `sm` in the panel's preview column. */
  readonly size?: 'sm' | 'md';
  readonly className?: string;
}) {
  const section = (key: NoticeSectionKey) => notice.sections.find((s) => s.key === key);
  const lifted = section('lifted');
  const effects = section('effects');
  const reasoning = (['rule', 'facts', 'process'] as const)
    .map((key) => ({ key, part: section(key) }))
    .filter((r) => r.part !== undefined);
  const statement = section('statement');
  const appeal = section('appeal');
  const redress = section('redress');
  const reference = section('reference');
  const ICONS = { rule: Scale, facts: MessageSquareText, process: UserCheck } as const;

  return (
    <article
      lang={notice.locale}
      data-decision-notice
      className={cn('flex flex-col', size === 'sm' ? 'gap-4' : 'gap-5', className)}
    >
      {lifted ? (
        <p
          data-notice-lifted
          className="flex items-start gap-2 rounded-ui bg-surface-raised px-3 py-2.5 text-sm text-primary ring-1 ring-inset ring-line"
        >
          <CircleCheck aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-success" />
          <span className="text-pretty">{lifted.text}</span>
        </p>
      ) : null}

      {showTitle || effects ? (
        <header className="flex flex-col gap-1.5">
          {showTitle ? (
            <h2
              id={titleId}
              className={cn(
                'font-semibold text-balance text-primary',
                size === 'sm' ? 'text-lg' : 'text-2xl tracking-[-0.015em]',
              )}
            >
              {notice.title}
            </h2>
          ) : null}
          {effects ? (
            <p
              className={cn(
                'whitespace-pre-line text-pretty text-primary',
                size === 'sm' ? 'text-sm' : 'text-base',
              )}
            >
              {effects.text}
            </p>
          ) : null}
        </header>
      ) : null}

      {reasoning.length > 0 ? (
        <ul className="flex flex-col divide-y divide-line rounded-card bg-surface-raised shadow-raised">
          {reasoning.map(({ key, part }) => {
            const Icon = ICONS[key];
            return (
              <li
                key={key}
                data-notice-section={key}
                className={cn('flex gap-3', size === 'sm' ? 'px-3 py-2.5' : 'px-4 py-3')}
              >
                <Icon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-muted" />
                <p
                  className={cn(
                    'min-w-0 text-pretty text-secondary',
                    size === 'sm' ? 'text-sm' : 'text-base',
                  )}
                >
                  {part?.text}
                  {part?.url ? (
                    // On its own line: a long address cut in the middle of a word read badly.
                    <a
                      href={part.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="mt-0.5 block w-fit font-medium text-accent-text underline-offset-2 outline-none [overflow-wrap:anywhere] hover:underline focus-visible:outline-2 focus-visible:outline-accent-hover"
                    >
                      {part.url.replace(/^https?:\/\//, '')}
                    </a>
                  ) : null}
                </p>
              </li>
            );
          })}
        </ul>
      ) : null}

      {statement ? (
        <figure data-notice-section="statement" className="flex flex-col gap-1.5">
          <figcaption className="text-xs font-medium text-muted">{statementLabel}</figcaption>
          <blockquote
            className={cn(
              'whitespace-pre-wrap break-words border-l-2 border-line-strong pl-3 text-primary',
              size === 'sm' ? 'text-sm' : 'text-base',
            )}
          >
            {statement.text}
          </blockquote>
        </figure>
      ) : null}

      {appeal && withAppeal ? (
        <section data-notice-section="appeal" className="flex flex-col gap-3">
          <p className={cn('text-pretty text-secondary', size === 'sm' ? 'text-sm' : 'text-base')}>
            {appeal.text}
          </p>
          {appealSlot}
        </section>
      ) : null}

      {redress || reference ? (
        <footer className="flex flex-col gap-1.5 border-t border-line pt-3 text-xs text-muted">
          {redress ? <p className="text-pretty">{redress.text}</p> : null}
          {reference ? (
            <p data-tabular data-notice-section="reference">
              {reference.text}
            </p>
          ) : null}
        </footer>
      ) : null}
    </article>
  );
}
