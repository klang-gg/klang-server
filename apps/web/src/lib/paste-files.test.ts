import { describe, expect, it } from 'vitest';

import { withPastedNames, filesFromClipboard } from './paste-files.js';

const png = (name: string): File => new File(['x'], name, { type: 'image/png' });
const now = new Date(2026, 9, 12, 13, 5);

describe('pasting files', () => {
  it('reads the files from `files` or, otherwise, from the `items` of file kind', () => {
    const screenshot = png('image.png');
    expect(filesFromClipboard({ files: [screenshot], items: [] })).toEqual([screenshot]);
    expect(
      filesFromClipboard({
        files: [],
        items: [
          { kind: 'string', getAsFile: () => null },
          { kind: 'file', getAsFile: () => screenshot },
        ],
      }),
    ).toEqual([screenshot]);
    expect(
      filesFromClipboard({ files: [], items: [{ kind: 'string', getAsFile: () => null }] }),
    ).toEqual([]);
    expect(filesFromClipboard(null)).toEqual([]);
  });

  it('an unnamed screenshot is named after the date and time; several, with their number', () => {
    const [one, another] = withPastedNames([png('image.png'), png('image.png')], now);
    expect(one?.name).toBe('pasted-2026-10-12-1305.png');
    expect(one?.type).toBe('image/png');
    expect(another?.name).toBe('pasted-2026-10-12-1305-2.png');
  });

  it('without an extension, it takes it from the type', () => {
    const [unnamed] = withPastedNames([new File(['x'], '', { type: 'image/jpeg' })], now);
    expect(unnamed?.name).toBe('pasted-2026-10-12-1305.jpg');
  });

  it('a file with its own name stays as it is', () => {
    const report = new File(['x'], 'report.pdf', { type: 'application/pdf' });
    expect(withPastedNames([report], now)).toEqual([report]);
  });
});
