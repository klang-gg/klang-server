import { useAppearance } from '../lib/appearance.js';
import { useSettings, useUpdateSettings } from '../lib/session.js';

/**
 * Applies your appearance (lib/appearance.ts) and renders nothing. It's a separate component,
 * and not a hook of the shell, so that trying a colour or dragging the font size repaints only
 * this: the shell, and with it the whole app, doesn't notice.
 */
export function ApplyAppearance({ active }: { readonly active: boolean }) {
  const { data: settings } = useSettings(active);
  const { mutate: save } = useUpdateSettings();
  useAppearance(settings, save);
  return null;
}
