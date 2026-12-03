/**
 * QR codes, with no dependencies (ISO/IEC 18004).
 *
 * For the only thing the app uses them for: showing the `otpauth://` URI when setting up
 * two-step verification (docs/09). The panel uses `qrcode`, but putting that library in
 * the web was one more dependency for a hundred lines of arithmetic; the tests compare
 * this with it module by module.
 *
 * Deliberately short scope: byte mode, M correction (withstands 15 % damage, the usual
 * for a screen) and versions 1 to 10, up to 213 bytes. A TOTP URI is around 120.
 * The algorithm follows Nayuki's reference implementation.
 */

/** Correction codewords per block by version (1-10), level M. Index 0 is unused. */
const ECC_PER_BLOCK = [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26] as const;
const BLOCKS = [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5] as const;
const MAX_VERSION = 10;
/** The format bits of level M. */
const FORMAT_M = 0;

export interface EncodedQr {
  /** Side in modules, without quiet zone. */
  readonly size: number;
  /** `modules[y][x]`: true is dark. */
  readonly modules: readonly (readonly boolean[])[];
  readonly version: number;
  readonly mask: number;
}

function bit(value: number, i: number): boolean {
  return ((value >>> i) & 1) !== 0;
}

function rawModules(version: number): number {
  let total = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const alignments = Math.floor(version / 7) + 2;
    total -= (25 * alignments - 10) * alignments - 55;
    if (version >= 7) total -= 36;
  }
  return total;
}

function dataCodewords(version: number): number {
  return (
    Math.floor(rawModules(version) / 8) - (ECC_PER_BLOCK[version] ?? 0) * (BLOCKS[version] ?? 0)
  );
}

// --- Reed-Solomon over GF(2^8) with polynomial 0x11D ---

function multiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function divisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = multiply(result[j] ?? 0, root);
      if (j + 1 < result.length) result[j] = (result[j] ?? 0) ^ (result[j + 1] ?? 0);
    }
    root = multiply(root, 0x02);
  }
  return result;
}

function remainder(data: readonly number[], div: readonly number[]): number[] {
  const result = div.map(() => 0);
  for (const b of data) {
    const factor = b ^ (result.shift() ?? 0);
    result.push(0);
    div.forEach((coefficient, i) => {
      result[i] = (result[i] ?? 0) ^ multiply(coefficient, factor);
    });
  }
  return result;
}

// --- Data ---

