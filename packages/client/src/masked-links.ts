/**
 * Masked links (`[label](https://…)`) inside a webhook's rich embeds (docs/02, `RichEmbed`).
 *
 * Discord renders them in an embed's description and its fields' values, and services write
 * them there (GitHub's commits: `` [`1a2b3c4`](https://github.com/…) ``). A person's message
 * doesn't get them (a label can hide where a link goes), so they're not part of the common
 * Markdown: the embed takes them out before parsing it and leaves a marker in their place,
 * which the text leaves turn into the link (conversation.tsx, `EmbedMarkdown`). Only `http`
 * and `https`; anything else stays as the text it was.
 */

/** Private-use characters that frame a link's index: nobody types them. */
export const MASK_OPEN = '';
export const MASK_CLOSE = '';

export interface MaskedLink {
  readonly label: string;
  readonly url: string;
}

/**
 * A fenced block, a masked link or an inline code span, whichever starts first: a link inside
 * code stays code, and a code span inside a link's label stays inside the link.
 */
const TOKENS =
  /(```[\s\S]*?```)|\[([^[\]\n]{1,256})\]\((https?:\/\/[^\s()<>]{1,2048})\)|(`[^`\n]*`)/g;
const MARKERS = new RegExp(`[${MASK_OPEN}${MASK_CLOSE}]`, 'g');

function safeUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** The text with its masked links as markers (`<index>`), and the links. */
export function extractMaskedLinks(input: string): {
  readonly text: string;
  readonly links: readonly MaskedLink[];
} {
  // Whatever markers came in the text go: the service can't forge a link with them.
  const source = input.replace(MARKERS, '');
  const links: MaskedLink[] = [];
  const text = source.replace(
    TOKENS,
    (whole, fence: string | undefined, label: string | undefined, raw: string | undefined) => {
      if (fence !== undefined || label === undefined || raw === undefined) return whole;
      const url = safeUrl(raw);
      if (url === null || label.trim() === '') return whole;
      links.push({ label, url });
      return `${MASK_OPEN}${String(links.length - 1)}${MASK_CLOSE}`;
    },
  );
  return { text, links };
}

export type MaskedPiece =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'link'; readonly link: MaskedLink };

const MARKER = new RegExp(`${MASK_OPEN}(\\d{1,4})${MASK_CLOSE}`, 'g');

/** A piece of text split by its markers; a marker without its link stays out. */
export function splitMaskedLinks(text: string, links: readonly MaskedLink[]): MaskedPiece[] {
  const pieces: MaskedPiece[] = [];
  let from = 0;
  for (const match of text.matchAll(MARKER)) {
    if (match.index > from) pieces.push({ type: 'text', text: text.slice(from, match.index) });
    const link = links[Number(match[1])];
    if (link) pieces.push({ type: 'link', link });
    from = match.index + match[0].length;
  }
  if (from < text.length) pieces.push({ type: 'text', text: text.slice(from) });
  return pieces;
}
