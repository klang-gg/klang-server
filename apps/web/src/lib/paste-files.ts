/**
 * Pasting files (a screenshot, an image copied from a website, a file copied from the file
 * explorer) into the composer: they're attached as with the button or when dragged in.
 */

/** The minimum of a clipboard that is read: `DataTransfer` meets it. */
interface Clipboard {
  readonly files: ArrayLike<File>;
  readonly items: ArrayLike<{ readonly kind: string; getAsFile: () => File | null }>;
}

/** The files the pasted data brings; none if it's only text. */
export function filesFromClipboard(data: Clipboard | null | undefined): File[] {
  if (!data) return [];
  const files = Array.from(data.files);
  if (files.length > 0) return files;
  // Some browsers only give them in `items` (an image copied from a website).
  return Array.from(data.items)
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

/** What the system gives a screenshot or an unnamed image: it says nothing. */
const MEANINGLESS_NAME = /^(image|imagen|blob|clipboard|unknown)?(\.[a-z0-9]+)?$/i;

const EXTENSION_OF: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
};

const two = (n: number): string => String(n).padStart(2, '0');

/**
 * The files with a name that says something: a screenshot arrives as `image.png` and
 * becomes `pasted-2026-10-12-1305.png` (in English: it's technical data, as in Discord); if
 * there are several, `-2`, `-3`… Those that bring their own name (copied from the file
 * explorer) aren't touched.
 */
export function withPastedNames(files: readonly File[], now: Date): File[] {
  const stamp = `${String(now.getFullYear())}-${two(now.getMonth() + 1)}-${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}`;
  let n = 0;
  return files.map((file) => {
    const original = MEANINGLESS_NAME.exec(file.name);
    if (!original) return file;
    n += 1;
    const subtype = /^[a-z]+\/([a-z0-9]+)$/i.exec(file.type)?.[1];
    const extension =
      original[2]?.slice(1).toLowerCase() ?? EXTENSION_OF[file.type] ?? subtype ?? 'bin';
    const name = `pasted-${stamp}${n === 1 ? '' : `-${String(n)}`}.${extension}`;
    return new File([file], name, { type: file.type, lastModified: file.lastModified });
  });
}
