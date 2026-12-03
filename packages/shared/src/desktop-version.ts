/**
 * The oldest desktop app the web still runs in (docs/01, forced update).
 *
 * The installed app loads the published web, so a web that changes the bridge can leave an
 * old app behind. Below this version the web doesn't start: it shows "Klang needs
 * to update" over the whole window, and nothing else (apps/web/src/components/
 * forced-update.tsx).
 *
 * It's a constant in the web's bundle, not something the API serves: raising it is a
 * release of the web, which is exactly when an old app stops working with it. In 0.0.20 it
 * stayed at 0.0.17, so nobody was blocked; it went up to 0.0.20 before 0.0.21 drops the
 * Spanish bridge aliases (docs/17), so the 0.0.17-0.0.19 apps update first.
 */
export const MIN_DESKTOP_VERSION = '0.0.20';

interface ParsedVersion {
  readonly core: readonly [number, number, number];
  readonly prerelease: readonly string[];
}

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parse(version: string): ParsedVersion | null {
  const match = VERSION.exec(version.trim());
  if (!match) return null;
  const [, major, minor, patch, prerelease] = match;
  return {
    core: [Number(major), Number(minor), Number(patch)],
    prerelease: prerelease === undefined ? [] : prerelease.split('.'),
  };
}

/** Semver precedence of two prerelease identifiers: numbers below words, numbers by value. */
function compareIdentifiers(a: string, b: string): number {
  const numeric = /^\d+$/;
  const aNumber = numeric.test(a);
  const bNumber = numeric.test(b);
  if (aNumber && bNumber) return Number(a) - Number(b);
  if (aNumber !== bNumber) return aNumber ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Compares two versions (`0.0.17`, `1.2.0-beta.1`) by semver precedence: -1, 0 or 1.
 * A prerelease goes before its release (`0.0.20-beta.1` < `0.0.20`); build metadata
 * (`+abc`) doesn't count. `null` if either isn't a version.
 */
export function compareVersions(a: string, b: string): -1 | 0 | 1 | null {
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return null;
  const core =
    left.core[0] - right.core[0] || left.core[1] - right.core[1] || left.core[2] - right.core[2];
  if (core !== 0) return core < 0 ? -1 : 1;
  // Without a prerelease it's the release, which goes after any of its prereleases.
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    if (left.prerelease.length === right.prerelease.length) return 0;
    return left.prerelease.length === 0 ? 1 : -1;
  }
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < length; i++) {
    const x = left.prerelease[i];
    const y = right.prerelease[i];
    // The shorter one, with the same start, goes first (`beta` < `beta.1`).
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const difference = compareIdentifiers(x, y);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Whether the web must refuse to run and ask for the update: only in the desktop app (with
 * the version its bridge says, the new `klangDesktop` or the old `klangEscritorio`), and only
 * if that version is below the minimum. In the browser (`null`) never.
 *
 * A version that can't be read doesn't block: the version comes from the app itself, so this
 * is no security check, and locking someone out over a malformed string would be worse than
 * letting an odd build through.
 */
export function desktopUpdateRequired(
  desktopVersion: string | null | undefined,
  minimum: string = MIN_DESKTOP_VERSION,
): boolean {
  if (desktopVersion === null || desktopVersion === undefined) return false;
  return compareVersions(desktopVersion, minimum) === -1;
}
