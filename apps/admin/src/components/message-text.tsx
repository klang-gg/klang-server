/**
 * A message's text as the person read it in the app: its Markdown (docs/00, basic markdown)
 * split by the same tokenizer the web uses (`markdown` in @klang/shared) and painted
 * as React nodes. Never HTML, so there's nothing to sanitise. Moderators judge
 * what was seen, not the markup: `**Sábado**` reads in bold and `<t:…:R>` as its date.
 *
 * What differs from the app, on purpose: spoilers come open (marked as such), so the team
 * doesn't have to click each one; links stay text; server emojis read as `:name:`; and
 * mentions show the name when the screen knows it (`nameOf`), and the id when it doesn't.
 */
import {
  emojisAsText,
  markdown,
  tokenizeMentions,
  type InlineNode,
  type MarkdownBlock,
} from '@klang/shared';
import { cn } from '@klang/ui';
import { useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { formatTimestamp, formatTimestampFull } from '../lib/format.js';
import { shownId } from '../lib/ids.js';

type NameOf = (userId: string) => string | undefined;

const PILL = 'rounded-[5px] bg-surface-hover px-0.5 whitespace-nowrap';

function Text({ text, nameOf }: { readonly text: string; readonly nameOf: NameOf }) {
  const { t } = useTranslation('reports');
  return tokenizeMentions(emojisAsText(text)).map((token, index) => {
    switch (token.type) {
      case 'text':
        return token.text;
      case 'user': {
        const name = nameOf(token.id);
        // The compatible id, the one the app copies (0.0.32).
        const id = shownId(token.id);
        return (
          <span
            key={index}
            className={cn(PILL, 'text-accent-text')}
            title={t('messageText.user', { id })}
          >
            @{name ?? id}
          </span>
        );
      }
      case 'role':
        return (
          <span
            key={index}
            className={cn(PILL, 'text-accent-text')}
            title={t('messageText.role', { id: shownId(token.id) })}
          >
            {t('messageText.rolePill', { id: shownId(token.id) })}
          </span>
        );
      case 'everyone':
        return (
          <span key={index} className={cn(PILL, 'text-accent-text')}>
            @everyone
          </span>
        );
    }
  });
}

function Inline({
  nodes,
  nameOf,
}: {
  readonly nodes: readonly InlineNode[];
  readonly nameOf: NameOf;
}): ReactNode {
  const { t } = useTranslation('reports');
  return nodes.map((node, index) => {
    switch (node.type) {
      case 'text':
        return <Text key={index} text={node.text} nameOf={nameOf} />;
      case 'code':
        return (
          <code
            key={index}
            className="rounded-sm bg-surface-base px-1 py-px font-mono text-[0.875em] ring-1 ring-inset ring-line"
          >
            {node.text}
          </code>
        );
      case 'timestamp': {
        const ms = node.unix * 1000;
        return (
          <time
            key={index}
            dateTime={new Date(ms).toISOString()}
            title={formatTimestampFull(ms)}
            className={cn(PILL, 'tabular-nums')}
          >
            {formatTimestamp(ms, node.style, Date.now())}
          </time>
        );
      }
      case 'bold':
        return (
          <strong key={index} className="font-semibold">
            <Inline nodes={node.children} nameOf={nameOf} />
          </strong>
        );
      case 'italic':
        return (
          <em key={index}>
            <Inline nodes={node.children} nameOf={nameOf} />
          </em>
        );
      case 'underline':
        return (
          <u key={index} className="underline-offset-2">
            <Inline nodes={node.children} nameOf={nameOf} />
          </u>
        );
      case 'strikethrough':
        return (
          <s key={index}>
            <Inline nodes={node.children} nameOf={nameOf} />
          </s>
        );
      case 'spoiler':
        // Open, but it shows it was hidden: in the app, it took a click to read it.
        return (
          <span
            key={index}
            title={t('messageText.spoiler')}
            className="rounded-sm bg-surface-hover px-0.5 underline decoration-muted decoration-dashed underline-offset-4"
          >
            <Inline nodes={node.children} nameOf={nameOf} />
          </span>
        );
    }
  });
}

const HEADING_SIZE = { 1: 'text-xl', 2: 'text-lg', 3: 'text-base' } as const;

function Block({ block, nameOf }: { readonly block: MarkdownBlock; readonly nameOf: NameOf }) {
  switch (block.type) {
    case 'paragraph':
      return (
        <div>
          <Inline nodes={block.children} nameOf={nameOf} />
        </div>
      );
    case 'heading':
      return (
        <div className={cn('mt-1 font-semibold leading-snug', HEADING_SIZE[block.level])}>
          <Inline nodes={block.children} nameOf={nameOf} />
        </div>
      );
    case 'subtext':
      return (
        <div className="text-sm text-muted">
          <Inline nodes={block.children} nameOf={nameOf} />
        </div>
      );
    case 'quote':
      return (
        <blockquote className="my-1 border-l-[3px] border-line-strong pl-3 text-secondary">
          {block.blocks.map((inner, index) => (
            <Block key={index} block={inner} nameOf={nameOf} />
          ))}
        </blockquote>
      );
    case 'list': {
      const List = block.ordered ? 'ol' : 'ul';
      return (
        <List
          start={block.ordered ? block.start : undefined}
          className={cn(
            'my-1 flex flex-col gap-0.5 whitespace-normal pl-5',
            block.ordered ? 'list-decimal' : 'list-disc',
          )}
        >
          {block.items.map((item, index) => (
            <li key={index} className="whitespace-pre-wrap pl-0.5 marker:text-muted">
              <Inline nodes={item} nameOf={nameOf} />
            </li>
          ))}
        </List>
      );
    }
    case 'codeBlock':
      return (
        <pre className="my-1 max-w-full overflow-x-auto rounded-ui bg-surface-base p-3 font-mono text-sm leading-relaxed ring-1 ring-inset ring-line">
          <code>{block.text}</code>
        </pre>
      );
  }
}

const NOBODY: NameOf = () => undefined;

/** The text, split once per text and not on every render. */
export function MessageText({
  text,
  nameOf = NOBODY,
  className,
}: {
  readonly text: string;
  /** The name of a mentioned person, if this screen knows it. */
  readonly nameOf?: NameOf;
  readonly className?: string;
}) {
  const blocks = useMemo(() => markdown(text), [text]);
  return (
    <div
      data-message-text=""
      className={cn('whitespace-pre-wrap [overflow-wrap:anywhere]', className)}
    >
      {blocks.map((block, index) => (
        <Block key={index} block={block} nameOf={nameOf} />
      ))}
    </div>
  );
}
