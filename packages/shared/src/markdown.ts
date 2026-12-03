/**
 * Message Markdown (docs/00, basic markdown), like Discord's: bold, italics, underline,
 * strikethrough, inline and block code, quotes, spoilers, headings, lists, subtext (`-# `)
 * and timestamps (`<t:1735689600:R>`, timestamps.ts).
 *
 * This only splits: it returns a tree of nodes, and the client paints each one as a React
 * node (no `dangerouslySetInnerHTML`). That way there's no HTML to sanitise,
 * because HTML is never generated. Mentions and links are looked for afterwards, in the
 * leaves' text (`tokenizeMentions`, `tokenizeLinks`); a URL isn't split inside even if it
 * carries `_` or `*`.
 *
 * Whatever doesn't close stays as is: `**hola` shows with its asterisks.
 */
import { EMOJI_IN_TEXT_STICKY, emojisAsText } from './emojis.js';
import { timestampAt, timestampMarkup, type Timestamp, type TimestampStyle } from './timestamps.js';

export type InlineNode =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'code'; readonly text: string }
  /** `<t:1735689600:R>`: the instant in seconds and its style; the reader writes the date. */
  | { readonly type: 'timestamp'; readonly unix: number; readonly style: TimestampStyle }
  | {
      readonly type: 'bold' | 'italic' | 'underline' | 'strikethrough' | 'spoiler';
      readonly children: readonly InlineNode[];
    };

export type MarkdownBlock =
  /** Normal text, with its line breaks (painted with `white-space: pre-wrap`). */
  | { readonly type: 'paragraph'; readonly children: readonly InlineNode[] }
  | {
      readonly type: 'heading';
      readonly level: 1 | 2 | 3;
      readonly children: readonly InlineNode[];
    }
  /** `-# text`: a line in small, muted letters (Discord's subtext). One block per line. */
  | { readonly type: 'subtext'; readonly children: readonly InlineNode[] }
  | { readonly type: 'quote'; readonly blocks: readonly MarkdownBlock[] }
  | {
      readonly type: 'list';
      readonly ordered: boolean;
      readonly start: number;
      readonly items: readonly (readonly InlineNode[])[];
    }
  | { readonly type: 'codeBlock'; readonly language: string | null; readonly text: string };

/** What can be escaped with `\`: `\*not italics\*`. */
const ESCAPABLE = new Set(['\\', '*', '_', '~', '`', '|', '>', '#', '-']);

/**
 * What makes splitting worth it: without any of this, it's plain text. A timestamp
 * (`<t:…>`) and a subtext line (`-# `) are caught by their `>` and their `#`.
 */
const HAS_MARKDOWN = /[*_~`|>#\\]|^\s*(?:[-*]|\d{1,9}[.)])\s/m;

const URL_HERE = /https?:\/\/[^\s<]+/y;

const DOUBLES = [
  ['||', 'spoiler'],
  ['**', 'bold'],
  ['__', 'underline'],
  ['~~', 'strikethrough'],
] as const;

function isLetterOrDigit(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}]/u.test(char);
}

/** A line's text, with its formatting. */
export function inlineMarkdown(text: string): InlineNode[] {
  const nodes: InlineNode[] = [];
  let pending = '';
  const flush = (): void => {
    if (pending !== '') nodes.push({ type: 'text', text: pending });
    pending = '';
  };

  let i = 0;
  scan: while (i < text.length) {
    const c = text.charAt(i);

    // `\*`: the character, without its meaning.
    if (c === '\\' && ESCAPABLE.has(text.charAt(i + 1))) {
      pending += text.charAt(i + 1);
      i += 2;
      continue;
    }

    // A URL goes whole, without looking inside: its `_` or `*` aren't formatting.
    if (c === 'h') {
      URL_HERE.lastIndex = i;
      const url = URL_HERE.exec(text);
      if (url) {
        pending += url[0];
        i += url[0].length;
        continue;
      }
    }

    // A custom emoji (`<:gato_baila:id>`) goes whole: the `_` of its name aren't formatting.
    // A timestamp, the same, and it's a node of its own.
    if (c === '<') {
      const timestamp = timestampAt(text, i);
      if (timestamp) {
        flush();
        nodes.push({ type: 'timestamp', ...timestamp.timestamp });
        i += timestamp.length;
        continue;
      }
      EMOJI_IN_TEXT_STICKY.lastIndex = i;
      const emoji = EMOJI_IN_TEXT_STICKY.exec(text);
      if (emoji) {
        pending += emoji[0];
        i += emoji[0].length;
        continue;
      }
    }

    // Inline code: `like this` or ``with ` inside``. What's inside has no formatting.
    if (c === '`') {
      const mark = text.startsWith('``', i) ? '``' : '`';
      const end = text.indexOf(mark, i + mark.length);
      if (end > i + mark.length) {
        flush();
        nodes.push({ type: 'code', text: text.slice(i + mark.length, end) });
        i = end + mark.length;
        continue;
      }
    }

    for (const [mark, kind] of DOUBLES) {
      if (!text.startsWith(mark, i)) continue;
      let end = text.indexOf(mark, i + 2);
      // `**hola *mundo***`: the closing is the last pair; the `*` before closes the inner one.
      while (end !== -1 && text.charAt(end + 2) === mark.charAt(0)) end += 1;
      if (end > i + 2) {
        flush();
        nodes.push({ type: kind, children: inlineMarkdown(text.slice(i + 2, end)) });
        i = end + 2;
        continue scan;
      }
    }

    // Italics with `*` or `_`: it mustn't open or close with a space next to it, and `_`
    // only between words (snake_case isn't italics).
    if ((c === '*' || c === '_') && !/\s/.test(text.charAt(i + 1) || ' ')) {
      const before = text.charAt(i - 1);
      if (c === '*' || !isLetterOrDigit(before)) {
        let end = text.indexOf(c, i + 1);
        while (end !== -1) {
          const spaceBefore = /\s/.test(text.charAt(end - 1));
          const double = text.charAt(end + 1) === c;
          const after = text.charAt(end + 1);
          if (!spaceBefore && !double && (c === '*' || !isLetterOrDigit(after))) break;
          end = text.indexOf(c, end + (double ? 2 : 1));
        }
        if (end > i + 1) {
          flush();
          nodes.push({ type: 'italic', children: inlineMarkdown(text.slice(i + 1, end)) });
          i = end + 1;
          continue;
        }
      }
    }

    pending += c;
    i += 1;
  }
  flush();
  return nodes;
}