/** The data codewords, already with mode, length, terminator and padding. */
function encode(bytes: Uint8Array, version: number): number[] {
  const bits: number[] = [];
  const put = (value: number, count: number): void => {
    for (let i = count - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  put(0b0100, 4); // Byte mode.
  put(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) put(b, 8);

  const capacity = dataCodewords(version) * 8;
  put(0, Math.min(4, capacity - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);

  const codewords: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let codeword = 0;
    for (let j = 0; j < 8; j++) codeword = (codeword << 1) | (bits[i + j] ?? 0);
    codewords.push(codeword);
  }
  return codewords;
}

/** Splits into blocks, adds each one's correction and interleaves them. */
function withCorrection(data: readonly number[], version: number): number[] {
  const blocks = BLOCKS[version] ?? 1;
  const eccLen = ECC_PER_BLOCK[version] ?? 0;
  const total = Math.floor(rawModules(version) / 8);
  const shortBlocks = blocks - (total % blocks);
  const shortLength = Math.floor(total / blocks);
  const div = divisor(eccLen);

  const parts: number[][] = [];
  for (let i = 0, k = 0; i < blocks; i++) {
    const chunk = data.slice(k, k + shortLength - eccLen + (i < shortBlocks ? 0 : 1));
    k += chunk.length;
    const ecc = remainder(chunk, div);
    if (i < shortBlocks) chunk.push(0);
    parts.push([...chunk, ...ecc]);
  }

  const result: number[] = [];
  const length = parts[0]?.length ?? 0;
  for (let i = 0; i < length; i++) {
    parts.forEach((part, j) => {
      if (i !== shortLength - eccLen || j >= shortBlocks) result.push(part[i] ?? 0);
    });
  }
  return result;
}

// --- The matrix ---

class Matrix {
  readonly size: number;
  readonly modules: boolean[][];
  readonly isFunction: boolean[][];

  constructor(readonly version: number) {
    this.size = version * 4 + 17;
    this.modules = Array.from({ length: this.size }, () =>
      new Array<boolean>(this.size).fill(false),
    );
    this.isFunction = Array.from({ length: this.size }, () =>
      new Array<boolean>(this.size).fill(false),
    );
  }

  private setFunction(x: number, y: number, dark: boolean): void {
    const row = this.modules[y];
    const functionRow = this.isFunction[y];
    if (!row || !functionRow) return;
    row[x] = dark;
    functionRow[x] = true;
  }

  drawPatterns(): void {
    const n = this.size;
    for (let i = 0; i < n; i++) {
      this.setFunction(6, i, i % 2 === 0);
      this.setFunction(i, 6, i % 2 === 0);
    }
    this.finder(3, 3);
    this.finder(n - 4, 3);
    this.finder(3, n - 4);

    const positions = this.alignmentPositions();
    const last = positions.length - 1;
    positions.forEach((x, i) => {
      positions.forEach((y, j) => {
        const corner = (i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0);
        if (!corner) this.alignment(x, y);
      });
    });

    this.format(0);
    this.versionInfo();
  }

  private finder(x: number, y: number): void {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const distance = Math.max(Math.abs(dx), Math.abs(dy));
        const xx = x + dx;
        const yy = y + dy;
        if (xx >= 0 && xx < this.size && yy >= 0 && yy < this.size) {
          this.setFunction(xx, yy, distance !== 2 && distance !== 4);
        }
      }
    }
  }

  private alignment(x: number, y: number): void {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        this.setFunction(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }

  private alignmentPositions(): number[] {
    if (this.version === 1) return [];
    const count = Math.floor(this.version / 7) + 2;
    const step = Math.ceil((this.version * 4 + 4) / (count * 2 - 2)) * 2;
    const result = [6];
    for (let pos = this.size - 7; result.length < count; pos -= step) {
      result.splice(1, 0, pos);
    }
    return result;
  }

  format(mask: number): void {
    const data = (FORMAT_M << 3) | mask;
    let r = data;
    for (let i = 0; i < 10; i++) r = (r << 1) ^ ((r >>> 9) * 0x537);
    const bits = ((data << 10) | r) ^ 0x5412;
    const n = this.size;

    for (let i = 0; i <= 5; i++) this.setFunction(8, i, bit(bits, i));
    this.setFunction(8, 7, bit(bits, 6));
    this.setFunction(8, 8, bit(bits, 7));
    this.setFunction(7, 8, bit(bits, 8));
    for (let i = 9; i < 15; i++) this.setFunction(14 - i, 8, bit(bits, i));

    for (let i = 0; i < 8; i++) this.setFunction(n - 1 - i, 8, bit(bits, i));
    for (let i = 8; i < 15; i++) this.setFunction(8, n - 15 + i, bit(bits, i));
    this.setFunction(8, n - 8, true);
  }

  private versionInfo(): void {
    if (this.version < 7) return;
    let r = this.version;
    for (let i = 0; i < 12; i++) r = (r << 1) ^ ((r >>> 11) * 0x1f25);
    const bits = (this.version << 12) | r;
    for (let i = 0; i < 18; i++) {
      const dark = bit(bits, i);
      const a = this.size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      this.setFunction(a, b, dark);
      this.setFunction(b, a, dark);
    }
  }

  drawData(codewords: readonly number[]): void {
    let i = 0;
    for (let right = this.size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vertical = 0; vertical < this.size; vertical++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j;
          const upwards = ((right + 1) & 2) === 0;
          const y = upwards ? this.size - 1 - vertical : vertical;
          const row = this.modules[y];
          if (row && !this.isFunction[y]?.[x] && i < codewords.length * 8) {
            row[x] = bit(codewords[i >>> 3] ?? 0, 7 - (i & 7));
            i++;
          }
        }
      }
    }
  }

  applyMask(mask: number): void {
    for (let y = 0; y < this.size; y++) {
      const row = this.modules[y];
      if (!row) continue;
      for (let x = 0; x < this.size; x++) {
        if (this.isFunction[y]?.[x]) continue;
        let invert: boolean;
        switch (mask) {
          case 0:
            invert = (x + y) % 2 === 0;
            break;
          case 1:
            invert = y % 2 === 0;
            break;
          case 2:
            invert = x % 3 === 0;
            break;
          case 3:
            invert = (x + y) % 3 === 0;
            break;
          case 4:
            invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
            break;
          case 5:
            invert = ((x * y) % 2) + ((x * y) % 3) === 0;
            break;
          case 6:
            invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
            break;
          default:
            invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
        }
        if (invert) row[x] = !row[x];
      }
    }
  }

  /** The standard's penalty: what makes a mask hard to read. */
  penalty(): number {
    const n = this.size;
    let total = 0;
    const at = (x: number, y: number): boolean => this.modules[y]?.[x] ?? false;

    const lines = (read: (a: number, b: number) => boolean): void => {
      for (let a = 0; a < n; a++) {
        let color = false;
        let length = 0;
        const history = [0, 0, 0, 0, 0, 0, 0];
        for (let b = 0; b < n; b++) {
          if (read(a, b) === color) {
            length++;
            if (length === 5) total += 3;
            else if (length > 5) total++;
          } else {
            this.record(length, history);
            if (!color) total += this.finderPatterns(history) * 40;
            color = read(a, b);
            length = 1;
          }
        }
        total += this.closeRun(color, length, history) * 40;
      }
    };
    lines((y, x) => at(x, y));
    lines((x, y) => at(x, y));

    for (let y = 0; y < n - 1; y++) {
      for (let x = 0; x < n - 1; x++) {
        const c = at(x, y);
        if (c === at(x + 1, y) && c === at(x, y + 1) && c === at(x + 1, y + 1)) total += 3;
      }
    }

    let dark = 0;
    for (const row of this.modules) for (const m of row) if (m) dark++;
    const k = Math.ceil(Math.abs(dark * 20 - n * n * 10) / (n * n)) - 1;
    return total + k * 10;
  }

  private record(length: number, history: number[]): void {
    const withBorder = history[0] === 0 ? length + this.size : length;
    history.pop();
    history.unshift(withBorder);
  }

  private finderPatterns(h: readonly number[]): number {
    const n = h[1] ?? 0;
    const core = n > 0 && h[2] === n && h[3] === n * 3 && h[4] === n && h[5] === n;
    return (
      (core && (h[0] ?? 0) >= n * 4 && (h[6] ?? 0) >= n ? 1 : 0) +
      (core && (h[6] ?? 0) >= n * 4 && (h[0] ?? 0) >= n ? 1 : 0)
    );
  }

  private closeRun(color: boolean, length: number, history: number[]): number {
    let rest = length;
    if (color) {
      this.record(rest, history);
      rest = 0;
    }
    rest += this.size;
    this.record(rest, history);
    return this.finderPatterns(history);
  }
}

/**
 * The QR of a text. `mask` only for the tests: without it the one with the lowest
 * penalty is chosen, as the standard says.
 */
export function encodeQr(text: string, options: { mask?: number } = {}): EncodedQr {
  const bytes = new TextEncoder().encode(text);
  let version = 1;
  const neededBits = (v: number): number => 4 + (v <= 9 ? 8 : 16) + bytes.length * 8;
  while (version <= MAX_VERSION && neededBits(version) > dataCodewords(version) * 8) {
    version++;
  }
  if (version > MAX_VERSION) throw new Error('Text too long for the QR code.');

  const matrix = new Matrix(version);
  matrix.drawPatterns();
  matrix.drawData(withCorrection(encode(bytes, version), version));

  let mask = options.mask ?? -1;
  if (mask < 0) {
    let best = Number.POSITIVE_INFINITY;
    for (let m = 0; m < 8; m++) {
      matrix.applyMask(m);
      matrix.format(m);
      const p = matrix.penalty();
      if (p < best) {
        best = p;
        mask = m;
      }
      matrix.applyMask(m);
    }
  }
  matrix.applyMask(mask);
  matrix.format(mask);

  return { size: matrix.size, modules: matrix.modules, version, mask };
}
