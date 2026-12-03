/**
 * What each key of your keyboard says, to name the keys in Settings › Voice. What's stored is
 * the position (`KeyboardEvent.code`: "BracketLeft"), but what the person has to see is what's
 * printed on that key with their layout: "`" on a Spanish keyboard, "[" on a US one, "A" where
 * an AZERTY has the Q.
 *
 * Chromium gives it (`navigator.keyboard.getLayoutMap`, also on desktop). It's read once on
 * load; where it doesn't exist (Firefox, Safari), it stays empty and Settings names the key by
 * its position, as before.
 */
import { create } from 'zustand';

/** The API, which isn't in the DOM types yet. */
interface WithKeyboardMap {
  readonly keyboard?: { getLayoutMap?: () => Promise<ReadonlyMap<string, string>> };
}

export const useKeyboardLayout = create<{ readonly map: ReadonlyMap<string, string> }>(() => ({
  map: new Map(),
}));

const keyboard = (navigator as Navigator & WithKeyboardMap).keyboard;
void keyboard
  ?.getLayoutMap?.()
  .then((map) => {
    useKeyboardLayout.setState({ map });
  })
  .catch(() => {
    // Without permission (in an iframe) or without the API: by its position.
  });

/** What's on the key at that position, in uppercase, or null if unknown. */
export function keyLabel(map: ReadonlyMap<string, string>, code: string): string | null {
  const letter = map.get(code);
  if (!letter || letter.trim() === '') return null;
  return letter.toLocaleUpperCase();
}