const FENCE = /^```([\w+-]{0,20})\s*$/;
const HEADING = /^(#{1,3}) +(.+)$/;
const SUBTEXT = /^-# +(.+)$/;
const QUOTE = /^> ?(.*)$/;
const BULLET = /^[-*] +(.+)$/;
const NUMBERED = /^(\d{1,9})[.)] +(.+)$/;

/** The whole message, by blocks. */
export function markdown(text: string): MarkdownBlock[] {
  if (!HAS_MARKDOWN.test(text)) return [{ type: 'paragraph', children: [{ type: 'text', text }] }];

  const lines = text.split('\n');
  const blocks: MarkdownBlock[] = [];
  let paragraph: string[] = [];
  const closeParagraph = (): void => {
    if (paragraph.length > 0) {
      blocks.push({ type: 'paragraph', children: inlineMarkdown(paragraph.join('\n')) });
    }
    paragraph = [];
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';

    // ```language … ``` over several lines, or ```all in one```.
    const oneLine = /^```(.+?)```\s*$/.exec(line);
    if (oneLine?.[1] !== undefined) {
      closeParagraph();
      blocks.push({ type: 'codeBlock', language: null, text: oneLine[1] });
      i += 1;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const closing = lines.findIndex((l, n) => n > i && l.trimEnd() === '```');
      if (closing !== -1) {
        closeParagraph();
        blocks.push({
          type: 'codeBlock',
          language: fence[1] === undefined || fence[1] === '' ? null : fence[1],
          text: lines.slice(i + 1, closing).join('\n'),
        });
        i = closing + 1;
        continue;
      }
    }

    const heading = HEADING.exec(line);
    if (heading?.[1] && heading[2] !== undefined) {
      closeParagraph();
      blocks.push({
        type: 'heading',
        level: heading[1].length as 1 | 2 | 3,
        children: inlineMarkdown(heading[2]),
      });
      i += 1;
      continue;
    }

    const subtext = SUBTEXT.exec(line);
    if (subtext?.[1] !== undefined) {
      closeParagraph();
      blocks.push({ type: 'subtext', children: inlineMarkdown(subtext[1]) });
      i += 1;
      continue;
    }

    if (QUOTE.test(line)) {
      closeParagraph();
      const inner: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] ?? '')) {
        inner.push(QUOTE.exec(lines[i] ?? '')?.[1] ?? '');
        i += 1;
      }
      blocks.push({ type: 'quote', blocks: markdown(inner.join('\n')) });
      continue;
    }

    const bullet = BULLET.exec(line);
    const numbered = NUMBERED.exec(line);
    if (bullet || numbered) {
      closeParagraph();
      const ordered = numbered !== null;
      const pattern = ordered ? NUMBERED : BULLET;
      const items: InlineNode[][] = [];
      while (i < lines.length) {
        const match = pattern.exec(lines[i] ?? '');
        if (!match) break;
        items.push(inlineMarkdown((ordered ? match[2] : match[1]) ?? ''));
        i += 1;
      }
      blocks.push({
        type: 'list',
        ordered,
        start: ordered ? Number(numbered[1]) : 1,
        items,
      });
      continue;
    }

    paragraph.push(line);
    i += 1;
  }
  closeParagraph();
  return blocks;
}

/** What's seen of a spoiler without opening it, where it can't be clicked (notices, lists). */
export const HIDDEN_SPOILER = '▮▮▮';

export interface PlainTextOptions {
  /**
   * How a timestamp reads in a line of text: the client writes its date in the reader's
   * language and zone. Without it, the markup as it was sent.
   */
  readonly timestamp?: (timestamp: Timestamp) => string;
}

function plainInline(nodes: readonly InlineNode[], options: PlainTextOptions): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case 'text':
        case 'code':
          return node.text;
        case 'timestamp':
          return (options.timestamp ?? timestampMarkup)(node);
        case 'spoiler':
          return HIDDEN_SPOILER;
        default:
          return plainInline(node.children, options);
      }
    })
    .join('');
}

/**
 * The text without the marks, for where it's shown in one line: a reply's quote, the
 * pinned list, search and system notices. Spoilers, hidden; timestamps, as
 * `options.timestamp` writes them.
 */
export function stripMarkdown(text: string, options: PlainTextOptions = {}): string {
  // Custom emojis, as `:name:`: an image doesn't go in a line of text.
  return emojisAsText(
    markdown(text)
      .map((block) => blockAsText(block, options))
      .join('\n'),
  );
}

function blockAsText(block: MarkdownBlock, options: PlainTextOptions): string {
  switch (block.type) {
    case 'paragraph':
    case 'heading':
    case 'subtext':
      return plainInline(block.children, options);
    case 'quote':
      return block.blocks.map((inner) => blockAsText(inner, options)).join('\n');
    case 'list':
      return block.items.map((item) => plainInline(item, options)).join('\n');
    case 'codeBlock':
      return block.text;
  }
}
