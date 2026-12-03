import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { encodeQr } from './qr.js';

/** Fingerprint of the matrix, row by row: what is compared with the reference. */
function fingerprint(modules: readonly (readonly boolean[])[]): string {
  const rows = modules.map((row) => row.map((m) => (m ? '1' : '0')).join(''));
  return createHash('sha256').update(rows.join('\n')).digest('hex');
}

describe('encodeQr', () => {
  /**
   * The fingerprints come from the `qrcode` library (the panel's) with the same data, byte
   * mode, level M and the same mask. When writing it, it was compared module by module
   * with it for six texts and all eight masks, versions 1 to 10: all equal.
   */
  it('gives exactly the same QR as the reference library', () => {
    const short = encodeQr('otpauth://totp/Klang:ana?secret=JBSWY3DPEHPK3PXP&issuer=Klang', {
      mask: 3,
    });
    expect(short.version).toBe(4);
    expect(short.size).toBe(33);
    expect(fingerprint(short.modules)).toBe(
      'c25aab89069c65313302a3ef1ccba446cae85212a94938828a76cdf288627863',
    );

    // Version 7: the first one with version information drawn.
    const long = encodeQr(
      'otpauth://totp/Klang:un-nombre-de-usuario-largo?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Klang&digits=6&period=30',
      { mask: 5 },
    );
    expect(long.size).toBe(45);
    expect(fingerprint(long.modules)).toBe(
      'de6bfbf97dd3ed994f2d1c454ed8c9c4c7efe45e5d4b9e566bf667544223d447',
    );
  });

  it('picks the smallest version it fits in', () => {
    expect(encodeQr('hola').version).toBe(1);
    expect(encodeQr('x'.repeat(200)).version).toBe(10);
  });

  it('refuses what does not fit, instead of drawing something unreadable', () => {
    expect(() => encodeQr('x'.repeat(300))).toThrow();
  });

  it('has the three finder patterns in the corners', () => {
    const { modules, size } = encodeQr('hola');
    for (const [x, y] of [
      [0, 0],
      [size - 7, 0],
      [0, size - 7],
    ] as const) {
      // Dark border of 7, light ring of 5, dark centre of 3.
      expect(modules[y]?.[x]).toBe(true);
      expect(modules[y + 1]?.[x + 1]).toBe(false);
      expect(modules[y + 3]?.[x + 3]).toBe(true);
    }
  });
});
